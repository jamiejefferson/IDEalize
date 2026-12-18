/**
 * The usage meter's readings (1.1 Stage B, board 03): how much of each
 * subscription's limit is spent and when it resets, for Claude and Codex.
 *
 * Claude: every Claude Code chat the app starts saves the status line input
 * Claude Code hands it, which carries `rate_limits` (`@idealize/ui-terminal`
 * `usage-feed.ts`, one `<session>.json` each). The newest reading wins. A
 * Claude Code run outside the app, or on another Mac, moves the real figure
 * without the meter hearing, so the meter says when it last heard.
 *
 * Codex: the Codex app answers `account/rateLimits/read` over its app-server
 * channel with the ChatGPT plan's windows. The question spends no tokens.
 * Asked every five minutes while the app runs, and only when Codex is signed
 * in with a ChatGPT account (an API key has no plan limits).
 *
 * Both routes were read from Orca's published source (MIT) and checked
 * against Claude Code 2.1.341 and codex-cli 0.162.1 on 10 Dec 2026.
 *
 * One notification per window goes out when it passes 80% and one when it
 * is spent; a reset starts the count again.
 * @module @idealize/ui-bar/usage-meter
 */

import { spawn } from 'node:child_process'
import { access, readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** A subscription the meter reads. */
export type UsageProvider = 'claude' | 'codex'

/** One limit window: the 5-hour session limit or the weekly limit. */
export interface UsageWindow {
  readonly kind: 'session' | 'week'
  /** Share of the limit spent, 0 to 100. */
  readonly percent: number
  /** When the window resets, epoch ms; undefined when the reading gave none. */
  readonly resetsAt?: number
}

/** What the meter knows about one subscription. */
export interface UsageReading {
  readonly provider: UsageProvider
  readonly windows: readonly UsageWindow[]
  /** When the reading was taken, epoch ms. */
  readonly readAt: number
  /** The plan's name as the provider reports it, e.g. "plus". */
  readonly plan?: string
}

/** The meter's state for the sidebar. */
export interface UsageState {
  readonly readings: readonly UsageReading[]
}

/** The share at which a window turns amber and one notification goes out. */
export const USAGE_WARN_PERCENT = 80

/** How often the Claude readings folder is read. */
export const CLAUDE_READ_MS = 30_000

/** How often Codex is asked. */
export const CODEX_ASK_MS = 5 * 60_000

/** How long a Codex question may take before it is abandoned. */
const CODEX_TIMEOUT_MS = 20_000

/** Readings older than this are deleted: the weekly window has reset since. */
const STALE_MS = 8 * 24 * 60 * 60_000

/** Window lengths in minutes, as Codex reports them. */
const SESSION_MINUTES = 300
const WEEK_MINUTES = 10_080

/**
 * Where the Claude readings are kept. Must match `usageFeedFolder` in
 * `@idealize/ui-terminal`, which writes them.
 * @param dshHome - the harness home.
 * @returns the folder.
 */
export function claudeUsageFolder(dshHome: string): string {
  return join(dshHome, 'idealize', 'usage', 'claude')
}

/**
 * A number that is finite, clamped to 0..100.
 * @param value - anything.
 * @returns the share, or undefined.
 */
function share(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : undefined
}

/**
 * A reset time in epoch ms from seconds, milliseconds or an ISO string.
 * @param value - anything.
 * @returns epoch ms, or undefined.
 */
function resetTime(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

/**
 * One Claude window from the status line's `rate_limits`.
 * @param kind - which window.
 * @param raw - the window as Claude Code sent it.
 * @returns the window, or undefined when it carries no share.
 */
function claudeWindow(kind: UsageWindow['kind'], raw: unknown): UsageWindow | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const { used_percentage: used, utilization, resets_at: resets } = raw as Record<string, unknown>
  const percent = share(used) ?? share(utilization)
  if (percent === undefined) return undefined
  const resetsAt = resetTime(resets)
  return resetsAt === undefined ? { kind, percent } : { kind, percent, resetsAt }
}

/**
 * The Claude windows from one saved status line input.
 * @param text - the file's text.
 * @returns the windows, empty when the file carries none.
 */
export function parseClaudeLine(text: string): UsageWindow[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const limits = typeof parsed === 'object' && parsed !== null ? (parsed as { rate_limits?: unknown }).rate_limits : undefined
  if (typeof limits !== 'object' || limits === null) return []
  const { five_hour: session, seven_day: week } = limits as Record<string, unknown>
  return [claudeWindow('session', session), claudeWindow('week', week)].filter((window): window is UsageWindow => window !== undefined)
}

/**
 * The newest Claude reading in the folder; readings older than eight days
 * are deleted on the way.
 * @param folder - the readings folder.
 * @param now - the time now.
 * @returns the reading, or undefined when no chat has reported.
 */
export async function readClaudeUsage(folder: string, now = Date.now()): Promise<UsageReading | undefined> {
  let names: string[]
  try {
    names = (await readdir(folder)).filter(name => name.endsWith('.json'))
  } catch {
    return undefined
  }
  const files = await Promise.all(names.map(async (name) => {
    const path = join(folder, name)
    try {
      return { path, modified: (await stat(path)).mtimeMs }
    } catch {
      return undefined
    }
  }))
  let newest: UsageReading | undefined
  for (const file of files.filter(entry => entry !== undefined).sort((a, b) => b.modified - a.modified)) {
    if (now - file.modified > STALE_MS) {
      await rm(file.path, { force: true }).catch(() => undefined)
      continue
    }
    if (newest !== undefined) continue
    const windows = parseClaudeLine(await readFile(file.path, 'utf8').catch(() => ''))
    if (windows.length > 0) newest = { provider: 'claude', windows, readAt: file.modified }
  }
  return newest
}

/**
 * One Codex window from the app-server's answer.
 * @param raw - `primary` or `secondary`.
 * @returns the window, or undefined.
 */
function codexWindow(raw: unknown): UsageWindow | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const { usedPercent, windowDurationMins: minutes, resetsAt } = raw as Record<string, unknown>
  const percent = share(usedPercent)
  if (percent === undefined) return undefined
  const kind = minutes === SESSION_MINUTES ? 'session' : minutes === WEEK_MINUTES ? 'week' : typeof minutes === 'number' && minutes < 1440 ? 'session' : 'week'
  const reset = resetTime(resetsAt)
  return reset === undefined ? { kind, percent } : { kind, percent, resetsAt: reset }
}

/**
 * The Codex reading from the `account/rateLimits/read` result.
 * @param result - the JSON-RPC result.
 * @param now - the time now.
 * @returns the reading, or undefined when it carries no window.
 */
export function parseCodexLimits(result: unknown, now = Date.now()): UsageReading | undefined {
  const limits = typeof result === 'object' && result !== null ? (result as { rateLimits?: unknown }).rateLimits : undefined
  if (typeof limits !== 'object' || limits === null) return undefined
  const { primary, secondary, planType } = limits as Record<string, unknown>
  const windows = [codexWindow(primary), codexWindow(secondary)]
    .filter((window): window is UsageWindow => window !== undefined)
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'session' ? -1 : 1))
  if (windows.length === 0) return undefined
  return { provider: 'codex', windows, readAt: now, ...typeof planType === 'string' && planType !== '' ? { plan: planType } : {} }
}

/** Asks Codex for its limits; a seam so tests run without Codex. */
export type CodexAsker = () => Promise<UsageReading | undefined>

/**
 * Whether Codex is signed in with a ChatGPT account, read from its auth file.
 * @param codexHome - Codex's folder.
 * @returns true for a ChatGPT login.
 */
async function codexOnChatGpt(codexHome: string): Promise<boolean> {
  try {
    const auth = JSON.parse(await readFile(join(codexHome, 'auth.json'), 'utf8')) as { tokens?: unknown; OPENAI_API_KEY?: unknown; auth_mode?: unknown }
    if (auth.auth_mode === 'apikey') return false
    return typeof auth.tokens === 'object' && auth.tokens !== null
  } catch {
    return false
  }
}

/**
 * Ask the Codex app over its app-server channel. Started through the
 * person's login shell with its rc file, the way the app finds every CLI,
 * because an app opened from the Dock has a bare PATH.
 * @returns the reading, or undefined when Codex is absent, signed out or silent.
 */
export const askCodex: CodexAsker = async () => {
  if (process.platform === 'win32') return undefined
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')
  try {
    await access(join(codexHome, 'auth.json'))
  } catch {
    return undefined
  }
  if (!await codexOnChatGpt(codexHome)) return undefined
  const shell = process.env.SHELL ?? '/bin/zsh'
  return await new Promise<UsageReading | undefined>((resolve) => {
    const child = spawn(shell, [shell.endsWith('/sh') ? '-lc' : '-lic', 'exec codex -c approval_policy=never -c features.plugins=false app-server'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let done = false
    let buffer = ''
    const finish = (reading: UsageReading | undefined): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.kill()
      resolve(reading)
    }
    const timer = setTimeout(() => { finish(undefined) }, CODEX_TIMEOUT_MS)
    const send = (message: object): void => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`) }
    child.on('error', () => { finish(undefined) })
    child.on('close', () => { finish(undefined) })
    child.stdin.on('error', () => { finish(undefined) })
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString()
      let end: number
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        let message: { id?: unknown; result?: unknown; error?: unknown }
        try {
          message = JSON.parse(line) as typeof message
        } catch {
          continue
        }
        if (message.id === 1) {
          send({ method: 'initialized', params: {} })
          send({ id: 2, method: 'account/rateLimits/read' })
        } else if (message.id === 2) {
          finish(message.error === undefined ? parseCodexLimits(message.result) : undefined)
        }
      }
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'idealize-usage', version: '1.0.0' } } })
  })
}

/** A notification the meter raises. */
export interface UsageNotice {
  readonly title: string
  readonly body: string
}

/** A window's name in a sentence. */
function windowName(window: UsageWindow): string {
  return window.kind === 'session' ? '5-hour limit' : 'weekly limit'
}

/** A provider's name in a sentence. */
export function providerName(provider: UsageProvider): string {
  return provider === 'claude' ? 'Claude' : 'Codex'
}

/**
 * A reset time in words, in the Mac's own clock.
 * @param at - epoch ms.
 * @param now - the time now.
 * @returns "15:10" today, or "Mon 09:00" further off.
 */
export function resetWords(at: number, now = Date.now()): string {
  const date = new Date(at)
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return at - now < 20 * 60 * 60_000 ? time : `${date.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`
}

/**
 * The notices one new reading raises: one when a window passes 80% and one
 * when it is spent, each once per reset.
 * @param reading - the new reading.
 * @param sent - keys of notices already raised; updated in place.
 * @param now - the time now.
 * @returns the notices to raise.
 */
export function noticesFor(reading: UsageReading, sent: Set<string>, now = Date.now()): UsageNotice[] {
  const notices: UsageNotice[] = []
  for (const window of reading.windows) {
    if (window.resetsAt !== undefined && window.resetsAt <= now) continue
    const at = window.resetsAt === undefined ? '' : ` It resets at ${resetWords(window.resetsAt, now)}.`
    const key = `${reading.provider}:${window.kind}:${String(window.resetsAt ?? 'open')}`
    if (window.percent >= 100 && !sent.has(`${key}:full`)) {
      sent.add(`${key}:full`)
      sent.add(`${key}:warn`)
      notices.push({ title: `${providerName(reading.provider)} has reached its ${windowName(window)}`, body: `Chats on ${providerName(reading.provider)} stop until the reset.${at}` })
    } else if (window.percent >= USAGE_WARN_PERCENT && !sent.has(`${key}:warn`)) {
      sent.add(`${key}:warn`)
      notices.push({ title: `${providerName(reading.provider)} is at ${String(Math.round(window.percent))}% of its ${windowName(window)}`, body: at.trim() === '' ? 'Plan longer jobs around the limit.' : at.trim() })
    }
  }
  return notices
}

/** The meter. */
export interface UsageMeter {
  /** The latest readings, Claude first. */
  state: () => UsageState
  /** Read Claude now and ask Codex if its last answer is over a minute old. */
  refresh: () => Promise<UsageState>
  dispose: () => void
}

/**
 * Start the meter: Claude read every 30 seconds, Codex asked every five
 * minutes, a notification for each threshold crossed.
 * @param dshHome - the harness home.
 * @param notify - raises one notification.
 * @param codex - asks Codex; replaced in tests.
 * @returns the meter.
 */
export function createUsageMeter(dshHome: string, notify: (notice: UsageNotice) => void, codex: CodexAsker = askCodex): UsageMeter {
  const folder = claudeUsageFolder(dshHome)
  const sent = new Set<string>()
  let claude: UsageReading | undefined
  let codexReading: UsageReading | undefined
  let codexAsked = 0
  let codexAsking: Promise<void> | undefined
  let disposed = false

  const take = (reading: UsageReading | undefined): void => {
    if (reading === undefined || disposed) return
    for (const notice of noticesFor(reading, sent)) notify(notice)
  }
  const readClaude = async (): Promise<void> => {
    claude = await readClaudeUsage(folder)
    take(claude)
  }
  const askCodexNow = async (): Promise<void> => {
    codexAsked = Date.now()
    codexAsking ??= codex().then((reading) => {
      if (reading !== undefined) codexReading = reading
      take(reading)
    }, () => undefined).finally(() => { codexAsking = undefined })
    await codexAsking
  }
  const state = (): UsageState => ({ readings: [claude, codexReading].filter((reading): reading is UsageReading => reading !== undefined) })

  const claudeTimer = setInterval(() => { void readClaude() }, CLAUDE_READ_MS)
  const codexTimer = setInterval(() => { void askCodexNow() }, CODEX_ASK_MS)
  claudeTimer.unref()
  codexTimer.unref()
  void readClaude()
  void askCodexNow()

  return {
    state,
    refresh: async () => {
      await Promise.all([readClaude(), Date.now() - codexAsked > 60_000 ? askCodexNow() : codexAsking])
      return state()
    },
    dispose: () => {
      disposed = true
      clearInterval(claudeTimer)
      clearInterval(codexTimer)
    },
  }
}
