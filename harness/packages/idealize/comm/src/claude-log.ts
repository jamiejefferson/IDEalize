/**
 * What a Terminal chat's Claude Code has been asked and has answered, read
 * from Claude Code's own conversation file.
 *
 * A Terminal chat's session log holds the terminal, never the conversation,
 * so `idealize transcript` answered "(no exchanges yet)" for every Claude Code
 * chat and Powell could not say what any of them was doing (JJ, 15 Dec 2026:
 * "what's happening with the agents" got an answer made up from memory).
 * ui-terminal starts each chat's Claude Code under an id derived from the
 * chat's session id (`conversationId` in ui-terminal's `conversation.ts`), so
 * the file is found from the chat alone. The derivation is repeated here
 * because comm takes no dependency on the terminal plugin; the tests pin it.
 * @module @idealize/comm/claude-log
 */

import { createHash } from 'node:crypto'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CommExchange } from './wire.ts'

/** The namespace ui-terminal derives every conversation id in (UUIDv5). */
const NAMESPACE = Buffer.from('455849bffe924ab9a94b39047c839191', 'hex')

/** How much of the file's end is read first; doubled until a question turns up. */
const FIRST_WINDOW = 2 * 1024 * 1024

/** The most of a file ever read: conversations run to tens of megabytes. */
const MAX_WINDOW = 32 * 1024 * 1024

/**
 * The id Claude Code runs under in one chat, as ui-terminal names it.
 * @param chat - the chat's session id.
 * @returns a lower-case UUID.
 */
export function claudeConversationId(chat: string): string {
  const hash = createHash('sha1').update(NAMESPACE).update(`${chat}\nclaude`).digest()
  hash.writeUInt8((hash.readUInt8(6) & 0x0f) | 0x50, 6)
  hash.writeUInt8((hash.readUInt8(8) & 0x3f) | 0x80, 8)
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Where Claude Code keeps one conversation: `<id>.jsonl` in a folder per
 * project under its config directory. Every project folder is looked in, so
 * the folder-naming rule never decides the answer.
 * @param id - the conversation id.
 * @param configDir - Claude Code's config directory.
 * @returns the file, or undefined when the conversation has not started.
 */
export async function claudeLogPath(id: string, configDir: string = defaultConfigDir()): Promise<string | undefined> {
  const projects = join(configDir, 'projects')
  let folders: string[]
  try {
    folders = await readdir(projects)
  } catch {
    return undefined
  }
  const found = await Promise.all(folders.map(async (folder) => {
    const file = join(projects, folder, `${id}.jsonl`)
    return stat(file).then(entry => entry.isFile() ? file : undefined, () => undefined)
  }))
  return found.find(file => file !== undefined)
}

/** One exchange read from Claude Code, with when it last moved. */
export interface ClaudeExchanges {
  exchanges: CommExchange[]
  /** The newest entry's time, in ms; undefined when no entry carried one. */
  at?: number
}

/**
 * Fold Claude Code's log lines into exchanges: each prompt the person typed
 * (or a note the app typed for them) opens one, and the text Claude wrote
 * after it answers it. Tool traffic, subagent runs, slash-command echoes, task
 * notices and compaction summaries are skipped.
 * @param lines - the file's lines, oldest first; unparseable ones are skipped.
 * @returns the exchanges and the newest entry's time.
 */
export function foldClaudeLog(lines: readonly string[]): ClaudeExchanges {
  const exchanges: CommExchange[] = []
  let current: CommExchange | undefined
  let at: number | undefined
  for (const line of lines) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null) continue
    const entry = parsed as ClaudeEntry
    if (entry.isSidechain === true) continue
    if (entry.type !== 'user' && entry.type !== 'assistant') continue
    const time = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN
    if (!Number.isNaN(time)) at = Math.max(at ?? 0, time)
    if (entry.type === 'user') {
      if (entry.isMeta === true || entry.isCompactSummary === true) continue
      const question = promptText(entry.message?.content)
      if (question === '') continue
      current = { index: exchanges.length + 1, question }
      exchanges.push(current)
      continue
    }
    if (current === undefined) continue
    const answer = blocksText(entry.message?.content)
    if (answer === '') continue
    current.answer = current.answer === undefined ? answer : `${current.answer}\n${answer}`
  }
  return { exchanges, ...at === undefined ? {} : { at } }
}

/**
 * The latest exchanges of one chat's Claude Code conversation. Only the end
 * of the file is read, widened until it holds a question.
 * @param chat - the chat's session id.
 * @param configDir - Claude Code's config directory.
 * @returns the exchanges, or undefined when the chat has no Claude Code conversation.
 */
export async function claudeExchanges(chat: string, configDir: string = defaultConfigDir()): Promise<ClaudeExchanges | undefined> {
  const file = await claudeLogPath(claudeConversationId(chat), configDir)
  if (file === undefined) return undefined
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    let window = FIRST_WINDOW
    for (;;) {
      const start = Math.max(0, size - window)
      const buffer = Buffer.alloc(size - start)
      await handle.read(buffer, 0, buffer.length, start)
      const lines = buffer.toString('utf8').split('\n')
      // A window that starts mid-file starts mid-line.
      if (start > 0) lines.shift()
      const folded = foldClaudeLog(lines)
      if (folded.exchanges.length > 0 || start === 0 || window >= MAX_WINDOW) return folded
      window *= 2
    }
  } finally {
    await handle.close()
  }
}

/** The fields of a Claude Code log entry this reads. */
interface ClaudeEntry {
  type?: string
  isSidechain?: boolean
  isMeta?: boolean
  isCompactSummary?: boolean
  timestamp?: string
  message?: { content?: unknown }
}

/** Lines Claude Code records as the person's that the person did not write. */
const NOT_A_PROMPT = /^(<command-|<local-command-|<task-notification>|<bash-|\[Request interrupted|Caveat: )/

function promptText(content: unknown): string {
  const raw = typeof content === 'string' ? content : blocksText(content)
  const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
  return NOT_A_PROMPT.test(text) ? '' : text
}

function blocksText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((block: unknown) => {
      if (typeof block !== 'object' || block === null) return ''
      const record = block as { type?: unknown; text?: unknown }
      return record.type === 'text' && typeof record.text === 'string' ? record.text.trim() : ''
    })
    .filter(text => text !== '')
    .join('\n')
}

function defaultConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
}
