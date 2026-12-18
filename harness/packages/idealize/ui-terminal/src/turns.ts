/**
 * When a terminal agent's turn ends, as the agent itself reports it.
 *
 * The activity watcher can only guess a run's end from 1.5 s of quiet, so the
 * done chime sounded while the person typed a prompt or answered a question,
 * and in the middle of long tool runs: in the AMI chat from 26 to 30 Oct 2026,
 * 215 chimes against 49 turns, 43 of them at a turn's end (feedback 1047a635).
 *
 * Claude Code says when a turn ends through its hooks. A Claude Code launch
 * gets a settings file ({@link TURN_HOOKS}) whose hooks run `idealize turn
 * open|start|stop|close`; the host hears them through `idealize-comm`, chimes
 * on the stop, and keeps the watcher's guess quiet for that terminal until
 * the session closes. A Claude Code whose hooks never report (hooks switched
 * off, `idealize` off its path) leaves the watcher in charge, as before.
 *
 * The same hooks say when the agent stops for the person: a permission prompt
 * or a question runs `idealize turn wait`, and the chat's row shows the bell
 * until the person answers. Before this a stuck chat looked like one that was
 * thinking.
 *
 * POSIX shells only: the hook line is POSIX, and on Windows Claude Code runs
 * hooks through a shell this has not been proved against.
 * @module @idealize/ui-terminal/turns
 */

import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * What a terminal agent's hooks report: its session opening, a turn starting
 * and ending, the session closing, the agent stopping to wait for the person
 * (a permission prompt or a question), and a turn ending at the
 * subscription's usage limit.
 */
export type TerminalTurn = 'open' | 'start' | 'stop' | 'close' | 'wait' | 'limit'

/** The settings file's name under the harness home's `idealize/terminal-turns`. */
export const TURN_HOOKS_FILE = 'claude-turns.json'

/**
 * One Claude Code hook that reports a turn. Quiet and never failing: a hook's
 * output on these events reaches the model's context, and a failed hook shows
 * an error line in the person's terminal.
 * @param turn - what the event reports.
 * @returns the hook group for one event.
 */
function hook(turn: TerminalTurn, matcher?: string): unknown[] {
  return [{
    ...matcher === undefined ? {} : { matcher },
    hooks: [{ type: 'command', command: `idealize turn ${turn} >/dev/null 2>&1 || true`, timeout: 10 }],
  }]
}

/**
 * The Notification types that mean the agent waits for the person.
 * `idle_prompt` stays out: it fires a minute after any reply, which is plain
 * idleness.
 */
export const WAITING_NOTIFICATIONS = 'permission_prompt|elicitation_dialog'

/**
 * Claude Code's own dialogs that stop for the person: its multiple-choice
 * question and its plan approval. They are tools, so no permission event
 * reports them, and a launch that skips permission prompts still shows them.
 */
export const WAITING_TOOLS = 'AskUserQuestion|ExitPlanMode'

/**
 * The StopFailure error types that end a turn on something other than the
 * usage limit. Claude Code runs StopFailure in place of Stop when a turn ends
 * on an API error, so without these the turn never reported its end.
 */
export const FAILED_TURNS = 'authentication_failed|oauth_org_not_allowed|account_on_hold|billing_error|invalid_request|model_not_found|server_error|max_output_tokens|cloud_credential_error|unknown'

/**
 * Claude Code settings carrying the turn hooks; merged with the person's own
 * hooks, never in place of them.
 *
 * Four events report a wait. PermissionRequest runs as the permission prompt
 * opens and Elicitation as an MCP server's form opens; the Notification types
 * arrive about six seconds into either and cover the prompts those two miss
 * (a sandboxed command's network request). PreToolUse, matched to
 * {@link WAITING_TOOLS}, runs as Claude Code's question or plan approval is
 * about to show; the default launch skips permission prompts, so these two
 * dialogs are the waits most chats meet. A wait hook prints nothing, so it
 * decides nothing and the person's own prompt shows as usual. Event names
 * checked against Claude Code's hooks reference and the 2.1.339 binary on
 * 8 Dec 2026; a Claude Code that does not know an event ignores it with a
 * warning.
 */
export const TURN_HOOKS = {
  hooks: {
    SessionStart: hook('open'),
    UserPromptSubmit: hook('start'),
    Stop: hook('stop'),
    SessionEnd: hook('close'),
    PermissionRequest: hook('wait'),
    Elicitation: hook('wait'),
    // Claude Code waits at the usage limit and carries on by itself once it
    // resets (2.1.234 and later, on by default for a claude.ai login); the
    // notice that it is carrying on opens the new turn.
    Notification: [...hook('wait', WAITING_NOTIFICATIONS), ...hook('start', 'quota_auto_resume_fired')],
    PreToolUse: hook('wait', WAITING_TOOLS),
    StopFailure: [...hook('limit', 'rate_limit'), ...hook('stop', FAILED_TURNS)],
  },
} as const

/** A command that already loads its own settings; such a command is the user's and keeps them. */
const OWN_SETTINGS = /(^|\s)--settings(\s|=|$)/

/**
 * Whether a launch command runs Claude Code and can take the turn hooks.
 * @param command - the configured launch command.
 * @param platform - the host platform.
 * @returns true for a Claude Code launch on a POSIX shell that loads no settings of its own.
 */
export function takesTurnHooks(command: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return false
  const executable = (command.trim().split(/\s+/)[0] ?? '').split('/').pop() ?? ''
  return executable === 'claude' && !OWN_SETTINGS.test(command)
}

/**
 * The command as typed, loading the turn hooks. The path is single-quoted, so
 * a space or a quote in the harness home cannot break the line.
 * @param command - the configured launch command.
 * @param file - absolute path of the settings file.
 * @returns the command with `--settings` appended.
 */
export function withTurnHooks(command: string, file: string): string {
  return `${command.trim()} --settings '${file.replaceAll('\'', '\'\\\'\'')}'`
}

/**
 * Write the settings file, whole and in one rename, on every launch: Claude
 * Code refuses to start when a `--settings` file is missing, so the file must
 * stand however long ago it was first written.
 * @param dir - the directory to write it in.
 * @param statusLine - the usage meter's status line, when the launch carries it.
 * @param tag - names a second file for a launch whose status line differs (the person's own one runs inside it).
 * @returns the file's absolute path.
 */
export async function writeTurnHooks(dir: string, statusLine?: unknown, tag?: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  const file = join(dir, tag === undefined ? TURN_HOOKS_FILE : TURN_HOOKS_FILE.replace(/\.json$/, `-${tag}.json`))
  const draft = `${file}.${String(process.pid)}.${String(Date.now())}.tmp`
  const settings = statusLine === undefined ? TURN_HOOKS : { ...TURN_HOOKS, statusLine }
  await writeFile(draft, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  await rename(draft, file)
  return file
}

/**
 * What each terminal's agent has reported about its turns. A terminal is in
 * the table from its agent's first report until its session closes, and the
 * value is when its current turn started.
 */
export class TerminalTurns {
  readonly #started = new Map<string, number | undefined>()
  /**
   * The terminals whose agent waits for the person, and whether each has
   * fallen quiet since it said so: only output after that quiet is the agent
   * at work again, because the prompt itself is drawn after the report.
   */
  readonly #waiting = new Map<string, boolean>()
  /** The terminals whose agent stopped at the usage limit and waits for it to reset. */
  readonly #limited = new Set<string>()

  /**
   * Whether a terminal's agent reports its own turns, so the watcher's guess stays quiet.
   * @param id - the terminal's id.
   * @returns true from the agent's first report until its session closes.
   */
  reporting(id: string): boolean {
    return this.#started.has(id)
  }

  /**
   * Record one report.
   * @param id - the terminal's id.
   * @param turn - what the agent reported.
   * @param now - the report's time.
   * @returns on `stop`, how long the turn ran, or null when its start went unheard; undefined for every other report.
   */
  report(id: string, turn: TerminalTurn, now: number): number | null | undefined {
    switch (turn) {
      case 'open':
        this.#started.set(id, undefined)
        return undefined
      case 'start':
        this.#waiting.delete(id)
        this.#limited.delete(id)
        this.#started.set(id, now)
        return undefined
      case 'limit':
        // The turn ends without a chime: the usage meter has already sent
        // its notice at the limit, and the agent has not finished its work.
        this.#waiting.delete(id)
        this.#limited.add(id)
        this.#started.set(id, undefined)
        return undefined
      case 'stop': {
        this.#waiting.delete(id)
        this.#limited.delete(id)
        const started = this.#started.get(id)
        this.#started.set(id, undefined)
        return started === undefined ? null : now - started
      }
      case 'close':
        this.#waiting.delete(id)
        this.#limited.delete(id)
        this.#started.delete(id)
        return undefined
      case 'wait':
        // A second report of one wait (the Notification after the prompt's
        // own event) keeps what the first one recorded.
        if (!this.#waiting.has(id)) this.#waiting.set(id, false)
        return undefined
    }
  }

  /**
   * Whether a terminal's agent waits for the person.
   * @param id - the terminal's id.
   * @returns true from a `wait` until the person answers, the agent works again, or the turn ends.
   */
  waiting(id: string): boolean {
    return this.#waiting.has(id)
  }

  /**
   * The terminal fell quiet. A waiting agent's prompt is now fully drawn, so
   * the next run of output is the agent at work.
   * @param id - the terminal's id.
   */
  quiet(id: string): void {
    if (this.#waiting.has(id)) this.#waiting.set(id, true)
  }

  /**
   * The terminal's output shows a run. It ends a wait only after a quiet
   * spell: a run that was already printing when the agent stopped to ask is
   * the prompt being drawn.
   * @param id - the terminal's id.
   * @returns true when this ended a wait.
   */
  working(id: string): boolean {
    return this.#waiting.get(id) === true && this.#waiting.delete(id)
  }

  /**
   * The person answered the agent, or the host stopped it.
   * @param id - the terminal's id.
   * @returns true when this ended a wait.
   */
  answered(id: string): boolean {
    return this.#waiting.delete(id)
  }

  /**
   * Forget a terminal that has gone.
   * @param id - the terminal's id.
   */
  forget(id: string): void {
    this.#started.delete(id)
    this.#waiting.delete(id)
    this.#limited.delete(id)
  }

  /**
   * Whether a terminal's agent stopped at the usage limit and waits for the reset.
   * @param id - the terminal's id.
   * @returns true from a `limit` until the next `start`, `stop` or `close`.
   */
  limited(id: string): boolean {
    return this.#limited.has(id)
  }

  /**
   * Whether a terminal's agent has reported a turn starting and not yet ending.
   * @param id - the terminal's id.
   * @returns true between a `start` and its `stop`.
   */
  inTurn(id: string): boolean {
    return this.#started.get(id) !== undefined
  }

  /**
   * The agent's turn was interrupted. Claude Code runs no Stop hook for a
   * turn the person interrupts (read off a real 2.1.314 pty, 30 Oct 2026), so
   * the turn is closed here, with no chime, and the next `start` opens a new one.
   * @param id - the terminal's id.
   */
  interrupted(id: string): void {
    if (this.#started.has(id)) this.#started.set(id, undefined)
  }
}
