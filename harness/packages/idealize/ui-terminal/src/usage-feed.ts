/**
 * Claude Code's limit readings, kept for the usage meter (1.1 Stage B, board 03).
 *
 * Claude Code 2.1.80 and later hands its status line a JSON line that carries
 * `rate_limits`: the subscription's 5-hour and 7-day windows, each with the
 * share used and the reset time, as Anthropic's own responses report them.
 * A Claude Code launch gets a status line that saves that line under the
 * harness home, one file per session, where the meter reads it. The readings
 * cost nothing: no request leaves the Mac and no token is read from the
 * Keychain. Checked on 2.1.341, 10 Dec 2026.
 *
 * The person's own status line keeps working: the script hands the same line
 * to it and prints what it prints. Without one the script prints nothing, so
 * Claude Code shows no status line, as before.
 * @module @idealize/ui-terminal/usage-feed
 */

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The script's file name under the harness home's `idealize/terminal-turns`. */
export const USAGE_FEED_SCRIPT = 'claude-usage.sh'

/**
 * Where the readings are kept.
 * @param dshHome - the harness home.
 * @returns the folder, one `<session>.json` per Claude Code session.
 */
export function usageFeedFolder(dshHome: string): string {
  return join(dshHome, 'idealize', 'usage', 'claude')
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
 * The script. A line that carries `rate_limits` is written whole and moved
 * into place, so the meter never reads half a file; the session id names the
 * file, so two chats keep two readings. The person's own status line, when
 * given as the first argument, gets the same line through their shell.
 * @param folder - where readings are kept.
 * @returns the script's text.
 */
export function usageFeedScript(folder: string): string {
  return [
    '#!/bin/sh',
    '# IDEalize keeps Claude Code\'s limit readings for the usage meter, then runs your own status line.',
    'input=$(cat)',
    `dir=${quote(folder)}`,
    'case "$input" in',
    '  *\'"rate_limits"\'*)',
    '    sid=$(printf \'%s\' "$input" | grep -o \'"session_id":"[A-Za-z0-9-]*"\' | head -n 1 | cut -d \'"\' -f 4)',
    '    [ -n "$sid" ] || sid=claude',
    '    printf \'%s\' "$input" > "$dir/$sid.tmp" && mv -f "$dir/$sid.tmp" "$dir/$sid.json"',
    '    ;;',
    'esac',
    '[ -n "$1" ] && printf \'%s\' "$input" | "${SHELL:-/bin/sh}" -c "$1"',
    'exit 0',
    '',
  ].join('\n')
}

/**
 * Write the script and make the readings folder. Written on every launch, as
 * the turn hooks are, so a deleted file cannot break a status line.
 * @param dir - where the script goes.
 * @param folder - where readings are kept.
 * @returns the script's absolute path.
 */
export async function writeUsageFeed(dir: string, folder: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  await mkdir(folder, { recursive: true })
  const file = join(dir, USAGE_FEED_SCRIPT)
  const draft = `${file}.${String(process.pid)}.${String(Date.now())}.tmp`
  await writeFile(draft, usageFeedScript(folder), { encoding: 'utf8', mode: 0o755 })
  await rename(draft, file)
  return file
}

/**
 * The person's own status line command, read from the settings Claude Code
 * would use for this folder, strongest first: the project's local settings,
 * the project's settings, then the user's. Settings passed on the command
 * line outrank all three, so without this the meter's status line would hide
 * theirs.
 * @param cwd - the folder the chat starts in.
 * @param configDir - Claude Code's user folder.
 * @returns the command, or undefined when none is set.
 */
export async function ownStatusLine(cwd: string, configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')): Promise<string | undefined> {
  const files = [
    join(cwd, '.claude', 'settings.local.json'),
    join(cwd, '.claude', 'settings.json'),
    join(configDir, 'settings.json'),
  ]
  for (const file of files) {
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      continue
    }
    const line = typeof parsed === 'object' && parsed !== null ? (parsed as { statusLine?: unknown }).statusLine : undefined
    if (typeof line !== 'object' || line === null) continue
    const { type, command } = line as { type?: unknown; command?: unknown }
    if (type === 'command' && typeof command === 'string' && command.trim() !== '') return command
  }
  return undefined
}

/**
 * The status line setting for a launch.
 * @param script - the script's absolute path.
 * @param own - the person's own status line command, if any.
 * @returns the `statusLine` value for Claude Code's settings.
 */
export function usageStatusLine(script: string, own?: string): { type: 'command'; command: string; padding: number } {
  return { type: 'command', command: own === undefined ? quote(script) : `${quote(script)} ${quote(own)}`, padding: 0 }
}

/**
 * A short tag for a person's own status line, so launches with different
 * status lines write different settings files.
 * @param own - the command.
 * @returns eight hex characters.
 */
export function statusLineTag(own: string): string {
  return createHash('sha256').update(own).digest('hex').slice(0, 8)
}

/** The limit a chat stopped at: which window, and when it resets. */
export interface ReachedLimit {
  /** `session` for the 5-hour window, `week` for the 7-day one. */
  readonly window: 'session' | 'week'
  /** When the window resets, in epoch milliseconds. */
  readonly resetsAt: number
}

/**
 * The limit a chat has just stopped at, read from the newest reading: the
 * window used most, of those still to reset. Claude Code's hook says only
 * that the turn ended at a limit, so the reading supplies which one and when
 * it resets. A tie goes to the 5-hour window, which resets first.
 * @param folder - the readings folder.
 * @param now - the time now.
 * @returns the limit, or undefined when no chat has reported a window still to reset.
 */
export async function reachedLimit(folder: string, now = Date.now()): Promise<ReachedLimit | undefined> {
  let names: string[]
  try {
    names = (await readdir(folder)).filter(name => name.endsWith('.json'))
  } catch {
    return undefined
  }
  const dated = await Promise.all(names.map(async (name) => {
    const path = join(folder, name)
    return { path, modified: await stat(path).then(info => info.mtimeMs, () => -1) }
  }))
  const newest = dated.filter(entry => entry.modified >= 0).sort((a, b) => b.modified - a.modified)[0]
  if (newest === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(newest.path, 'utf8'))
  } catch {
    return undefined
  }
  const limits = typeof parsed === 'object' && parsed !== null ? (parsed as { rate_limits?: unknown }).rate_limits : undefined
  if (typeof limits !== 'object' || limits === null) return undefined
  const windows = (['session', 'week'] as const).flatMap((window) => {
    const raw = (limits as Record<string, unknown>)[window === 'session' ? 'five_hour' : 'seven_day']
    if (typeof raw !== 'object' || raw === null) return []
    const { used_percentage: used, resets_at: resets } = raw as Record<string, unknown>
    if (typeof used !== 'number' || typeof resets !== 'number') return []
    const resetsAt = resets * 1000
    return resetsAt > now ? [{ window, resetsAt, used }] : []
  })
  type Window = (typeof windows)[number]
  const most = windows.reduce<Window | undefined>((best, next) => best === undefined || next.used > best.used ? next : best, undefined)
  return most === undefined ? undefined : { window: most.window, resetsAt: most.resetsAt }
}
