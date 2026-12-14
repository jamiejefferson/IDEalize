/**
 * The Google adapter against recorded answers: what it sends, what it reads
 * back, and how each refusal Google gives reaches the person.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GENERATION_SCHEMA_VERSION } from '@idealize/generate'
import type { GenerationRequest, GenModelInfo } from '@idealize/generate'
import { createGoogleBackend } from '../src/adapters/google.ts'
import type { GoogleBackendOptions } from '../src/adapters/google.ts'
import { classifyGoogleFailure, pictureFormat, pictureInputs, pictureModelsFrom, readFault, readInteraction, withoutSupersededPreviews } from '../src/adapters/google-api.ts'
import { isPictureModel } from '../src/adapters/google-models.ts'

const BASE = 'https://google.test/v1beta'
const NB3 = 'gemini-nano-banana-3'

/** The answer Google gives an unknown key, as read on 14 Dec 2026: a 400, wrapped in an array on this address. */
const BAD_KEY = [{ error: {
  code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT',
  details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
} }]

const picture = (data = 'UE5H', extra: object = {}): object => ({
  status: 'completed',
  steps: [
    { type: 'thought', content: [{ type: 'image', mime_type: 'image/png', data: 'RFJBRlQ=' }] },
    { type: 'model_output', content: [{ type: 'text', text: 'Here it is.' }, { type: 'image', mime_type: 'image/jpeg', data }] },
  ],
  ...extra,
})

const request = (over: Partial<GenerationRequest> = {}): GenerationRequest => ({
  schemaVersion: GENERATION_SCHEMA_VERSION,
  taskIntent: 'generate-image',
  requiredCapabilities: [{ operation: 'generate', artefact: 'image', inputModalities: ['text'] }],
  model: { backend: 'google', model: NB3 },
  prompt: 'a pear',
  ...over,
})

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown; init: RequestInit }

/** A backend whose every request is recorded and answered by `answer`. */
function bench(answer: (call: Call) => Response | Promise<Response>, over: Partial<GoogleBackendOptions> = {}) {
  const calls: Call[] = []
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const call: Call = { url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body, init }
    calls.push(call)
    return answer(call)
  }) as unknown as typeof fetch
  const backend = createGoogleBackend({ id: 'google', name: 'Google AI Studio', baseUrl: BASE, timeoutMs: 1000, resolveApiKey: async () => 'the-key', fetchImpl, ...over })
  const run = (req = request(), signal = new AbortController().signal) => backend.generate(req, () => {}, signal)
  return { backend, calls, run }
}

afterEach(() => { vi.useRealTimers() })

describe('making a picture', () => {
  it('asks for the size and ratio chosen, keeps nothing with Google, and returns only the finished picture', async () => {
    const { calls, run } = bench(() => Response.json(picture('UE5H', { usage: { total_tokens: 1120 } })))
    const phases: string[] = []
    const { backend } = bench(() => Response.json(picture()))
    await backend.generate(request(), (progress) => { phases.push(progress.phase) }, new AbortController().signal)
    expect(phases).toEqual(['queued', 'sending', 'done'])

    const result = await run(request({ settings: { aspect: '16:9', resolution: '4k', background: 'transparent', seed: 7 } }))
    expect(result).toMatchObject({ backend: 'google', model: NB3, artefact: 'image', outputs: [{ mediaType: 'image/jpeg', data: 'UE5H' }], usage: { total_tokens: 1120 } })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ url: `${BASE}/interactions`, method: 'POST', headers: { 'x-goog-api-key': 'the-key', 'api-revision': '2026-05-20' } })
    expect(calls[0]!.init).toMatchObject({ redirect: 'error', credentials: 'omit' })
    // `seed` is left out: the API refuses a field it does not have.
    expect(calls[0]!.body).toEqual({
      model: NB3,
      input: [{ type: 'text', text: 'a pear' }],
      response_format: { type: 'image', aspect_ratio: '16:9', image_size: '4K', background: 'transparent' },
      store: false,
    })
  })

  it('sends the picture to change with the instruction', async () => {
    const { calls, run } = bench(() => Response.json(picture()))
    await run(request({ attachments: [{ mediaType: 'image/png', data: 'T0xE' }, { mediaType: 'audio/wav', data: 'x' }] }))
    expect((calls[0]!.body as { input: unknown }).input).toEqual([{ type: 'text', text: 'a pear' }, { type: 'image', mime_type: 'image/png', data: 'T0xE' }])
  })

  it('makes each of several pictures with its own request, and keeps the ones made when another fails', async () => {
    let sent = 0
    const { calls, run } = bench(() => {
      sent += 1
      return sent === 2 ? new Response('', { status: 503 }) : Response.json(picture(`UE5H${String(sent)}`, { usage: { n: 1 } }))
    })
    const result = await run(request({ settings: { count: 3 } }))
    expect(calls).toHaveLength(3)
    expect(result.outputs.map(output => output.data)).toEqual(['UE5H1', 'UE5H3'])
    expect(result.usage).toBeUndefined()
  })

  it('uploads a picture too large to travel inside the request, then deletes it from Google', async () => {
    const large = Buffer.alloc(16_000_000, 1).toString('base64')
    const target = 'https://google.test/upload/v1beta/files?upload_id=1'
    const { calls, run } = bench((call) => {
      if (call.method === 'DELETE') return new Response('', { status: 500 })
      if (call.url === target) return Response.json({ file: { uri: `${BASE}/files/abc`, name: 'files/abc' } })
      if (call.url.includes('/upload/')) return new Response('', { headers: { 'x-goog-upload-url': target } })
      return Response.json(picture())
    })
    await run(request({ attachments: [{ mediaType: 'image/png', data: large }] }))
    expect(calls.map(call => `${call.method} ${call.url}`)).toEqual([
      'POST https://google.test/upload/v1beta/files', `POST ${target}`, `POST ${BASE}/interactions`, `DELETE ${BASE}/files/abc`,
    ])
    expect(calls[0]!.headers).toMatchObject({ 'x-goog-upload-header-content-length': '16000000', 'x-goog-upload-header-content-type': 'image/png' })
    expect((calls[2]!.body as { input: unknown[] }).input[1]).toEqual({ type: 'image', mime_type: 'image/png', uri: `${BASE}/files/abc` })
  })

  it('never sends the picture or the key to an upload address outside Google, and says what went wrong', async () => {
    const attachments = [{ mediaType: 'image/png', data: Buffer.alloc(16_000_000).toString('base64') }]
    const elsewhere = bench(() => new Response('', { headers: { 'x-goog-upload-url': 'https://elsewhere.test/put' } }))
    await expect(elsewhere.run(request({ attachments }))).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'Google AI Studio gave no address to upload the picture to' })
    expect(elsewhere.calls).toHaveLength(1)
    await expect(bench(() => new Response('')).run(request({ attachments }))).rejects.toThrow('gave no address')
    await expect(bench(() => new Response('', { status: 403 })).run(request({ attachments }))).rejects.toMatchObject({ code: 'AUTH', message: 'Google AI Studio refused the picture upload (403)' })
    const at = (second: () => Response) => bench(call => call.url.includes('upload_id') ? second() : new Response('', { headers: { 'x-goog-upload-url': 'https://google.test/u?upload_id=1' } }))
    await expect(at(() => new Response('', { status: 500 })).run(request({ attachments }))).rejects.toThrow('refused the picture upload (500)')
    await expect(at(() => new Response('not json')).run(request({ attachments }))).rejects.toThrow('did not say where it stored the picture')
    // A stored file without a name still serves the request; Google removes it after 48 hours.
    const nameless = bench(call => call.url.endsWith('/interactions') ? Response.json(picture())
      : call.url.includes('upload_id') ? Response.json({ file: { uri: 'u' } }) : new Response('', { headers: { 'x-goog-upload-url': 'https://google.test/u?upload_id=1' } }))
    await nameless.run(request({ attachments }))
    expect(nameless.calls.some(call => call.method === 'DELETE')).toBe(false)
  })
})

describe('a refusal', () => {
  const failing = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    bench(() => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })).run()

  it('reads an unknown key as a key fault, though Google answers it 400', async () => {
    await expect(failing(400, BAD_KEY)).rejects.toMatchObject({ code: 'AUTH', status: 400, message: 'Google AI Studio refused the picture (400): API key not valid. Please pass a valid API key.' })
  })

  it('tells an empty account from a request sent too soon', async () => {
    const limit = (over: object) => ({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details.', ...over } })
    await expect(failing(429, limit({}))).rejects.toMatchObject({ code: 'QUOTA' })
    await expect(failing(429, limit({ details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo' }] }), { 'retry-after': '7' })).rejects.toMatchObject({ code: 'RATE_LIMIT', retryAfterMs: 7000 })
    await expect(failing(429, { error: { code: 'quota_exceeded' } })).rejects.toMatchObject({ code: 'QUOTA' })
    await expect(failing(402, {})).rejects.toMatchObject({ code: 'QUOTA' })
    await expect(failing(400, { error: { message: 'Enable billing to use this model' } })).rejects.toMatchObject({ code: 'QUOTA' })
  })

  it('names a retired model, a malformed request and a fault at Google', async () => {
    await expect(failing(404, {})).rejects.toMatchObject({ code: 'NO_MODEL' })
    await expect(failing(400, { error: { message: 'bad ratio' } })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(failing(503, '<html>')).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'Google AI Studio refused the picture (503)' })
  })

  it('passes on why an answer holds no picture', async () => {
    const said = (body: unknown) => bench(() => Response.json(body)).run()
    await expect(said({ status: 'failed', errors: [{ code: 'image_safety', message: 'The picture was blocked.' }] })).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'Google AI Studio made no picture: The picture was blocked.' })
    await expect(said({ steps: [{ type: 'model_output', content: [{ type: 'text', text: 'I cannot draw that.' }] }] })).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'Google AI Studio made no picture: I cannot draw that.' })
    await expect(said(null)).rejects.toThrow('Google AI Studio made no picture')
    await expect(bench(() => new Response('<html>')).run()).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'the Google AI Studio answer could not be read' })
  })

  it('reports a missing key, an unknown model and a lost connection', async () => {
    const ok = () => Response.json(picture())
    await expect(bench(ok, { resolveApiKey: async () => undefined }).run()).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    await expect(bench(ok, { resolveApiKey: async () => '' }).run()).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    await expect(bench(ok, { resolveApiKey: () => Promise.reject(new Error('store')) }).run()).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    await expect(bench(ok).run(request({ model: { backend: 'google', model: 'gemini-9-image' } }))).rejects.toMatchObject({ code: 'NO_MODEL' })
    await expect(bench(() => Promise.reject(new Error('offline'))).run()).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'the Google AI Studio picture request failed to send' })
  })

  it('tells a stop by the person from running out of time, before and during the answer', async () => {
    const stop = new AbortController()
    const stopping = bench(() => { stop.abort(); return Promise.reject(new Error('aborted')) })
    await expect(stopping.run(request(), stop.signal)).rejects.toMatchObject({ code: 'ABORTED' })
    const hanging = (call: Call) => new Promise<Response>((_, reject) => { call.init.signal!.addEventListener('abort', () => { reject(new Error('aborted')) }) })
    await expect(bench(hanging, { timeoutMs: 5 }).run()).rejects.toMatchObject({ code: 'TIMEOUT', message: 'Google AI Studio did not finish within 5ms' })
    const halfway = (call: Call) => ({ ok: true, status: 200, json: () => hanging(call) }) as unknown as Response
    await expect(bench(halfway, { timeoutMs: 5 }).run()).rejects.toMatchObject({ code: 'TIMEOUT' })
    const later = new AbortController()
    setTimeout(() => { later.abort() }, 5)
    await expect(bench(halfway).run(request(), later.signal)).rejects.toMatchObject({ code: 'ABORTED' })
  })
})

describe('the model list', () => {
  const LIST = {
    models: [
      { name: 'models/gemini-nano-banana-3', displayName: 'Nano Banana 3', description: 'Makes pictures' },
      { name: 'models/gemini-3-pro-image', displayName: 'Nano Banana Pro' },
      { name: 'models/gemini-3-pro-image-preview', displayName: 'Nano Banana Pro' },
      { name: 'models/gemini-3.6-flash', displayName: 'Gemini 3.6 Flash' },
      { name: 7 },
    ],
    nextPageToken: 'two',
  }

  it('offers the picture models the key can use, across pages, with prices and settings where Google publishes them', async () => {
    const saved: (readonly GenModelInfo[])[] = []
    const { backend, calls } = bench(call => Response.json(call.url.includes('pageToken=two') ? { models: [{ name: 'models/gemini-5-image-preview' }] } : LIST), { onCatalog: (models) => { saved.push(models) } })
    expect(backend.describe()[0]).toMatchObject({ artefact: 'image', availability: 'no-credential' })
    expect(backend.models()).toEqual([])
    await backend.refresh()
    expect(calls.every(call => call.headers['x-goog-api-key'] === 'the-key' && !call.url.includes('the-key'))).toBe(true)
    expect(backend.describe()[0]!.availability).toBe('available')
    const models = backend.models()
    expect(models.map(model => [model.id, model.name, model.price?.unitPrice])).toEqual([
      [NB3, 'Nano Banana 3', 0.0336], ['gemini-3-pro-image', 'Nano Banana Pro', 0.134], ['gemini-5-image-preview', 'gemini-5-image-preview', undefined],
    ])
    expect(models[0]).toMatchObject({ description: 'Makes pictures', maker: 'Google', inputModalities: ['text', 'image'] })
    expect(models[1]!.goodAt?.length).toBeGreaterThan(0)
    expect(saved).toHaveLength(1)
    expect(await backend.inputs!(NB3)).toEqual(pictureInputs(NB3))
  })

  it('keeps the last list when no key is stored, and asks Google nothing', async () => {
    const cached: GenModelInfo[] = [{ id: NB3, name: 'Nano Banana 3', artefact: 'image', inputModalities: ['text', 'image'], outputMediaTypes: ['image/jpeg'] }]
    for (const resolveApiKey of [async () => undefined, () => Promise.reject(new Error('store'))]) {
      const { backend, calls } = bench(() => Response.json({}), { cached, resolveApiKey, credential: { displayName: 'Google AI Studio', env: 'GOOGLE_API_KEY' } })
      await backend.refresh()
      expect(calls).toHaveLength(0)
      expect(backend.models().map(model => model.id)).toEqual([NB3])
      expect(backend.describe()[0]!.availability).toBe('no-credential')
      expect(backend.credential?.env).toBe('GOOGLE_API_KEY')
    }
  })

  it('reports a refused list, and stops at ten pages', async () => {
    await expect(bench(() => Response.json(BAD_KEY, { status: 400 })).backend.refresh()).rejects.toMatchObject({ code: 'AUTH' })
    const endless = bench(() => Response.json({ models: [], nextPageToken: 'again' }))
    await endless.backend.refresh()
    expect(endless.calls).toHaveLength(10)
  })
})

describe('settings and parsing', () => {
  const format = (model: string, settings: Record<string, unknown>) => pictureFormat(request({ model: { backend: 'google', model }, settings }))

  it('fits each value to what the model publishes', () => {
    expect(format('gemini-3-pro-image', { aspect: '1024x768', resolution: '1080p', background: 'transparent' })).toEqual({ type: 'image', aspect_ratio: '4:3', image_size: '2K' })
    expect(format('gemini-3-pro-image', { aspect: '1:8' })).toEqual({ type: 'image', aspect_ratio: '9:16' })
    expect(format(NB3, { aspect: '1:1', aspect_ratio: '21:9', resolution: '1K', image_size: '8K' })).toEqual({ type: 'image', aspect_ratio: '21:9', image_size: '8K' })
    // This model makes one size, so naming another is dropped.
    expect(format('gemini-3.1-flash-lite-image', { resolution: '4K' })).toEqual({ type: 'image' })
    // A model newer than the table takes what was asked.
    expect(format('gemini-5-image', { aspect: ' 16:9 ', resolution: '4K', image_size: undefined })).toEqual({ type: 'image', aspect_ratio: '16:9', image_size: '4K' })
    expect(format('gemini-5-image', { aspect: ' ', resolution: 4 })).toEqual({ type: 'image' })
  })

  it('offers the settings a model takes and none for a model it does not know', () => {
    expect(pictureInputs(NB3).map(field => field.name)).toEqual(['aspect_ratio', 'image_size', 'background'])
    expect(pictureInputs('gemini-3.1-flash-lite-image').map(field => field.name)).toEqual(['aspect_ratio'])
    expect(pictureInputs('gemini-5-image')).toEqual([])
  })

  it('knows a picture model by its id', () => {
    expect(['gemini-nano-banana-3', 'nano-banana-pro-preview', 'gemini-2.5-flash-image', 'gemini-3-pro-image-preview'].every(isPictureModel)).toBe(true)
    expect(['gemini-3.6-flash', 'imagen-4.0-generate-001', 'gemini-embedding-2'].some(isPictureModel)).toBe(false)
  })

  it('reads nothing out of answers that are not Google\'s', () => {
    expect(readFault('[]')).toEqual({ message: '', codes: '' })
    expect(pictureModelsFrom(null)).toEqual({ models: [] })
    expect(withoutSupersededPreviews([])).toEqual([])
    expect(readInteraction({ steps: [null, { type: 'model_output' }, { type: 'model_output', content: [null, { type: 'image', data: '' }, { type: 'image', data: 'QQ==' }] }], errors: [null] }))
      .toEqual({ outputs: [{ mediaType: 'image/jpeg', data: 'QQ==' }], reason: '', codes: '' })
    expect(classifyGoogleFailure(429, { message: '', codes: 'rate_limit_exceeded' })).toBe('RATE_LIMIT')
  })
})
