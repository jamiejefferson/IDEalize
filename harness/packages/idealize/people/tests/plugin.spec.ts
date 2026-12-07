/**
 * The plugin mounted on a context with a web server and a credential store:
 * the routes end to end against the in-memory service, the fences on them, the
 * alert a new note raises, and the service agents reach.
 */

import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as People from '../src/index.ts'
import { peopleRoutes, serve } from '../src/routes.ts'
import type { PeopleRuntime } from '../src/runtime.ts'
import { fakeService, KEY, ORIGIN, TINY_JPEG } from './fake-service.ts'

type RouteHandler = (req: FakeRequest, res: FakeResponse) => Promise<void>

class FakeRequest extends EventEmitter {
  constructor(public url: string, public method: string, public headers: Record<string, string>, private readonly body = '') {
    super()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
    if (this.body !== '') yield Buffer.from(this.body)
  }
}

class FakeResponse {
  status = 0
  headers: Record<string, string> = {}
  bytes = Buffer.alloc(0)
  writeHead(status: number, headers: Record<string, string>) {
    this.status = status
    this.headers = headers
    return this
  }

  end(chunk?: string | Buffer) {
    if (chunk !== undefined) this.bytes = Buffer.from(chunk)
  }

  json(): unknown {
    return JSON.parse(this.bytes.toString('utf8'))
  }
}

const contexts: Context[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  for (const context of contexts.splice(0)) await context.fiber.dispose()
})

interface MountOptions {
  config?: Partial<People.Config>
  credentials?: boolean
  comm?: boolean
}

async function mount(options: MountOptions = {}) {
  const service = fakeService()
  vi.stubGlobal('fetch', service.fetchImpl)
  const ctx = new Context()
  contexts.push(ctx)
  const handlers = new Map<string, RouteHandler>()
  ctx.provide('webServer', {
    register(route: { path: string; handler: RouteHandler }) {
      handlers.set(route.path, route.handler)
      return () => { handlers.delete(route.path) }
    },
  })
  const stored = new Map<string, string>()
  if (options.credentials !== false) {
    ctx.provide('credentials', {
      resolve: (ref: unknown) => Promise.resolve(stored.has(String(ref)) ? { value: stored.get(String(ref)) } : undefined),
      set: (ref: unknown, value: string) => { stored.set(String(ref), value); return Promise.resolve() },
      unset: (ref: unknown) => { stored.delete(String(ref)); return Promise.resolve() },
    })
  }
  const alerts: unknown[] = []
  let alertFails = false
  if (options.comm !== false) {
    ctx.provide('idealizeComm', {
      handle: (request: unknown) => {
        alerts.push(request)
        // A rejection that is not an Error is logged by its text.
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors
        return alertFails ? Promise.reject('no window') : Promise.resolve({ ok: true })
      },
    })
  }
  await ctx.plugin({ name: People.name, inject: [], apply: People.apply }, new People.Config({ origin: `${ORIGIN}/`, publishableKey: KEY, ...options.config } as People.Config))
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0)
  else await new Promise(resolve => setTimeout(resolve, 0))

  const call = async (path: string, init: { body?: unknown; raw?: string; auth?: boolean; host?: string; method?: string } = {}) => {
    const handler = handlers.get(path.split('?')[0]!)
    if (handler === undefined) throw new Error(`no route ${path}`)
    const posting = init.body !== undefined || init.raw !== undefined
    const headers: Record<string, string> = { host: init.host ?? '127.0.0.1:3180' }
    if (posting && init.auth !== false) headers['x-idealize-auth'] = '1'
    const req = new FakeRequest(path, init.method ?? (posting ? 'POST' : 'GET'), headers, init.raw ?? (init.body === undefined ? '' : JSON.stringify(init.body)))
    const res = new FakeResponse()
    await handler(req, res)
    return res
  }
  const signIn = async (email = 'sam@example.com', name = 'Sam') => {
    await call('/idealize/people/code', { body: { email } })
    await call('/idealize/people/verify', { body: { email, code: '123456' } })
    await call('/idealize/people/profile', { body: { name } })
    return service.userFor(email)
  }
  return { ...service, ctx, call, signIn, stored, alerts, failAlerts: () => { alertFails = true } }
}

describe('the People routes', () => {
  it('signs a person in, saves their profile and picture, and lists the directory', async () => {
    const { call, join, signIn, stored } = await mount()
    const zed = join('zed@example.com', 'Zed', 1)
    expect((await call('/idealize/people')).json()).toEqual({ configured: true, signedIn: false, email: '', people: [] })
    const me = await signIn()
    expect(JSON.parse(stored.get(People.SESSION_ENV)!)).toMatchObject({ userId: me, email: 'sam@example.com' })
    const saved = await call('/idealize/people/profile', { body: { avatar: Buffer.from(TINY_JPEG).toString('base64') } })
    expect([saved.status, saved.json()]).toEqual([200, { id: me, name: 'Sam', avatarVersion: 1 }])
    const overview = await call('/idealize/people')
    expect(overview.headers['cache-control']).toBe('no-store')
    expect(overview.json()).toEqual({
      configured: true, signedIn: true, email: 'sam@example.com',
      me: { id: me, name: 'Sam', avatarVersion: 1 },
      people: [{ id: zed, name: 'Zed', avatarVersion: 1, unread: 0, blocked: false, tag: 'Zed' }],
    })
    const picture = await call(`/idealize/people/avatar?id=${me}&v=1`)
    expect([picture.status, picture.headers['content-type'], [...picture.bytes]]).toEqual([200, 'image/jpeg', [...TINY_JPEG]])
    expect(picture.headers['cache-control']).toContain('immutable')
    expect((await call('/idealize/people/signout', { body: {} })).json()).toEqual({ ok: true })
    expect(stored.has(People.SESSION_ENV)).toBe(false)
  })

  it('carries notes both ways and marks them read', async () => {
    const { call, join, noteFrom, signIn, state } = await mount()
    const zed = join('zed@example.com', 'Zed')
    const me = await signIn()
    noteFrom(zed, me, 'are you free at three?')
    const sent = await call('/idealize/people/send', { body: { to: zed, body: 'yes' } })
    expect(sent.json()).toMatchObject({ sender: me, recipient: zed, body: 'yes' })
    expect(state.notes.at(-1)?.via_agent).toBeNull()
    const thread = (await call(`/idealize/people/thread?with=${zed}`)).json() as { notes: { body: string }[] }
    expect(thread.notes.map(note => note.body)).toEqual(['are you free at three?', 'yes'])
    expect((await call('/idealize/people/read', { body: { from: zed } })).json()).toEqual({ ok: true })
    expect(state.notes[0]?.read_at).not.toBeNull()
    expect((await call('/idealize/people/block', { body: { id: zed, blocked: true } })).json()).toEqual({ ok: true })
    expect(state.blocks).toEqual([{ blocker: me, blocked: zed }])
    await call('/idealize/people/block', { body: { id: zed } })
    expect(state.blocks).toEqual([])
  })

  it('sends a file as the raw body and saves a received one to Downloads', async () => {
    const home = await mkdtemp(join(tmpdir(), 'people-home-'))
    vi.stubEnv('HOME', home)
    const { call, join: joinPeople, signIn, state } = await mount()
    const zed = joinPeople('zed@example.com', 'Zed')
    const me = await signIn()
    const sent = await call(`/idealize/people/send-file?to=${zed}&name=${encodeURIComponent('plan \u00e9.txt')}&body=${encodeURIComponent('the plan')}`, { raw: 'hello' })
    const note = sent.json() as { id: string }
    expect([sent.status, note]).toEqual([200, expect.objectContaining({ sender: me, recipient: zed, body: 'the plan', file: { name: 'plan \u00e9.txt', size: 5 } })])
    expect(state.files.size).toBe(1)
    const saved = await call('/idealize/people/save', { body: { note: note.id } })
    expect([saved.status, saved.json()]).toEqual([200, { name: 'plan \u00e9.txt' }])
    expect(await readFile(join(home, 'Downloads', 'plan \u00e9.txt'), 'utf8')).toBe('hello')
    const tooBig = await call(`/idealize/people/send-file?to=${zed}&name=big.bin`, { raw: 'x'.repeat(20_971_521) })
    expect([tooBig.status, tooBig.json()]).toEqual([413, { error: 'A file can be up to 20 MB.' }])
    const empty = await call(`/idealize/people/send-file?to=${zed}&name=none.txt`, { raw: '', method: 'POST', auth: true })
    expect([empty.status, empty.json()]).toEqual([400, { error: 'That file is empty.' }])
  })

  it('emails an invitation from the person, and offers agents no way to send one', async () => {
    const { call, signIn, state, ctx } = await mount()
    const me = await signIn()
    const sent = await call('/idealize/people/invite', { body: { email: 'ada@example.com' } })
    expect([sent.status, sent.json()]).toEqual([200, { email: 'ada@example.com' }])
    expect(state.invites).toEqual([{ inviter: me, email: 'ada@example.com' }])
    const again = await call('/idealize/people/invite', { body: { email: 'ada@example.com' } })
    expect([again.status, again.json()]).toEqual([429, { error: 'That person was invited in the last day.' }])
    expect((ctx.get('idealizePeople') as unknown as Record<string, unknown>).invite).toBeUndefined()
  })

  it('answers a refusal with its status and words, and an unreachable service with 502', async () => {
    const { call, signIn, state } = await mount()
    const refused = await call('/idealize/people/code', { body: { email: 'sam@elsewhere.com' } })
    expect([refused.status, refused.json()]).toEqual([400, { error: 'IDEalize People is open to @example.com addresses.' }])
    expect((await call('/idealize/people/code', { raw: 'not json' })).json()).toEqual({ error: 'Enter an email address.' })
    expect((await call('/idealize/people/code', { raw: '"a string"' })).status).toBe(400)
    expect((await call('/idealize/people/thread')).status).toBe(401)
    await signIn()
    expect((await call('/idealize/people/profile', { body: {} })).json()).toMatchObject({ name: 'Sam' })
    state.offline = true
    const offline = await call('/idealize/people')
    expect([offline.status, offline.json()]).toEqual([502, { error: 'The People service could not be reached. Check the connection and try again.' }])
  })

  it('refuses the wrong method, a foreign host, and a mutation without the header', async () => {
    const { call } = await mount()
    expect((await call('/idealize/people/code', { method: 'GET' })).status).toBe(405)
    expect((await call('/idealize/people', { host: 'evil.example' })).status).toBe(403)
    expect((await call('/idealize/people', { host: 'localhost:1' })).status).toBe(200)
    expect((await call('/idealize/people', { host: '[::1]:1' })).status).toBe(200)
    const bare = await call('/idealize/people/signout', { body: {}, auth: false })
    expect([bare.status, bare.json()]).toEqual([403, { error: 'missing x-idealize-auth header' }])
  })

  it('lets a failure that is not the service\'s reach the web server', async () => {
    const route = peopleRoutes({ status: () => Promise.reject(new Error('a bug')) } as unknown as PeopleRuntime)[1]!
    const req = new FakeRequest('/idealize/people/status', 'GET', { host: '127.0.0.1:1' })
    await expect(serve(route, req as never, new FakeResponse() as never)).rejects.toThrow('a bug')
  })
})

describe('a note arriving', () => {
  it('raises one alert for the person and reaches nothing else', async () => {
    vi.useFakeTimers()
    const { call, join, noteFrom, signIn, alerts, ctx } = await mount({ config: { pollSeconds: 5 } })
    const zed = join('zed@example.com', 'Zed')
    const me = await signIn()
    noteFrom(zed, me, 'the homepage draft is ready', 'Kit')
    await vi.advanceTimersByTimeAsync(5000)
    expect(alerts).toEqual([{ command: 'notify', title: 'Zed\'s agent Kit sent you a note', body: 'the homepage draft is ready', sound: true }])
    expect((await call('/idealize/people/status')).json()).toEqual({ configured: true, signedIn: true, unread: 1 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(alerts).toHaveLength(1)
    await ctx.fiber.dispose()
    noteFrom(zed, me, 'after the app closed')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(alerts).toHaveLength(1)
  })

  it('logs a failed check and a failed alert without stopping', async () => {
    vi.useFakeTimers()
    const { join, noteFrom, signIn, alerts, state, failAlerts } = await mount({ config: { pollSeconds: 5 } })
    const zed = join('zed@example.com', 'Zed')
    const me = await signIn()
    state.offline = true
    await vi.advanceTimersByTimeAsync(5000)
    state.offline = false
    failAlerts()
    noteFrom(zed, me, 'one')
    await vi.advanceTimersByTimeAsync(5000)
    expect(alerts).toHaveLength(1)
  })

  it('counts unread notes with no messaging service to alert through', async () => {
    vi.useFakeTimers()
    const { call, join, noteFrom, signIn } = await mount({ comm: false, config: { pollSeconds: 5 } })
    const zed = join('zed@example.com', 'Zed')
    noteFrom(zed, await signIn(), 'one')
    await vi.advanceTimersByTimeAsync(5000)
    expect((await call('/idealize/people/status')).json()).toMatchObject({ unread: 1 })
  })
})

describe('what agents reach', () => {
  it('is the names and a send, through the idealizePeople service', async () => {
    const { ctx, join, signIn, state } = await mount()
    const zed = join('zed@example.com', 'Zed')
    const me = await signIn()
    const people = ctx.get('idealizePeople')!
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(people)).sort()).toEqual(['constructor', 'reachable', 'tell'])
    expect(await people.reachable()).toEqual(['Zed'])
    expect(await people.tell('Zed', 'hello from the chat', 'Kit')).toBe('Zed')
    expect(state.notes.at(-1)).toMatchObject({ sender: me, recipient: zed, via_agent: 'Kit' })
  })
})

describe('configuration', () => {
  it('reads the service from the environment when the config names none', async () => {
    vi.stubEnv('IDEALIZE_PEOPLE_ORIGIN', ORIGIN)
    vi.stubEnv('IDEALIZE_PEOPLE_KEY', KEY)
    const { call } = await mount({ config: { origin: '', publishableKey: '' } })
    expect((await call('/idealize/people/status')).json()).toEqual({ configured: true, signedIn: false, unread: 0 })
  })

  it('renews a lapsed session from the stored refresh token', async () => {
    const { call, signIn, state, stored } = await mount()
    state.expiresIn = 0
    await signIn()
    const before = JSON.parse(stored.get(People.SESSION_ENV)!) as { refreshToken: string }
    expect((await call('/idealize/people')).json()).toMatchObject({ signedIn: true, me: { name: 'Sam' } })
    expect((JSON.parse(stored.get(People.SESSION_ENV)!) as { refreshToken: string }).refreshToken).not.toBe(before.refreshToken)
  })

  it('says People is not set up with no service named, and starts no watcher', async () => {
    vi.stubEnv('IDEALIZE_PEOPLE_ORIGIN', undefined)
    vi.stubEnv('IDEALIZE_PEOPLE_KEY', undefined)
    const { call, state, stored } = await mount({ config: { origin: '', publishableKey: '' } })
    expect((await call('/idealize/people')).json()).toEqual({ configured: false, signedIn: false, email: '', people: [] })
    stored.set(People.SESSION_ENV, JSON.stringify({ refreshToken: 'r', userId: 'u', email: 'sam@example.com' }))
    expect((await call('/idealize/people/signout', { body: {} })).status).toBe(200)
    expect(state.calls).toEqual([])
  })

  it('stays signed out with no credential store composed', async () => {
    const { call } = await mount({ credentials: false })
    await call('/idealize/people/code', { body: { email: 'sam@example.com' } })
    expect((await call('/idealize/people/verify', { body: { email: 'sam@example.com', code: '123456' } })).status).toBe(200)
    expect((await call('/idealize/people/status')).json()).toMatchObject({ signedIn: true })
    expect((await call('/idealize/people/signout', { body: {} })).status).toBe(200)
  })
})
