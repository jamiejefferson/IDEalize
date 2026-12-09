/**
 * Turning Free models on lends the engine the OpenRouter key the person
 * already keeps under Brains, so the engine has a key to answer with and the
 * person is not asked for a key they have given the app once (JJ, 9 Dec 2026).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'

type Handler = (req: FakeRequest, res: FakeResponse) => Promise<void> | void

class FakeRequest extends EventEmitter {
  headers: Record<string, string>
  constructor(public url: string, headers: Record<string, string>) {
    super()
    this.headers = { host: '127.0.0.1:3180', ...headers }
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {}
}

class FakeResponse {
  status = 0
  chunks: string[] = []
  writeHead(status: number) { this.status = status; return this }
  end(chunk?: string) { if (chunk !== undefined) this.chunks.push(chunk) }
  json(): unknown { return JSON.parse(this.chunks.join('')) }
}

const ENGINE = 'http://127.0.0.1:3001'
type EngineKey = { platform: string; enabled: boolean; status: string }
type Call = { url: string; init?: RequestInit }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

async function mount(options: { engineKeys: EngineKey[]; openRouterKey?: string }) {
  const calls: Call[] = []
  const engineKeys = [...options.engineKeys]
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, ...init === undefined ? {} : { init } })
    if (url === `${ENGINE}/api/auth/login`) return Promise.resolve(json({ token: 'tok' }))
    if (url === `${ENGINE}/api/keys` && init?.method === 'POST') {
      engineKeys.push({ platform: 'openrouter', enabled: true, status: 'healthy' })
      return Promise.resolve(json({ id: engineKeys.length }))
    }
    if (url === `${ENGINE}/api/keys`) return Promise.resolve(json(engineKeys))
    if (url === `${ENGINE}/v1/models`) return Promise.resolve(json({ data: [{ id: 'auto' }] }))
    return Promise.resolve(json({ error: 'unexpected' }, 500))
  }))
  const ctx = new Context()
  const routes = new Map<string, Handler>()
  ctx.provide('webServer', {
    register(route: { path: string; handler: Handler }) {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
  })
  const stored: Record<string, string> = { FREETOKENS_ADMIN_PASSWORD: 'pw', FREETOKENS_API_KEY: 'engine-key' }
  if (options.openRouterKey !== undefined) stored.OPENROUTER_API_KEY = options.openRouterKey
  ctx.provide('credentials', {
    resolve: (ref: unknown) => {
      const name = Object.keys(stored).find(key => JSON.stringify(ref).includes(`"${key}"`))
      return Promise.resolve(name === undefined ? undefined : { value: stored[name] })
    },
    set: () => Promise.resolve(),
  })
  ctx.provide('settings', { get: () => undefined, update: () => Promise.resolve() })
  await ctx.plugin({ name: 'idealize-freetokens', inject: [], apply }, { baseURL: ENGINE })
  await new Promise(resolve => setTimeout(resolve, 0))
  const share = async (auth = true) => {
    const handler = routes.get('/idealize/freetokens/share-key')
    if (handler === undefined) throw new Error('no share-key route')
    const res = new FakeResponse()
    await handler(new FakeRequest('/idealize/freetokens/share-key', auth ? { 'x-idealize-auth': '1' } : {}), res)
    return res
  }
  const added = (): unknown[] => calls
    .filter(call => call.url === `${ENGINE}/api/keys` && call.init?.method === 'POST')
    .map(call => JSON.parse(call.init?.body as string) as unknown)
  return { share, added }
}

describe('POST /idealize/freetokens/share-key', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('gives an engine with no keys the OpenRouter key kept under Brains', async () => {
    const engine = await mount({ engineKeys: [], openRouterKey: 'sk-or-brains' })
    const res = await engine.share()
    expect(res.status).toBe(200)
    expect(res.json()).toEqual({ shared: true, usable: true })
    expect(engine.added()).toEqual([{ platform: 'openrouter', key: 'sk-or-brains', label: 'From Brains' }])
  })

  it('adds nothing when the engine already holds a usable key', async () => {
    const engine = await mount({ engineKeys: [{ platform: 'groq', enabled: true, status: 'healthy' }], openRouterKey: 'sk-or-brains' })
    expect((await engine.share()).json()).toEqual({ shared: false, usable: true })
    expect(engine.added()).toEqual([])
  })

  it('adds no second OpenRouter key when the engine holds one already, even a failing one', async () => {
    const engine = await mount({ engineKeys: [{ platform: 'openrouter', enabled: true, status: 'invalid' }], openRouterKey: 'sk-or-brains' })
    expect((await engine.share()).json()).toEqual({ shared: false, usable: false })
    expect(engine.added()).toEqual([])
  })

  it('says the engine still needs a key when Brains keeps no OpenRouter key', async () => {
    const engine = await mount({ engineKeys: [] })
    expect((await engine.share()).json()).toEqual({ shared: false, usable: false })
    expect(engine.added()).toEqual([])
  })

  it('refuses without the auth marker', async () => {
    const engine = await mount({ engineKeys: [], openRouterKey: 'sk-or-brains' })
    expect((await engine.share(false)).status).toBe(403)
    expect(engine.added()).toEqual([])
  })
})
