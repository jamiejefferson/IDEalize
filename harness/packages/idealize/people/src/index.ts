/**
 * @idealize/people — the People tab's host half. A person signs in with an
 * emailed code, adds a name and a picture, and from then on is listed to
 * everyone else signed in. They and their agents can send notes to anyone
 * listed.
 *
 * A note that arrives raises one alert for the person and waits in the People
 * tab. It enters no chat, no inbox and no Studio timeline, and no chat's shell
 * may call the routes that read it, so no agent sees or acts on it.
 *
 * The service is a Supabase project the composition names (`origin`,
 * `publishableKey`); without both the tab says People is not set up. The
 * session's refresh token is the credential `IDEALIZE_PEOPLE_SESSION`.
 * @module @idealize/people
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { saveInto } from './downloads.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import z from '@deepseek-ai/schemastery'
import { PeopleApi, PeopleApiError } from './api.ts'
import { installPeopleRoutes } from './routes.ts'
import { PeopleRuntime } from './runtime.ts'
import { SessionKeeper } from './session.ts'
import { NoteWatcher } from './watcher.ts'

export { PeopleApi, PeopleApiError } from './api.ts'
export type { Note, PeopleSession, Person } from './api.ts'
export { PEOPLE_PATH } from './routes.ts'
export { AVATAR_BYTES_LIMIT, NAME_LIMIT, NOTE_LIMIT, PeopleRuntime } from './runtime.ts'
export type { PeopleOverview, PeopleStatus, PersonView } from './runtime.ts'

export const name = 'idealize-people'

/** The credential the session's refresh token is stored under. */
export const SESSION_ENV = 'IDEALIZE_PEOPLE_SESSION'

declare module '@deepseek-ai/cordis' {
  interface Context {
    idealizePeople: IdealizePeople
  }
}

/** Validated configuration: where the People service is and how often to look for notes. */
export interface Config {
  /** The Supabase project origin (`https://<project>.supabase.co`); `IDEALIZE_PEOPLE_ORIGIN` when empty. */
  origin: string
  /** The project's publishable key; `IDEALIZE_PEOPLE_KEY` when empty. */
  publishableKey: string
  /** Seconds between checks for new notes. */
  pollSeconds: number
  /** Longest wait for one call to the service, in milliseconds. */
  requestTimeoutMs: number
  /** Renew the session when its access token has less than this left, in seconds. */
  renewMarginSeconds: number
  /** Notes shown when a thread opens. */
  threadLimit: number
  /** Unread notes read per check. */
  unreadLimit: number
}

export const Config: z<Config> = z.object({
  origin: z.string().default('').description('Supabase project origin for People.'),
  publishableKey: z.string().default('').description('Publishable key for People.'),
  pollSeconds: z.natural().min(5).default(20).description('Seconds between checks for new notes.'),
  requestTimeoutMs: z.natural().min(1000).default(15_000).description('People service call timeout (ms).'),
  renewMarginSeconds: z.natural().min(1).default(60).description('Renew the session this long before it lapses (s).'),
  threadLimit: z.natural().min(1).max(1000).default(200).description('Notes shown when a thread opens.'),
  unreadLimit: z.natural().min(1).max(1000).default(200).description('Unread notes read per check.'),
})

/** What agents reach through `idealize people`: the names, and sending to one. Nothing here reads a note. */
export class IdealizePeople extends Service {
  private readonly runtime: PeopleRuntime

  /**
   * @param ctx - the plugin context.
   * @param options - the People runtime.
   */
  constructor(ctx: Context, options: { runtime: PeopleRuntime }) {
    super(ctx, 'idealizePeople')
    this.runtime = options.runtime
  }

  /**
   * The names an agent may send to.
   * @returns everyone in the directory but the signed-in person.
   */
  reachable(): Promise<string[]> {
    return this.runtime.reachable()
  }

  /**
   * Send a note from an agent.
   * @param to - the recipient's name.
   * @param body - the text.
   * @param agent - the sending agent's name.
   * @returns the recipient's name as the directory spells it.
   */
  tell(to: string, body: string, agent: string): Promise<string> {
    return this.runtime.tell(to, body, agent)
  }
}

/** The alert half of the messaging service, probed by name so this package takes no dependency on it. */
interface NotifierLike {
  handle(request: { command: 'notify'; title: string; body: string; sound: boolean }): Promise<unknown>
}

/**
 * Compose People: the service client, the session, the watcher, the routes and the agent-facing service.
 * @param ctx - the Cordis context.
 * @param config - the validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const origin = (config.origin.trim() || (process.env.IDEALIZE_PEOPLE_ORIGIN ?? '').trim()).replace(/\/$/, '')
  const key = config.publishableKey.trim() || (process.env.IDEALIZE_PEOPLE_KEY ?? '').trim()
  const now = (): number => Date.now()
  const api = origin === '' || key === ''
    ? undefined
    : new PeopleApi({ origin, key, fetchImpl: (input, init) => fetch(input, init), timeoutMs: config.requestTimeoutMs, now })

  const ref = credentialRef(SESSION_ENV)
  const sessions = new SessionKeeper({
    api: { refresh: token => api === undefined ? Promise.reject(new PeopleApiError(503, 'People is not set up in this build.')) : api.refresh(token) },
    store: {
      read: async () => (await ctx.get('credentials')?.resolve(ref))?.value,
      write: async (value) => { await ctx.get('credentials')?.set(ref, value) },
      clear: async () => { await ctx.get('credentials')?.unset(ref) },
    },
    now,
    renewMarginMs: config.renewMarginSeconds * 1000,
  })
  const runtime = new PeopleRuntime({
    api,
    sessions,
    threadLimit: config.threadLimit,
    unreadLimit: config.unreadLimit,
    save: (name, bytes) => saveInto(join(homedir(), 'Downloads'), name, bytes),
  })
  const report = (what: string) => (error: unknown): void => {
    ctx.logger.warn(`idealize-people: ${what}: ${error instanceof Error ? error.message : String(error)}`)
  }

  const watcher = new NoteWatcher({
    intervalMs: config.pollSeconds * 1000,
    unread: () => runtime.unreadNotes(),
    nameOf: id => runtime.nameOf(id),
    alert: (title, body) => {
      const notifier = (ctx as unknown as { get(name: string): unknown }).get('idealizeComm') as NotifierLike | undefined
      notifier?.handle({ command: 'notify', title, body, sound: true }).catch(report('an alert could not be raised'))
    },
    onCount: (count) => { runtime.noteCount(count) },
    onError: report('the check for new notes failed'),
  })

  ctx.plugin(IdealizePeople, { runtime })
  installPeopleRoutes(ctx, runtime)

  if (api !== undefined) {
    ctx.inject(['credentials'], (credentialsCtx) => {
      credentialsCtx.effect(() => {
        watcher.start()
        return () => { watcher.stop() }
      }, 'idealize-people: note watcher')
    })
  }
}
