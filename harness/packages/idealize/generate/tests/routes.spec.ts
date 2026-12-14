/**
 * The `/idealize/generate/inputs` route on a real web server: the space's
 * chosen media model and the inputs its backend publishes, the empty answers
 * for an unchosen model and a backend that publishes nothing, the logged
 * fallback when a backend's schema fetch fails, and the refusals.
 */
import { get as httpGet } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import GenerationRuntime, { GenerationError } from '../src/index.ts'
import type { GenerationBackend, GenInputField } from '../src/index.ts'

const ACTIVITY_NS = settingsNamespace('idealize-activity-pills')

const FIELDS: GenInputField[] = [
  { name: 'aspect_ratio', label: 'Aspect', kind: 'enum', values: ['16:9', '9:16'], default: '16:9' },
  { name: 'duration', label: 'Duration', kind: 'enum', values: ['4', '5'], default: '5' },
]

let context: Context | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
})

/** A context with the generation seam, a loopback web server, and a settings face holding the given models map. */
async function boot(
  models: Record<string, { provider: string; model: string }>,
): Promise<{ ctx: Context; port: number; warnings: string[] }> {
  const ctx = new Context()
  context = ctx
  const warnings: string[] = []
  ctx.logger.warn = (message: unknown) => { warnings.push(String(message)) }
  ctx.provide('settings', {
    get: (ns: unknown) => (ns === ACTIVITY_NS ? { models } : undefined),
  } as never)
  await ctx.plugin(HttpServer, { host: '127.0.0.1', port: 0 }).await()
  await ctx.plugin(GenerationRuntime).await()
  const talkative: GenerationBackend = {
    id: 'fx',
    describe: () => [],
    models: () => [{ id: 'cut', name: 'cut', artefact: 'video', inputModalities: ['text'], outputMediaTypes: ['video/*'] }],
    inputs: modelId => (modelId === 'cut'
      ? Promise.resolve(FIELDS)
      : Promise.reject(new GenerationError('schema refused (404)', 'INVALID_REQUEST'))),
    generate: () => Promise.reject(new Error('unused')),
  }
  const quiet: GenerationBackend = {
    id: 'mute',
    describe: () => [],
    models: () => [],
    generate: () => Promise.reject(new Error('unused')),
  }
  ctx.generation.register(talkative)
  ctx.generation.register(quiet)
  return { ctx, port: ctx.webServer.port, warnings }
}

/** One GET over node:http, which lets the test set the Host header fetch forbids. */
function get(port: number, path: string, host = '127.0.0.1'): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    httpGet({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const json = res.headers['content-type']?.includes('json') === true
        const body: unknown = json ? JSON.parse(text) : text
        resolve({ status: res.statusCode ?? 0, body })
      })
    }).on('error', reject)
  })
}

describe('GET /idealize/generate/inputs', () => {
  it('answers the space\'s chosen model and the fields its backend publishes', async () => {
    const { port } = await boot({ motion: { provider: 'fx', model: 'cut' }, images: { provider: 'mute', model: 'still' } })
    expect(await get(port, '/idealize/generate/inputs?space=motion')).toEqual({
      status: 200,
      body: { model: { provider: 'fx', model: 'cut' }, fields: FIELDS },
    })
    // A backend that publishes no schema: the model, and no fields.
    expect(await get(port, '/idealize/generate/inputs?space=gallery')).toEqual({
      status: 200,
      body: { model: { provider: 'mute', model: 'still' }, fields: [] },
    })
    // No model chosen for the space yet.
    expect(await get(port, '/idealize/generate/inputs?space=soundstage')).toEqual({ status: 200, body: { model: null, fields: [] } })
  })

  it('answers the model with no fields, and logs, when the backend cannot read the schema', async () => {
    const { port, warnings } = await boot({ motion: { provider: 'fx', model: 'gone' } })
    expect(await get(port, '/idealize/generate/inputs?space=motion')).toEqual({
      status: 200,
      body: { model: { provider: 'fx', model: 'gone' }, fields: [] },
    })
    expect(warnings).toEqual(['idealize-generate: input schema for fx/gone unavailable: schema refused (404)'])
    // A stored choice naming a backend nobody registered reads the same way, without a warning.
    const { port: other, warnings: none } = await boot({ motion: { provider: 'nobody', model: 'x' } })
    expect(await get(other, '/idealize/generate/inputs?space=motion')).toEqual({
      status: 200,
      body: { model: { provider: 'nobody', model: 'x' }, fields: [] },
    })
    expect(none).toEqual([])
  })

  it('refuses a space that does not generate, a method other than GET, and a non-loopback host', async () => {
    const { port } = await boot({})
    const chat = await get(port, '/idealize/generate/inputs?space=chat')
    expect(chat.status).toBe(400)
    expect((chat.body as { error: string }).error).toContain('gallery, soundstage or motion')
    expect(await get(port, '/idealize/generate/inputs')).toMatchObject({ status: 400 })
    const post = await fetch(`http://127.0.0.1:${String(port)}/idealize/generate/inputs?space=motion`, { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET')
    expect((await get(port, '/idealize/generate/inputs?space=motion', 'evil.example')).status).toBe(403)
  })
})

describe('GenerationRuntime.inputs', () => {
  it('asks the backend, and answers empty for an unknown backend or one without inputs', async () => {
    const ctx = new Context()
    await ctx.plugin(GenerationRuntime).await()
    ctx.generation.register({ id: 'quiet', describe: () => [], models: () => [], generate: () => Promise.reject(new Error('unused')) })
    ctx.generation.register({
      id: 'loud', describe: () => [], models: () => [], generate: () => Promise.reject(new Error('unused')),
      inputs: modelId => Promise.resolve([{ name: modelId, label: modelId, kind: 'enum', values: ['a'] }]),
    })
    expect(await ctx.generation.inputs({ backend: 'quiet', model: 'x' })).toEqual([])
    expect(await ctx.generation.inputs({ backend: 'nobody', model: 'x' })).toEqual([])
    expect(await ctx.generation.inputs({ backend: 'loud', model: 'x' })).toEqual([{ name: 'x', label: 'x', kind: 'enum', values: ['a'] }])
  })
})

describe('GET /idealize/brains/media', () => {
  it('lists each candidate with what the model browser shows: picture, tags, licence, date, maker, price', async () => {
    const { ctx, port } = await boot({})
    const described: GenerationBackend = {
      id: 'shop',
      describe: () => [],
      models: () => [{
        id: 'acme/animate', name: 'Animate', artefact: 'video', inputModalities: ['text', 'image'], outputMediaTypes: ['video/*'],
        requiredInputs: ['image'], description: 'Animates a picture.', thumbnailUrl: 'https://x/y.jpg', tags: ['motion'],
        licence: 'commercial', released: '2026-10-01', maker: 'acme',
        price: { unitPrice: 0.07, unit: 'seconds', currency: 'USD', perOutput: { amount: 0.35, output: '5 s clip' } },
      }],
      generate: () => Promise.reject(new Error('unused')),
    }
    ctx.generation.register(described)
    const { status, body } = await get(port, '/idealize/brains/media')
    expect(status).toBe(200)
    const motion = (body as { presets: { id: string; candidates: { backend: string; model: Record<string, unknown> }[] }[] })
      .presets.find(preset => preset.id === 'motion')
    expect(motion?.candidates.find(entry => entry.backend === 'shop')?.model).toEqual(described.models()[0])
  })
})

describe('GET /idealize/brains/media/example', () => {
  it('answers the example a backend publishes, null when it has none, and null with a warning when the lookup fails', async () => {
    const { ctx, port, warnings } = await boot({})
    ctx.generation.register({
      id: 'shop',
      describe: () => [],
      models: () => [],
      example: (modelId: string) => (modelId === 'clip'
        ? Promise.resolve({ url: 'https://x/out.mp4', mediaType: 'video/mp4' })
        : modelId === 'quiet' ? Promise.resolve(undefined) : Promise.reject(new GenerationError('schema refused (404)', 'INVALID_REQUEST'))),
      generate: () => Promise.reject(new Error('unused')),
    })
    expect(await get(port, '/idealize/brains/media/example?backend=shop&model=clip'))
      .toEqual({ status: 200, body: { example: { url: 'https://x/out.mp4', mediaType: 'video/mp4' } } })
    expect(await get(port, '/idealize/brains/media/example?backend=shop&model=quiet')).toEqual({ status: 200, body: { example: null } })
    // A backend without the lookup, and one nobody registered, answer null too.
    expect(await get(port, '/idealize/brains/media/example?backend=fx&model=cut')).toEqual({ status: 200, body: { example: null } })
    expect(await get(port, '/idealize/brains/media/example?backend=nobody&model=x')).toEqual({ status: 200, body: { example: null } })
    expect(await get(port, '/idealize/brains/media/example?backend=shop&model=broken')).toEqual({ status: 200, body: { example: null } })
    expect(warnings).toEqual(['idealize-generate: example for shop/broken unavailable: schema refused (404)'])
  })

  it('refuses a missing backend or model and a non-loopback host', async () => {
    const { port } = await boot({})
    expect((await get(port, '/idealize/brains/media/example?backend=shop')).status).toBe(400)
    expect((await get(port, '/idealize/brains/media/example?model=x')).status).toBe(400)
    expect((await get(port, '/idealize/brains/media/example?backend=shop&model=x', 'example.com')).status).toBe(403)
  })
})

describe('/idealize/generate/picks', () => {
  /** A chat whose log the route appends to, as the session store would hand it over. */
  function openChat(ctx: Context, id: string): { type: string; data: unknown }[] {
    const events: { type: string; data: unknown }[] = []
    const held = { events, append: (type: string, data: unknown) => { events.push({ type, data }) } }
    ctx.provide('sessions', { get: (asked: string) => (asked === id ? held : undefined) } as never)
    return events
  }

  const post = async (port: number, body: unknown, headers: Record<string, string> = { 'x-idealize-auth': '1' }): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(`http://127.0.0.1:${String(port)}/idealize/generate/picks`, { method: 'POST', headers, body: JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) as unknown : text }
  }

  it('keeps a pick in its own chat, over the default, until the chat goes back to the default', async () => {
    const { ctx, port } = await boot({ motion: { provider: 'mute', model: 'still' } })
    const events = openChat(ctx, 'one')
    const inputs = (id: string): Promise<{ status: number; body: unknown }> => get(port, `/idealize/generate/inputs?space=motion&sessionId=${id}`)
    expect(await inputs('one')).toMatchObject({ body: { model: { provider: 'mute', model: 'still' } } })

    expect(await post(port, { sessionId: 'one', slot: 'motion', scope: 'chat', model: { backend: 'fx', model: 'cut' } }))
      .toEqual({ status: 200, body: { ok: true, picks: { motion: { backend: 'fx', model: 'cut' } } } })
    expect(await inputs('one')).toEqual({ status: 200, body: { model: { provider: 'fx', model: 'cut' }, fields: FIELDS } })
    // Another chat still reads the default.
    expect(await inputs('two')).toMatchObject({ body: { model: { provider: 'mute', model: 'still' } } })

    // The same pick twice is one event.
    await post(port, { sessionId: 'one', slot: 'motion', scope: 'chat', model: { backend: 'fx', model: 'cut' } })
    expect(events).toHaveLength(1)

    // Null is a pick of its own: the app chooses here, whatever the default says.
    await post(port, { sessionId: 'one', slot: 'motion', scope: 'chat', model: null })
    expect(await inputs('one')).toEqual({ status: 200, body: { model: null, fields: [] } })

    expect(await post(port, { sessionId: 'one', slot: 'motion', scope: 'default' })).toEqual({ status: 200, body: { ok: true, picks: {} } })
    expect(await inputs('one')).toMatchObject({ body: { model: { provider: 'mute', model: 'still' } } })
  })

  it('holds the chat model beside the media ones, and refuses what it cannot use', async () => {
    const { ctx, port } = await boot({})
    const events = openChat(ctx, 'one')
    await post(port, { sessionId: 'one', slot: 'chat', scope: 'chat', model: { backend: 'claude-code', model: 'haiku' } })
    expect(await get(port, '/idealize/generate/picks?sessionId=one'))
      .toEqual({ status: 200, body: { picks: { chat: { backend: 'claude-code', model: 'haiku' } }, chatDefault: null } })
    expect(await get(port, '/idealize/generate/picks?sessionId=gone')).toEqual({ status: 200, body: { picks: {}, chatDefault: null } })
    // Back on the default, the chat remembers which model that was.
    const back = { sessionId: 'one', slot: 'chat', scope: 'default', model: { backend: 'claude-code', model: 'sonnet' } }
    await post(port, back)
    await post(port, back)
    expect(events).toHaveLength(2)
    expect(await get(port, '/idealize/generate/picks?sessionId=one'))
      .toEqual({ status: 200, body: { picks: {}, chatDefault: { backend: 'claude-code', model: 'sonnet' } } })

    const good = { sessionId: 'one', slot: 'motion', scope: 'chat', model: { backend: 'fx', model: 'cut' } }
    expect((await post(port, good, {})).status).toBe(403)
    expect((await post(port, { ...good, sessionId: 'gone' })).status).toBe(404)
    expect((await post(port, { ...good, slot: 'terminal' })).status).toBe(400)
    expect((await post(port, { ...good, scope: 'all' })).status).toBe(400)
    expect((await post(port, { ...good, model: { backend: 'fx' } })).status).toBe(400)
    // A picture model cannot be picked for video.
    expect((await post(port, { ...good, slot: 'images' })).status).toBe(400)
  })
})
