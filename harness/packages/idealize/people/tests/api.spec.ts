/**
 * The People service client against the in-memory service: what each call
 * sends, what it returns, and the one line a failure becomes.
 */

import { describe, expect, it } from 'vitest'
import { PeopleApi, PeopleApiError } from '../src/api.ts'
import { fakeService, KEY, ORIGIN, TINY_JPEG } from './fake-service.ts'

const NOW = Date.UTC(2026, 11, 2, 12)

function setup() {
  const service = fakeService(() => NOW)
  const api = new PeopleApi({ origin: ORIGIN, key: KEY, fetchImpl: service.fetchImpl, timeoutMs: 5000, now: () => NOW })
  const signIn = async (email: string) => {
    await api.requestCode(email)
    return api.verifyCode(email, '123456')
  }
  return { ...service, api, signIn }
}

async function failure(run: () => Promise<unknown>): Promise<[number, string]> {
  const error = await run().then(() => undefined, (thrown: unknown) => thrown)
  expect(error).toBeInstanceOf(PeopleApiError)
  return [(error as PeopleApiError).status, (error as PeopleApiError).message]
}

describe('the People service client', () => {
  it('signs in with an emailed code and renews the session once per refresh token', async () => {
    const { api, state, signIn } = setup()
    const session = await signIn('sam@example.com')
    expect(session).toEqual({
      accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: NOW + 3_600_000, userId: '00000000-0000-4000-8000-000000000001', email: 'sam@example.com',
    })
    expect(state.calls.every(call => call.apikey === KEY)).toBe(true)
    const renewed = await api.refresh(session.refreshToken)
    expect(renewed.accessToken).toBe('access-2')
    expect(await failure(() => api.refresh(session.refreshToken))).toEqual([400, 'Invalid Refresh Token'])
    await api.signOut(renewed.accessToken)
    expect(state.access.has('access-2')).toBe(false)
  })

  it('passes on the service\'s own words for a refusal', async () => {
    const { api } = setup()
    expect(await failure(() => api.requestCode('sam@elsewhere.com'))).toEqual([400, 'IDEalize People is open to @example.com addresses.'])
    await api.requestCode('sam@example.com')
    expect(await failure(() => api.verifyCode('sam@example.com', '000000'))).toEqual([403, 'Token has expired or is invalid'])
  })

  it('says one line when the service cannot be reached or answers without words', async () => {
    const { api, state } = setup()
    state.failures.push({ path: /people-request-code/, status: 500, text: 'upstream fell over' })
    expect(await failure(() => api.requestCode('sam@example.com'))).toEqual([500, 'The People service returned HTTP 500.'])
    state.failures.push({ path: /people-request-code/, status: 500, body: ['not', 'an', 'object'] })
    expect(await failure(() => api.requestCode('sam@example.com'))).toEqual([500, 'The People service returned HTTP 500.'])
    state.failures.push({ path: /people-request-code/, status: 429, body: { message: '' } })
    expect(await failure(() => api.requestCode('sam@example.com'))).toEqual([429, 'The People service returned HTTP 429.'])
    state.failures.push({ path: /auth\/v1\/verify/, status: 200, body: { access_token: 'a' } })
    expect(await failure(() => api.verifyCode('sam@example.com', '123456'))).toEqual([502, 'The People service answered without a session.'])
    state.failures.push({ path: /auth\/v1\/verify/, status: 200, text: '' })
    expect(await failure(() => api.verifyCode('sam@example.com', '123456'))).toEqual([502, 'The People service answered without a session.'])
    state.failures.push({ path: /auth\/v1\/verify/, status: 200, body: { access_token: 'a', refresh_token: 'r', user: { id: 'u' } } })
    expect(await api.verifyCode('sam@example.com', '123456')).toEqual({ accessToken: 'a', refreshToken: 'r', expiresAt: NOW, userId: 'u', email: '' })
    state.offline = true
    expect(await failure(() => api.requestCode('sam@example.com'))).toEqual([0, 'The People service could not be reached. Check the connection and try again.'])
    expect(await failure(() => api.avatar('x'))).toEqual([0, 'The picture could not be fetched.'])
  })

  it('creates a profile on the first name, renames it after, and lists the directory by name', async () => {
    const { api, join, signIn } = setup()
    join('zed@example.com', 'Zed', 3)
    const session = await signIn('sam@example.com')
    expect(await api.saveName(session.accessToken, session.userId, 'Sam')).toEqual({ id: session.userId, name: 'Sam', avatarVersion: 0 })
    expect(await api.saveName(session.accessToken, session.userId, 'Sam J')).toEqual({ id: session.userId, name: 'Sam J', avatarVersion: 0 })
    expect((await api.directory(session.accessToken)).map(person => [person.name, person.avatarVersion])).toEqual([['Sam J', 0], ['Zed', 3]])
    expect(await failure(() => api.saveName(session.accessToken, session.userId, 'zed'))).toEqual([409, 'duplicate key value'])
  })

  it('reports a profile the service did not return', async () => {
    const { api, state, signIn } = setup()
    const session = await signIn('sam@example.com')
    state.failures.push({ path: /idealize_people\?select/, status: 201, body: [] })
    expect(await failure(() => api.saveName(session.accessToken, session.userId, 'Sam'))).toEqual([502, 'The People service did not save the profile.'])
    state.failures.push({ path: /idealize_people\?select/, status: 200, body: { not: 'rows' } })
    expect(await api.directory(session.accessToken)).toEqual([])
  })

  it('stores a picture under the person\'s own id and serves it to anyone', async () => {
    const { api, state, signIn } = setup()
    const session = await signIn('sam@example.com')
    await api.saveName(session.accessToken, session.userId, 'Sam')
    await api.setAvatar(session.accessToken, session.userId, TINY_JPEG, 1)
    expect(state.people[0]?.avatar_version).toBe(1)
    expect([...await api.avatar(session.userId)]).toEqual([...TINY_JPEG])
    expect(await failure(() => api.avatar('00000000-0000-4000-8000-00000000ffff'))).toEqual([404, 'The picture could not be fetched.'])
  })

  it('sends notes, reads a thread oldest first, and marks one sender\'s notes read', async () => {
    const { api, join, noteFrom, signIn, state } = setup()
    const zed = join('zed@example.com', 'Zed')
    const ada = join('ada@example.com', 'Ada')
    const session = await signIn('sam@example.com')
    const me = session.userId
    noteFrom(zed, me, 'first')
    expect(await api.send(session.accessToken, zed, 'second', 'Kit')).toMatchObject({ sender: me, recipient: zed, body: 'second', viaAgent: 'Kit' })
    expect((await api.send(session.accessToken, zed, 'third')).viaAgent).toBeUndefined()
    noteFrom(ada, me, 'elsewhere')
    noteFrom(zed, ada, 'not mine')
    expect((await api.thread(session.accessToken, me, zed, 2)).map(note => note.body)).toEqual(['second', 'third'])
    expect((await api.thread(session.accessToken, me, zed, 50)).map(note => note.body)).toEqual(['first', 'second', 'third'])
    expect((await api.unread(session.accessToken, me, 50)).map(note => note.body)).toEqual(['first', 'elsewhere'])
    await api.markRead(session.accessToken, me, zed)
    const unread = await api.unread(session.accessToken, me, 50)
    expect(unread.map(note => note.body)).toEqual(['elsewhere'])
    expect(state.notes.find(row => row.body === 'first')?.read_at).toBe(new Date(NOW).toISOString())
    expect((await api.thread(session.accessToken, me, zed, 50))[0]?.readAt).toBe(new Date(NOW).toISOString())
    state.failures.push({ path: /idealize_people_notes\?select/, status: 201, body: [] })
    expect(await failure(() => api.send(session.accessToken, zed, 'lost'))).toEqual([502, 'The People service did not store the note.'])
  })

  it('blocks and unblocks a person', async () => {
    const { api, join, signIn, state } = setup()
    const zed = join('zed@example.com', 'Zed')
    const session = await signIn('sam@example.com')
    await api.setBlocked(session.accessToken, zed, true)
    await api.setBlocked(session.accessToken, zed, true)
    expect(await api.blocks(session.accessToken)).toEqual([zed])
    expect(state.blocks).toHaveLength(1)
    await api.setBlocked(session.accessToken, zed, false)
    expect(await api.blocks(session.accessToken)).toEqual([])
  })
})
