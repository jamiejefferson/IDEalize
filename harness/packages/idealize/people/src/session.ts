/**
 * The signed-in session: the access token held in memory, the refresh token
 * kept in the credential store, and the one renewal in flight at a time. A
 * refresh token works once, so two renewals racing would sign the person out.
 * @module @idealize/people/session
 */

import { PeopleApiError, type PeopleApi, type PeopleSession } from './api.ts'

/** Where the refresh token is kept between runs. */
export interface SessionStore {
  /** @returns the stored value, or undefined when there is none. */
  read(): Promise<string | undefined>
  /** @param value - the value to keep. */
  write(value: string): Promise<void>
  clear(): Promise<void>
}

/** What a {@link SessionKeeper} is built from. */
export interface SessionKeeperOptions {
  api: Pick<PeopleApi, 'refresh'>
  store: SessionStore
  now: () => number
  /** Renew when the access token has less than this left, in milliseconds. */
  renewMarginMs: number
}

interface Stored {
  refreshToken: string
  userId: string
  email: string
}

function storedOf(raw: string | undefined): Stored | undefined {
  if (raw === undefined) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<Stored>
    return typeof parsed.refreshToken === 'string' && typeof parsed.userId === 'string' && typeof parsed.email === 'string'
      ? { refreshToken: parsed.refreshToken, userId: parsed.userId, email: parsed.email }
      : undefined
  } catch {
    // A stored value that is not JSON was not written by this package; treat it as signed out.
    return undefined
  }
}

/** Keeps one person signed in across runs. */
export class SessionKeeper {
  private live: PeopleSession | undefined
  private renewing: Promise<PeopleSession | undefined> | undefined

  /** @param options - the service client, the store and the clock. */
  constructor(private readonly options: SessionKeeperOptions) {}

  /**
   * Keep a new session, replacing any earlier one.
   * @param session - the session the service issued.
   */
  async adopt(session: PeopleSession): Promise<void> {
    this.live = session
    const stored: Stored = { refreshToken: session.refreshToken, userId: session.userId, email: session.email }
    await this.options.store.write(JSON.stringify(stored))
  }

  /**
   * A session whose access token still works, renewed when it is about to stop.
   * A refresh token the service refuses signs the person out.
   * @returns the session, or undefined when nobody is signed in.
   * @throws {PeopleApiError} when the service could not be reached to renew.
   */
  current(): Promise<PeopleSession | undefined> {
    const { now, renewMarginMs } = this.options
    if (this.live !== undefined && this.live.expiresAt - now() > renewMarginMs) return Promise.resolve(this.live)
    this.renewing ??= this.renew().finally(() => { this.renewing = undefined })
    return this.renewing
  }

  private async renew(): Promise<PeopleSession | undefined> {
    const refreshToken = this.live?.refreshToken ?? storedOf(await this.options.store.read())?.refreshToken
    if (refreshToken === undefined) return undefined
    try {
      const next = await this.options.api.refresh(refreshToken)
      await this.adopt(next)
      return next
    } catch (error) {
      if (error instanceof PeopleApiError && error.status >= 400 && error.status < 500) {
        await this.forget()
        return undefined
      }
      throw error
    }
  }

  /**
   * Who is signed in, read without calling the service.
   * @returns the person's id and address, or undefined when nobody is signed in.
   */
  async identity(): Promise<{ userId: string; email: string } | undefined> {
    const known = this.live ?? storedOf(await this.options.store.read())
    return known === undefined ? undefined : { userId: known.userId, email: known.email }
  }

  /** Drop the session here and in the store. */
  async forget(): Promise<void> {
    this.live = undefined
    await this.options.store.clear()
  }
}
