/**
 * The queue adapter: a media service whose generations run through a job
 * queue. `POST <queueUrl>/<endpoint>` enqueues the request, `status_url` is
 * polled until `COMPLETED`, `response_url` yields the result, and each result
 * file is downloaded into a base64 output. `refresh()` lists one live page per
 * category the service declares and re-reads whether a key is stored.
 * `inputs()` reads one endpoint's input schema from the service's OpenAPI
 * document, cached in memory and through the caller's disk callbacks, and the
 * same schema coerces each body to the wire types the endpoint names before
 * it is enqueued. Provider failures are translated into GenerationError codes;
 * raw provider errors never escape.
 *
 * Everything service-specific — the name in its messages, its endpoints, its
 * categories, the scheme its key is sent under — arrives as data from the
 * service directory, so a second queue-shaped service is a directory row
 * rather than a package.
 * @module @idealize/services/adapters/queue
 */

import { GENERATION_SCHEMA_VERSION, GenerationError } from '@idealize/generate'
import type {
  BackendCredential,
  CapabilityDescriptor,
  GenArtefact,
  GenerationBackend,
  GenerationOutput,
  GenerationProgressSink,
  GenExample,
  GenInputField,
  GenModelInfo,
} from '@idealize/generate'
import { coerceBody, enumRetryValues, FIRST_FRAME, inputFieldsFrom, LAST_FRAME, parseInputSchema } from './input-schema.ts'
import type { InputSchema } from './input-schema.ts'
import { exampleOutput } from './example-output.ts'
import {
  classifyStatus, endpointFor, queuePayload, refusalReason, refusedFields, requiredFieldDefaults, resultFilesFrom,
} from './queue-api.ts'
import type { ResultFile } from './queue-api.ts'
import { defaultMediaTypes, liveModelsFrom, mergeCatalog } from './queue-catalog.ts'
import type { QueueCategory } from './queue-catalog.ts'
import { modelPrice, pricesFrom, pricingUrls } from './queue-pricing.ts'
import { withModelFacts } from '../model-facts.ts'
import type { ListedPrice } from './queue-pricing.ts'

/** How a service wants its key presented on the wire. */
export interface ServiceAuth {
  /** Header the key is sent in. */
  header: string
  /** Text placed before the key, `''` when the key is sent bare. */
  prefix: string
}

/** Construction options for {@link createQueueBackend}. */
export interface QueueBackendOptions {
  /** Registry id — the `provider` half of stored model choices. */
  id: string
  /** The service's own name for itself, used in every message the person can read. */
  name: string
  /** Catalogue API origin including its version segment, no trailing slash. */
  baseUrl: string
  /** Queue API origin, no trailing slash. */
  queueUrl: string
  /** The catalogue categories to list, and what each implies. */
  categories: readonly QueueCategory[]
  /** How the key is presented on the wire. */
  auth: ServiceAuth
  /** Whole-generation timeout in milliseconds, enqueue to last download. */
  timeoutMs: number
  /** Milliseconds between status polls. */
  pollIntervalMs: number
  /** The key the person pastes under Brains: its display name and credential environment name. */
  credential: BackendCredential
  /** Resolve the API key per operation (the credentials seam's re-resolve rule). */
  resolveApiKey(): Promise<string | undefined>
  /** The catalogue this service last gave, read from disk; empty on a first run. */
  cached?: readonly GenModelInfo[]
  /** Record a freshly fetched catalogue; the adapter never decides where it goes. */
  onCatalog?(models: readonly GenModelInfo[]): void
  /**
   * Where the service publishes one endpoint's OpenAPI document, `{id}`
   * standing for the endpoint id. Absent when it publishes none: `inputs()`
   * then resolves empty and bodies go out as the seam built them.
   */
  inputSchemaUrl?: string
  /** The input schema this service last gave for an endpoint, read from disk; undefined on a first use. */
  cachedInputs?(modelId: string): InputSchema | undefined
  /** Record a freshly fetched input schema; the adapter never decides where it goes. */
  onInputSchema?(modelId: string, schema: InputSchema): void
  /**
   * Where the service prices its endpoints (`?endpoint_id=` repeated). Absent
   * when it publishes no prices; a refresh then leaves prices as they were.
   * The request carries the person's key, so prices are fetched only when one
   * is stored.
   */
  pricingUrl?: string
  /**
   * Where the service starts a file upload. A clip or a sound a request
   * carries is uploaded there and sent as the address it is given; absent, or
   * when the upload fails, the file travels inside the request as a data URL.
   */
  uploadUrl?: string
  /** First wait in milliseconds before retrying a rate-limited catalogue read; doubles per retry. */
  retryDelayMs?: number
  /** Fetch used for every request; injectable for keyless tests. */
  fetchImpl?: typeof fetch
}

/** The body fields that carry a clip, a sound, or a frame a clip must open or close on. */
const HOSTED_FIELDS = ['video_url', 'audio_url', 'model_url', FIRST_FRAME, LAST_FRAME] as const

/** Catalogue and pricing reads retried after a 429 before the refresh gives up. */
const RATE_LIMIT_RETRIES = 4

/** Catalogue pages read per category before the refresh stops, against a cursor that never ends. */
const MAX_PAGES = 50

/** The backend plus its adapter-side refresh and input-schema read. */
export interface QueueBackend extends GenerationBackend {
  refresh(): Promise<void>
  inputs(modelId: string): Promise<readonly GenInputField[]>
  example(modelId: string): Promise<GenExample | undefined>
}

/**
 * Group a model list into one descriptor per artefact the service serves.
 *
 * The artefacts come from the service's declared categories, not from the
 * models it happens to have listed: a service with no catalogue yet still
 * makes what it makes, and the Add list and the space launcher read these
 * descriptors to say so.
 */
function describeModels(
  models: readonly GenModelInfo[], categories: readonly QueueCategory[], available: boolean,
): CapabilityDescriptor[] {
  const byArtefact = new Map<GenArtefact, GenModelInfo[]>()
  for (const category of categories) byArtefact.set(category.artefact, [])
  for (const model of models) {
    const group = byArtefact.get(model.artefact) ?? []
    group.push(model)
    byArtefact.set(model.artefact, group)
  }
  return [...byArtefact.entries()].map(([artefact, group]) => ({
    operation: 'generate',
    artefact,
    inputModalities: [...new Set(group.length === 0
      ? categories.filter(category => category.artefact === artefact).flatMap(category => category.inputModalities)
      : group.flatMap(model => model.inputModalities))],
    outputMediaTypes: defaultMediaTypes(artefact),
    availability: available ? 'available' : 'no-credential',
    schemaVersion: GENERATION_SCHEMA_VERSION,
  }))
}

/** The media type of one downloaded file: the result's stated type, else the response header, else the URL's extension. */
function mediaTypeOf(stated: string | undefined, header: string | null, url: string): string {
  if (stated !== undefined) return stated
  const fromHeader = header?.split(';')[0]?.trim()
  if (fromHeader !== undefined && fromHeader !== '' && fromHeader !== 'application/octet-stream') return fromHeader
  const extension = /\.([a-z0-9]{2,4})(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase()
  const byExtension: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
    mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4',
    glb: 'model/gltf-binary',
  }
  return (extension === undefined ? undefined : byExtension[extension]) ?? 'application/octet-stream'
}

/**
 * Whether a result file is a binary glTF: stated as one, or unstated with a
 * `.glb` name. The only 3D format the view, the project and Blender take.
 */
function isGlb(file: ResultFile): boolean {
  if (file.contentType !== undefined) return file.contentType.split(';')[0]?.trim() === 'model/gltf-binary'
  return /\.glb(?:$|[?#])/i.test(file.url)
}

/**
 * Create one queue-shaped media backend.
 * @param options - the service's identity, endpoints, categories, auth, timeouts, credential resolution, cached catalogue, and test fetch.
 * @returns the backend to register with `ctx.generation`.
 */
export function createQueueBackend(options: QueueBackendOptions): QueueBackend {
  const fetchImpl = options.fetchImpl ?? fetch
  let models: readonly GenModelInfo[] = options.cached ?? []
  let credentialConfigured = false
  const schemas = new Map<string, InputSchema>()

  /**
   * Fetch one endpoint's OpenAPI document and read its input schema and,
   * when the model is in the catalogue, its example output, recording both.
   * Undefined when the document carries neither. Rejects when the fetch fails.
   */
  const fetchSchema = async (modelId: string, template: string): Promise<InputSchema | undefined> => {
    const url = template.replace('{id}', modelId)
    let response: Response
    try {
      response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(options.timeoutMs) })
    } catch (error) {
      throw new GenerationError(`the ${options.name} input schema request for ${modelId} failed to send`, 'PROVIDER_ERROR', { cause: error })
    }
    if (!response.ok) {
      throw new GenerationError(
        `${options.name} refused the input schema request for ${modelId} (${String(response.status)})`,
        classifyStatus(response.status),
        { status: response.status },
      )
    }
    const document: unknown = await response.json().catch(() => null)
    const parsed = parseInputSchema(document)
    const artefact = models.find(model => model.id === modelId)?.artefact
    // null records "looked, none found", so a model without an example is
    // not fetched again each time it is opened. A document with neither an
    // input schema nor an example is not recorded, and is read again next time.
    const example = artefact === undefined ? undefined : exampleOutput(document, artefact) ?? null
    if (parsed === undefined && (example === undefined || example === null)) return undefined
    const schema: InputSchema = { ...parsed ?? { properties: [] }, ...example === undefined ? {} : { example } }
    schemas.set(modelId, schema)
    options.onInputSchema?.(modelId, schema)
    return schema
  }

  /**
   * One endpoint's input schema: memory, then the caller's disk cache, then
   * the service's document. Undefined when the service publishes no schema
   * URL or the document carries no input schema. Rejects when the fetch fails.
   */
  const schemaFor = async (modelId: string): Promise<InputSchema | undefined> => {
    const template = options.inputSchemaUrl
    if (template === undefined) return undefined
    const held = schemas.get(modelId) ?? options.cachedInputs?.(modelId)
    if (held !== undefined) {
      schemas.set(modelId, held)
      return held
    }
    return fetchSchema(modelId, template)
  }

  const resolveKey = async (): Promise<string> => {
    let key: string | undefined
    try {
      key = await options.resolveApiKey()
    } catch (error) {
      throw new GenerationError(`the ${options.name} API key could not be resolved`, 'MISSING_CREDENTIAL', { cause: error })
    }
    if (key === undefined || key === '') {
      throw new GenerationError(`no ${options.name} API key is stored; paste one under Brains`, 'MISSING_CREDENTIAL')
    }
    return key
  }

  /** One request to the service, translating transport failures; the caller reads the response. */
  const send = async (url: string, init: RequestInit, signal: AbortSignal, what: string): Promise<Response> => {
    try {
      return await fetchImpl(url, { ...init, signal })
    } catch (error) {
      if (signal.aborted) {
        if (error instanceof DOMException && error.name === 'TimeoutError') {
          throw new GenerationError(`${options.name} did not finish within ${String(options.timeoutMs)}ms`, 'TIMEOUT', { cause: error })
        }
        throw new GenerationError('the generation was aborted', 'ABORTED', { cause: error })
      }
      throw new GenerationError(`the ${options.name} ${what} request failed to send`, 'PROVIDER_ERROR', { cause: error })
    }
  }

  /** The body of a refusal, `''` when it cannot be read. */
  const refusalText = (response: Response): Promise<string> => response.text().catch(() => '')

  /** Throw the GenerationError for a refused response; `text` is its body when the caller has already read it. */
  const refuse = async (response: Response, what: string, text?: string): Promise<never> => {
    const reason = refusalReason(text ?? await refusalText(response))
    const retryAfter = Number(response.headers.get('retry-after'))
    throw new GenerationError(
      `${options.name} refused the ${what} (${String(response.status)})${reason === '' ? '' : `: ${reason}`}`,
      classifyStatus(response.status),
      {
        status: response.status,
        ...Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {},
      },
    )
  }

  /**
   * The body with each clip or sound it carries uploaded and named by address.
   * A clip of a few seconds is several megabytes, more than a request body
   * carries well. A file that cannot be uploaded stays in the body as built.
   */
  const withFilesHosted = async (body: Record<string, unknown>, key: string, signal: AbortSignal): Promise<Record<string, unknown>> => {
    const address = options.uploadUrl
    if (address === undefined) return body
    const hosted = { ...body }
    for (const field of HOSTED_FIELDS) {
      const value = hosted[field]
      const parts = typeof value === 'string' ? /^data:([^;,]+);base64,(.+)$/s.exec(value) : null
      if (parts === null) continue
      const type = parts[1] as string
      try {
        const begun = await fetchImpl(address, {
          method: 'POST',
          headers: { [options.auth.header]: `${options.auth.prefix}${key}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ content_type: type, file_name: `studio.${type.split('/')[1] as string}` }),
          signal,
        })
        if (!begun.ok) continue
        const { upload_url: target, file_url: file } = await begun.json() as { upload_url?: unknown; file_url?: unknown }
        if (typeof target !== 'string' || typeof file !== 'string' || !target.startsWith('https://') || !file.startsWith('https://')) continue
        // The upload address is the service's storage, not the service: it gets the bytes and no key.
        const put = await fetchImpl(target, {
          method: 'PUT', headers: { 'content-type': type }, body: Buffer.from(parts[2] as string, 'base64'), signal, redirect: 'error', credentials: 'omit',
        })
        if (put.ok) hosted[field] = file
      } catch {
        // The file goes inside the request; an aborted signal is reported by the enqueue that follows.
      }
    }
    return hosted
  }

  const wait = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

  const generateOne = async (
    info: GenModelInfo,
    endpoint: string,
    body: Record<string, unknown>,
    onProgress: GenerationProgressSink,
    signal: AbortSignal,
    key: string,
  ): Promise<GenerationOutput[]> => {
    const headers = { [options.auth.header]: `${options.auth.prefix}${key}`, 'content-type': 'application/json', accept: 'application/json' }
    onProgress({ phase: 'sending' })
    const what = `${info.artefact} generation`
    const post = (payload: Record<string, unknown>): Promise<Response> =>
      send(`${options.queueUrl}/${endpoint}`, { method: 'POST', headers, body: JSON.stringify(payload) }, signal, what)
    let enqueue = await post(body)
    if (enqueue.status === 422) {
      // A 422 naming only required fields the seam has a default for (fal's
      // music endpoints want `lyrics` beside `prompt`), or values outside a
      // literal enum the body can be coerced to (`duration: 5` where the
      // endpoint wants `"5"`, when no schema was known beforehand), is sent
      // once more with those fields filled; any other 422 is the refusal it
      // reads as.
      const text = await refusalText(enqueue)
      const defaults = requiredFieldDefaults(text, body)
      const literals = enumRetryValues(refusedFields(text), body)
      if (defaults === undefined && literals === undefined) await refuse(enqueue, what, text)
      enqueue = await post({ ...body, ...defaults, ...literals })
    }
    if (!enqueue.ok) await refuse(enqueue, what)
    const ticket = await enqueue.json().catch(() => null) as { status_url?: unknown; response_url?: unknown; cancel_url?: unknown } | null
    const statusUrl = ticket?.status_url
    const responseUrl = ticket?.response_url
    if (typeof statusUrl !== 'string' || typeof responseUrl !== 'string') {
      throw new GenerationError(`the ${options.name} queue answered without a status URL`, 'PROVIDER_ERROR')
    }
    onProgress({ phase: 'queued' })
    for (;;) {
      const status = await send(statusUrl, { headers }, signal, 'status')
      if (!status.ok) await refuse(status, 'status read')
      const state = (await status.json().catch(() => null) as { status?: unknown; queue_position?: unknown } | null)
      if (state?.status === 'COMPLETED') break
      if (state?.status !== 'IN_QUEUE' && state?.status !== 'IN_PROGRESS') {
        throw new GenerationError(`the ${options.name} queue reported an unknown state "${String(state?.status)}"`, 'PROVIDER_ERROR')
      }
      const position = typeof state.queue_position === 'number' ? ` (position ${String(state.queue_position)})` : ''
      onProgress({ phase: state.status === 'IN_QUEUE' ? 'queued' : 'sending', message: `${state.status === 'IN_QUEUE' ? 'queued' : 'running'}${position}` })
      try {
        await wait(options.pollIntervalMs, signal)
      } catch (error) {
        if (typeof ticket?.cancel_url === 'string') void fetchImpl(ticket.cancel_url, { method: 'PUT', headers }).catch(() => undefined)
        if (error instanceof DOMException && error.name === 'TimeoutError') {
          throw new GenerationError(`${options.name} did not finish within ${String(options.timeoutMs)}ms`, 'TIMEOUT', { cause: error })
        }
        throw new GenerationError('the generation was aborted', 'ABORTED', { cause: error })
      }
    }
    onProgress({ phase: 'receiving' })
    const result = await send(responseUrl, { headers }, signal, 'result')
    if (!result.ok) await refuse(result, what)
    const files = resultFilesFrom(await result.json().catch(() => null))
    const outputs: GenerationOutput[] = []
    const seen = new Set<string>()
    for (const file of files) {
      // A 3D result names its mesh more than once (`model_mesh` and
      // `model_urls.glb`), beside other formats (FBX, OBJ, USDZ, STL) and a
      // preview picture: each address is read once, only a binary glTF is
      // read at all, and a 3D result is one model.
      if (seen.has(file.url)) continue
      seen.add(file.url)
      if (info.artefact === 'model' && (outputs.length > 0 || !isGlb(file))) continue
      const download = await send(file.url, {}, signal, 'download')
      if (!download.ok) await refuse(download, 'result download')
      const mediaType = mediaTypeOf(file.contentType, download.headers.get('content-type'), file.url)
      if (!mediaType.startsWith(`${info.artefact}/`)) continue
      outputs.push({ mediaType, data: Buffer.from(await download.arrayBuffer()).toString('base64') })
    }
    return outputs
  }

  /**
   * GET one catalogue or pricing page as JSON, waiting and retrying when the
   * service rate-limits (429): its `retry-after` when it states one, else a
   * doubling delay. Any other refusal throws at once.
   */
  const readCatalogue = async (url: string, what: string, headers: Record<string, string>): Promise<unknown> => {
    let delay = options.retryDelayMs ?? 2000
    for (let attempt = 0; ; attempt++) {
      const response = await fetchImpl(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(options.timeoutMs) })
      if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
        const stated = Number(response.headers.get('retry-after'))
        await new Promise(resolve => setTimeout(resolve, Number.isFinite(stated) && stated > 0 ? stated * 1000 : delay))
        delay *= 2
        continue
      }
      if (!response.ok) {
        throw new GenerationError(
          `${options.name} refused the ${what} request (${String(response.status)})`,
          classifyStatus(response.status),
          { status: response.status },
        )
      }
      // A description can carry raw control characters, which strict JSON
      // parsing refuses; they are replaced before parsing.
      return JSON.parse((await response.text()).replace(/[\u0000-\u001f]+/g, ' ')) as unknown
    }
  }

  /** Every listed price for the given endpoints, batched and paged. */
  const readPrices = async (pricingUrl: string, ids: readonly string[], key: string): Promise<Map<string, ListedPrice>> => {
    const prices = new Map<string, ListedPrice>()
    const headers = { [options.auth.header]: `${options.auth.prefix}${key}` }
    for (const first of pricingUrls(pricingUrl, ids)) {
      let url = first
      for (let page = 0; page < MAX_PAGES; page++) {
        const body = await readCatalogue(url, 'pricing', headers) as { next_cursor?: unknown; has_more?: unknown } | null
        for (const [id, price] of pricesFrom(body)) prices.set(id, price)
        const next = body?.next_cursor
        if (body?.has_more !== true || typeof next !== 'string' || next === '') break
        const paged = new URL(first)
        paged.searchParams.set('cursor', next)
        url = paged.toString()
      }
    }
    return prices
  }

  return {
    id: options.id,
    credential: options.credential,
    describe: () => describeModels(models, options.categories, credentialConfigured),
    models: () => withModelFacts(models, id => (schemas.get(id) ?? options.cachedInputs?.(id))?.properties),
    refresh: async () => {
      const key = await options.resolveApiKey().then(value => value === '' ? undefined : value, () => undefined)
      credentialConfigured = key !== undefined
      const live: GenModelInfo[] = []
      for (const entry of options.categories) {
        let cursor: string | undefined
        for (let page = 0; page < MAX_PAGES; page++) {
          const url = new URL(`${options.baseUrl}/models`)
          url.searchParams.set('limit', '100')
          url.searchParams.set('category', entry.category)
          if (cursor !== undefined) url.searchParams.set('cursor', cursor)
          const body = await readCatalogue(url.toString(), `${entry.category} catalogue`, {}) as
            { next_cursor?: unknown; has_more?: unknown } | null
          live.push(...liveModelsFrom(body, options.categories))
          const next = body?.next_cursor
          if (body?.has_more !== true || typeof next !== 'string' || next === '' || next === cursor) break
          cursor = next
        }
      }
      // A model the service has dropped stays in the cache (mergeCatalog
      // keeps known rows), so a refresh cut short never shrinks the picker.
      models = mergeCatalog(models, live)
      if (key !== undefined && options.pricingUrl !== undefined) {
        // Prices are a nicety beside the catalogue: a failed price read keeps
        // the prices already known and the catalogue still lands.
        try {
          const prices = await readPrices(options.pricingUrl, models.map(model => model.id), key)
          models = models.map((model) => {
            const listed = prices.get(model.id)
            return listed === undefined ? model : { ...model, price: modelPrice(listed, model.artefact) }
          })
        } catch (error) {
          options.onCatalog?.(models)
          throw error
        }
      }
      options.onCatalog?.(models)
    },
    example: async (modelId) => {
      const template = options.inputSchemaUrl
      if (template === undefined) return undefined
      const held = schemas.get(modelId) ?? options.cachedInputs?.(modelId)
      // A schema cached before examples were read carries no answer either
      // way; the document is read again to find one.
      if (held !== undefined && held.example !== undefined) {
        schemas.set(modelId, held)
        return held.example ?? undefined
      }
      return (await fetchSchema(modelId, template))?.example ?? undefined
    },
    inputs: async (modelId) => {
      const schema = await schemaFor(modelId)
      return schema === undefined ? [] : inputFieldsFrom(schema)
    },
    generate: async (request, onProgress, signal) => {
      const info = models.find(model => model.id === request.model.model)
      if (info === undefined) {
        throw new GenerationError(`${options.name} offers no model "${request.model.model}"`, 'NO_MODEL')
      }
      onProgress({ phase: 'queued' })
      const key = await resolveKey()
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)])
      // A reference image sends a text-to-video request to its image-to-video
      // sibling; the schema read follows the endpoint actually enqueued on.
      const endpoint = endpointFor(info.id, request)
      // A schema that cannot be read must not stop the generation: the body
      // goes out as built and the 422 fallback coerces what fal refuses.
      const schema = await schemaFor(endpoint).catch(() => undefined)
      const body = await withFilesHosted(queuePayload(request), key, bounded)
      const outputs = await generateOne(info, endpoint, schema === undefined ? body : coerceBody(body, schema), onProgress, bounded, key)
      if (outputs.length === 0) {
        throw new GenerationError(`the ${options.name} result carried no ${info.artefact} file`, 'PROVIDER_ERROR')
      }
      onProgress({ phase: 'done' })
      return {
        schemaVersion: GENERATION_SCHEMA_VERSION,
        backend: options.id,
        model: info.id,
        artefact: info.artefact,
        outputs,
        timestamp: Date.now(),
      }
    },
  }
}
