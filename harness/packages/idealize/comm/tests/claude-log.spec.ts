/**
 * A Terminal chat's Claude Code conversation, read from Claude Code's own
 * file: found from the chat's id the way ui-terminal names it, folded into
 * exchanges, and read from the end of a file that runs to tens of megabytes.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeConversationId, claudeExchanges, claudeLogPath, foldClaudeLog } from '../src/claude-log.ts'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const user = (text: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', timestamp: '2026-12-16T10:00:00.000Z', message: { role: 'user', content: text }, ...extra })
const assistant = (blocks: unknown[], at = '2026-12-16T10:05:00.000Z', extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: blocks }, ...extra })

describe('claudeConversationId', () => {
  it('names the conversation ui-terminal starts for a chat', () => {
    // Read off JJ's machine on 16 Dec 2026: R2-D2's chat and its Claude Code file.
    expect(claudeConversationId('session-dfff3a4c-929e-40f5-a102-c8472e91f160')).toBe('21be310a-e4e7-5395-a1db-0ef0fbf3f1f6')
    expect(claudeConversationId('session-e07a06af-6122-4019-8a03-05ae08e5a68d')).toBe('a462caef-64ab-5673-b200-473ef6ab6153')
  })
})

describe('foldClaudeLog', () => {
  it('pairs what the person asked with what Claude wrote back, skipping tool traffic and the app\'s own lines', () => {
    const folded = foldClaudeLog([
      user('build the camera fixes'),
      assistant([{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
      user([{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]),
      assistant([{ type: 'text', text: 'Building now.' }]),
      assistant([{ type: 'text', text: 'Built and tested. Shall I put it live?' }], '2026-12-16T11:00:00.000Z'),
      user('<task-notification> <task-id>x</task-id> done </task-notification>'),
      user('<command-name>/clear</command-name>'),
      user('the summary of earlier work', { isCompactSummary: true }),
      user('a hook line', { isMeta: true }),
      assistant([{ type: 'text', text: 'subagent chatter' }], '2026-12-16T12:00:00.000Z', { isSidechain: true }),
      'not json',
      '',
    ])
    expect(folded.exchanges).toEqual([
      { index: 1, question: 'build the camera fixes', answer: 'Building now.\nBuilt and tested. Shall I put it live?' },
    ])
    // A subagent's entries do not count as the chat moving.
    expect(folded.at).toBe(Date.parse('2026-12-16T11:00:00.000Z'))
  })

  it('takes a prompt\'s text blocks and drops the reminders the app wraps around it', () => {
    const folded = foldClaudeLog([
      user([{ type: 'text', text: '<system-reminder>context</system-reminder>\nship it' }]),
      user('<system-reminder>only a reminder</system-reminder>'),
    ])
    expect(folded.exchanges).toEqual([{ index: 1, question: 'ship it' }])
  })
})

describe('claudeExchanges', () => {
  async function configDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'idealize-claude-log-'))
    roots.push(dir)
    return dir
  }

  it('finds the chat\'s file in any project folder and reads its latest exchange from the end', async () => {
    const dir = await configDir()
    const chat = 'session-dfff3a4c-929e-40f5-a102-c8472e91f160'
    const folder = join(dir, 'projects', '-Users-jj-Documents-IDEalize')
    await mkdir(folder, { recursive: true })
    await mkdir(join(dir, 'projects', 'other'), { recursive: true })
    // Three megabytes of tool traffic after the question push it out of the first window.
    const filler = Array.from({ length: 3000 }, () => user([{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(1000) }]))
    await writeFile(join(folder, `${claudeConversationId(chat)}.jsonl`), [
      user('an old request'),
      assistant([{ type: 'text', text: 'old answer' }]),
      user('make the 3D stage'),
      ...filler,
      assistant([{ type: 'text', text: 'Stage one is built.' }]),
      '',
    ].join('\n'))
    expect(await claudeLogPath(claudeConversationId(chat), dir)).toBe(join(folder, `${claudeConversationId(chat)}.jsonl`))
    const read = await claudeExchanges(chat, dir)
    expect(read?.exchanges.at(-1)).toEqual(expect.objectContaining({ question: 'make the 3D stage', answer: 'Stage one is built.' }))
  })

  it('answers undefined for a chat whose Claude Code never started a conversation', async () => {
    const dir = await configDir()
    expect(await claudeExchanges('session-none', dir)).toBeUndefined()
    expect(await claudeLogPath('x', join(dir, 'missing'))).toBeUndefined()
  })
})
