/**
 * The session keeper: one renewal at a time, the refresh token kept between
 * runs, a refused refresh token signs the person out, an unreachable service
 * does not.
 */

import { describe, expect, it } from 'vitest'
import { PeopleApiError, type PeopleSession } from '../src/api.ts'
import { SessionKeeper } from '../src/session.ts'

function setup(stored?: string) {
  let now = 1_000_000
  let kept = stored
  let issued = 0
  const refreshed: string[] = []
  let outcome: 'ok' | PeopleApiError | Error = 'ok'
  const keeper = new SessionKeeper({
    api: {
      refresh: async (refreshToken) => {
        refreshed.push(refreshToken)
        await Promise.resolve()
        if (outcome !== 'ok') throw outcome
        issued += 1
        return { accessToken: `a${String(issued)}`, refreshToken: `r${String(issued)}`, expiresAt: now + 3_600_000, userId: 'u1', email: 'sam@example.com' }
      },
    },
    store: {
      read: () => Promise.resolve(kept),
      write: (value) => { kept = value; return Promise.resolve() },
      clear: () => { kept = undefined; return Promise.resolve() },
    },
    now: () => now,
    renewMarginMs: 60_000,
  })
  const session: PeopleSession = { accessToken: 'a0', refreshToken: 'r0', expiresAt: now + 3_600_000, userId: 'u1', email: 'sam@example.com' }
  return {
    keeper, session, refreshed,
    kept: () => kept,
    advance: (ms: number) => { now += ms },
    fail: (next: typeof outcome) => { outcome = next },
  }
}

describe('the session keeper', () => {
  it('is signed out with nothing stored, and with a stored value it did not write', async () => {
    expect(await setup().keeper.current()).toBeUndefined()
    expect(await setup().keeper.identity()).toBeUndefined()
    expect(await setup('not json').keeper.current()).toBeUndefined()
    expect(await setup('{"refreshToken":"r"}').keeper.identity()).toBeUndefined()
  })

  it('keeps an adopted session until it nears its end, then renews it once for every caller', async () => {
    const { keeper, session, refreshed, kept, advance } = setup()
    await keeper.adopt(session)
    expect(JSON.parse(kept()!)).toEqual({ refreshToken: 'r0', userId: 'u1', email: 'sam@example.com' })
    expect(await keeper.current()).toBe(session)
    expect(await keeper.identity()).toEqual({ userId: 'u1', email: 'sam@example.com' })
    advance(3_600_000 - 30_000)
    const [first, second] = await Promise.all([keeper.current(), keeper.current()])
    expect(first).toBe(second)
    expect(first?.accessToken).toBe('a1')
    expect(refreshed).toEqual(['r0'])
    expect((JSON.parse(kept()!) as { refreshToken: string }).refreshToken).toBe('r1')
  })

  it('signs in again from the stored refresh token after a restart', async () => {
    const { keeper, refreshed } = setup(JSON.stringify({ refreshToken: 'stored', userId: 'u1', email: 'sam@example.com' }))
    expect(await keeper.identity()).toEqual({ userId: 'u1', email: 'sam@example.com' })
    expect((await keeper.current())?.accessToken).toBe('a1')
    expect(refreshed).toEqual(['stored'])
  })

  it('signs out when the service refuses the refresh token, and stays signed in when it cannot be reached', async () => {
    const { keeper, session, kept, advance, fail } = setup()
    await keeper.adopt(session)
    advance(3_600_000)
    fail(new PeopleApiError(0, 'unreachable'))
    await expect(keeper.current()).rejects.toThrow('unreachable')
    expect(kept()).toBeDefined()
    fail(new Error('a bug, not a refusal'))
    await expect(keeper.current()).rejects.toThrow('a bug')
    fail(new PeopleApiError(400, 'Invalid Refresh Token'))
    expect(await keeper.current()).toBeUndefined()
    expect(kept()).toBeUndefined()
    expect(await keeper.identity()).toBeUndefined()
  })
})
