/**
 * Codex's turns, reported the way Claude Code's are (`turns.ts`), so a Codex
 * chat shows the bell while it waits on a permission prompt and the done
 * chime follows the agent (1.1 Stage B, board 02).
 *
 * Codex 0.162 runs hooks given as `-c hooks.<Event>=[…]` on its command line,
 * but only hooks it trusts. Trust lives in Codex's own `config.toml`, one
 * `[hooks.state."<key>"]` table per hook holding a SHA-256 of the hook's
 * definition; trust passed on the command line is ignored. So a Codex launch
 * adds the four hooks to its command, and the first launch adds their four
 * trust tables to the end of the person's `config.toml`. Each hash pins the
 * exact command, so the entries trust nothing else.
 *
 * The key and the hash were read back from Codex itself (`hooks/list` over
 * its app-server channel) and match the algorithm in Orca's source (MIT). A
 * real Codex 0.162.1 turn reported open, start, wait at the permission
 * prompt, then stop, on 10 Dec 2026.
 * @module @idealize/ui-terminal/codex-turns
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TerminalTurn } from './turns.ts'

/** Seconds a hook may run; it reports and exits at once. */
const TIMEOUT = 10

/** Where Codex records hooks given on the command line. */
const SESSION_FLAGS_SOURCE = '/<session-flags>/config.toml'

/** The Codex events that report a turn, with Codex's label for each. */
export const CODEX_TURN_EVENTS: readonly { event: string; label: string; turn: TerminalTurn }[] = [
  { event: 'SessionStart', label: 'session_start', turn: 'open' },
  { event: 'UserPromptSubmit', label: 'user_prompt_submit', turn: 'start' },
  { event: 'Stop', label: 'stop', turn: 'stop' },
  { event: 'PermissionRequest', label: 'permission_request', turn: 'wait' },
]

/**
 * The hook's command: quiet and never failing, as Claude Code's are.
 * @param turn - what the event reports.
 * @returns the shell line.
 */
export function codexHookCommand(turn: TerminalTurn): string {
  return `idealize turn ${turn} >/dev/null 2>&1 || true`
}

/**
 * Sort an object's keys at every depth, the form Codex hashes.
 * @param value - any JSON value.
 * @returns the same value, keys sorted.
 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]))
  }
  return value
}

/**
 * The hash Codex keeps for a trusted hook.
 * @param label - Codex's event label.
 * @param command - the hook's command.
 * @param timeout - the hook's timeout in seconds.
 * @returns `sha256:<hex>`.
 */
export function codexTrustHash(label: string, command: string, timeout = TIMEOUT): string {
  const identity = { event_name: label, hooks: [{ type: 'command', command, timeout, async: false }] }
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical(identity))).digest('hex')}`
}

/**
 * The trust key Codex gives a hook passed on the command line.
 * @param label - Codex's event label.
 * @returns the key.
 */
export function codexTrustKey(label: string): string {
  return `${SESSION_FLAGS_SOURCE}:${label}:0:0`
}

/**
 * Quote a value for a POSIX shell line.
 * @param value - any text.
 * @returns the text in single quotes.
 */
function quote(value: string): string {
  return `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

/**
 * Whether a launch command runs Codex's interactive screen and can take the hooks.
 * @param command - the configured launch command.
 * @param platform - the host platform.
 * @returns true for `codex` with no subcommand, on a POSIX shell.
 */
export function takesCodexHooks(command: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return false
  const words = command.trim().split(/\s+/)
  if ((words[0] ?? '').split('/').pop() !== 'codex') return false
  // A subcommand (exec, resume's own flags aside, login, app-server…) is not a chat.
  const next = words[1]
  return next === undefined || next.startsWith('-') || next === 'resume'
}

/**
 * The command with the four hooks added after `codex`, so they apply to
 * the interactive screen and to `codex resume`.
 * @param command - the configured launch command.
 * @returns the command with `-c hooks.…` options.
 */
export function withCodexHooks(command: string): string {
  const [program = 'codex', ...rest] = command.trim().split(/\s+/)
  const flags = CODEX_TURN_EVENTS.map(({ event, turn }) =>
    `-c ${quote(`hooks.${event}=[{hooks=[{type="command",command="${codexHookCommand(turn)}",timeout=${String(TIMEOUT)}}]}]`)}`)
  return [program, ...flags, ...rest].join(' ')
}

/**
 * Add any missing trust tables to the end of Codex's `config.toml`. Existing
 * text is never rewritten; a table already present is left alone.
 * @param codexHome - Codex's folder.
 * @returns how many tables were added.
 */
export async function ensureCodexTrust(codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')): Promise<number> {
  const file = join(codexHome, 'config.toml')
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const missing = CODEX_TURN_EVENTS.filter(({ label }) => !text.includes(`[hooks.state."${codexTrustKey(label)}"]`))
  if (missing.length === 0) return 0
  const block = missing.map(({ label, turn }) =>
    `[hooks.state."${codexTrustKey(label)}"]\ntrusted_hash = "${codexTrustHash(label, codexHookCommand(turn))}"\n`).join('\n')
  const lead = text === '' || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n'
  await mkdir(codexHome, { recursive: true })
  await appendFile(file, `${lead}# IDEalize reports Codex's turns (waiting for you, done) through these hooks.\n${block}`, 'utf8')
  return missing.length
}
