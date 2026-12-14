/**
 * The Google adapter: pictures made and changed on the person's own Google AI
 * Studio key, through the Interactions API. One request answers one picture,
 * carried inside the response. `refresh()` reads the models the key can use.
 * Failures are translated into GenerationError codes; a raw provider error
 * never escapes.
 * @module @idealize/services/adapters/google
 */

import { GENERATION_SCHEMA_VERSION, GenerationError } from '@idealize/generate'
import type {
  BackendCredential, GenerationBackend, GenerationOutput, GenerationRequest, GenModelInfo,
} from '@idealize/generate'
import {
  classifyGoogleFailure, interactionBody, pictureInputs, pictureModel, pictureModelsFrom, pictureParts, readFault, readInteraction,
  withoutSupersededPreviews,
} from './google-api.ts'
import type { InteractionAnswer, PicturePart } from './google-api.ts'
import { GOOGLE_PICTURE_MODELS } from './google-models.ts'
import { controlsFromInputs, mediaFacts } from '../model-facts.ts'

/** The API revision the request and answer fields here were read from. */
const API_REVISION = '2026-05-20'

/** Google's stated ceiling for a request that carries its pictures inside it, in bytes. */
const INLINE_REQUEST_BYTES = 20_000_000

/** Models asked for per page of the list, the most Google gives, and the pages read at most. */
const LIST_PAGE = 1000
const LIST_PAGES = 10

/** Construction options for {@link createGoogleBackend}. */
export interface GoogleBackendOptions {
  /** Registry id — the `provider` half of stored model choices. */
  id: string
  /** The service's own name for itself, used in every message the person can read. */
  name: string
  /** API origin including its version segment, no trailing slash. */
  baseUrl: string
  /** Whole-generation timeout in milliseconds, uploads included. */
  timeoutMs: number
  /** The key the person pastes: its display name and credential environment name. */
  credential?: BackendCredential
  /** Resolve the API key per operation (the credentials seam's re-resolve rule). */
  resolveApiKey(): Promise<string | undefined>
  /** The catalogue this service last gave, read from disk; empty on a first run. */
  cached?: readonly GenModelInfo[]
  /** Record a freshly fetched catalogue; the adapter never decides where it goes. */
  onCatalog?(models: readonly GenModelInfo[]): void
  /** Fetch used for every request; injectable for keyless tests. */
  fetchImpl?: typeof fetch
}

/** The backend plus its adapter-side control: the catalogue refresh. */
export interface GoogleBackend extends GenerationBackend {
  refresh(): Promise<void>
}

/** A picture stored with Google for one request. */
interface UploadedPicture {
  part: PicturePart
  /** Google's name for the file (`files/abc`), which is what deletes it. */
  name?: string
}

/**
 * Create the Google picture backend.
 * @param options - the service's identity, endpoint, timeout, credential resolution, cached catalogue, and test fetch.
 * @returns the backend to register with `ctx.generation`.
 */
export function createGoogleBackend(options: GoogleBackendOptions): GoogleBackend {
  const fetchImpl = options.fetchImpl ?? fetch
  let models: readonly GenModelInfo[] = options.cached ?? []
  let credentialConfigured = false

  /** One keyed request. A redirect is refused, because the key travels in a header a redirect would carry on. */
  const send = async (url: string, key: string, init: RequestInit, signal: AbortSignal, what: string): Promise<Response> => {
    try {
      return await fetchImpl(url, {
        ...init,
        headers: { ...init.headers as Record<string, string> | undefined, 'x-goog-api-key': key },
        redirect: 'error',
        credentials: 'omit',
        signal,
      })
    } catch (error) {
      if (signal.aborted) {
        if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
          throw new GenerationError(`${options.name} did not finish within ${String(options.timeoutMs)}ms`, 'TIMEOUT', { cause: error })
        }
        throw new GenerationError('the generation was aborted', 'ABORTED', { cause: error })
      }
      throw new GenerationError(`the ${options.name} ${what} request failed to send`, 'PROVIDER_ERROR', { cause: error })
    }
  }

  /** Throw the GenerationError for a refused response. */
  const refuse = async (response: Response, what: string): Promise<never> => {
    const fault = readFault(await response.text().catch(() => ''))
    const retryAfter = Number(response.headers.get('retry-after'))
    throw new GenerationError(
      `${options.name} refused the ${what} (${String(response.status)})${fault.message === '' ? '' : `: ${fault.message}`}`,
      classifyGoogleFailure(response.status, fault),
      {
        status: response.status,
        ...Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {},
      },
    )
  }

  const resolveKey = async (): Promise<string> => {
    let key: string | undefined
    try {
      key = await options.resolveApiKey()
    } catch (error) {
      throw new GenerationError(`the ${options.name} API key could not be resolved`, 'MISSING_CREDENTIAL', { cause: error })
    }
    if (key === undefined || key === '') {
      throw new GenerationError(`no ${options.name} API key is stored; paste one under Models`, 'MISSING_CREDENTIAL')
    }
    return key
  }

  /** Store one picture with Google, for a request too large to carry it. */
  const upload = async (picture: { mime_type: string; data: string }, key: string, signal: AbortSignal): Promise<UploadedPicture> => {
    const bytes = Buffer.from(picture.data, 'base64')
    const base = new URL(options.baseUrl)
    const begun = await send(`${base.origin}/upload${base.pathname}/files`, key, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-upload-protocol': 'resumable',
        'x-goog-upload-command': 'start',
        'x-goog-upload-header-content-length': String(bytes.length),
        'x-goog-upload-header-content-type': picture.mime_type,
      },
      body: JSON.stringify({ file: { display_name: 'studio' } }),
    }, signal, 'upload')
    if (!begun.ok) return refuse(begun, 'picture upload')
    const target = begun.headers.get('x-goog-upload-url')
    if (target === null || !URL.canParse(target) || new URL(target).origin !== base.origin) {
      throw new GenerationError(`${options.name} gave no address to upload the picture to`, 'PROVIDER_ERROR')
    }
    const stored = await send(target, key, {
      method: 'POST',
      headers: { 'x-goog-upload-offset': '0', 'x-goog-upload-command': 'upload, finalize' },
      body: bytes,
    }, signal, 'upload')
    if (!stored.ok) return refuse(stored, 'picture upload')
    const file = (await stored.json().catch(() => undefined) as { file?: { uri?: unknown; name?: unknown } } | undefined)?.file
    if (typeof file?.uri !== 'string') throw new GenerationError(`${options.name} did not say where it stored the picture`, 'PROVIDER_ERROR')
    return { part: { type: 'image', mime_type: picture.mime_type, uri: file.uri }, ...typeof file.name === 'string' ? { name: file.name } : {} }
  }

  /** Ask for one picture. */
  const ask = async (body: string, key: string, signal: AbortSignal): Promise<InteractionAnswer> => {
    const response = await send(`${options.baseUrl}/interactions`, key, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'api-revision': API_REVISION },
      body,
    }, signal, 'picture')
    if (!response.ok) return refuse(response, 'picture')
    let parsed: unknown
    try {
      parsed = await response.json()
    } catch (error) {
      if (signal.aborted) throw new GenerationError('the generation was stopped while its picture was arriving', signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED', { cause: error })
      throw new GenerationError(`the ${options.name} answer could not be read`, 'PROVIDER_ERROR', { cause: error })
    }
    const answer = readInteraction(parsed)
    if (answer.outputs.length === 0) {
      throw new GenerationError(
        `${options.name} made no picture${answer.reason === '' ? '' : `: ${answer.reason}`}`,
        classifyGoogleFailure(response.status, { message: answer.reason, codes: answer.codes }),
      )
    }
    return answer
  }

  /** The request body, its pictures inside it or, past Google's ceiling, uploaded and named by address. */
  const prepare = async (request: GenerationRequest, key: string, signal: AbortSignal, uploaded: string[]): Promise<string> => {
    const pictures = pictureParts(request)
    const inline = JSON.stringify(interactionBody(request, pictures))
    if (pictures.length === 0 || Buffer.byteLength(inline) <= INLINE_REQUEST_BYTES) return inline
    const parts: PicturePart[] = []
    for (const picture of pictures) {
      const stored = await upload(picture, key, signal)
      if (stored.name !== undefined) uploaded.push(stored.name)
      parts.push(stored.part)
    }
    return JSON.stringify(interactionBody(request, parts))
  }

  return {
    id: options.id,
    ...options.credential === undefined ? {} : { credential: options.credential },
    // Stated without a catalogue: the list needs a key, and the service has to say what it makes before one is stored.
    describe: () => [{
      operation: 'generate',
      artefact: 'image',
      inputModalities: ['text', 'image'],
      outputMediaTypes: ['image/jpeg', 'image/png'],
      availability: credentialConfigured ? 'available' : 'no-credential',
      schemaVersion: GENERATION_SCHEMA_VERSION,
    }],
    models: () => models.map((model) => {
      // The good-at labels are filed under the id OpenRouter lists the same model by.
      const { goodAt } = mediaFacts(`google/${model.id}`)
      const inputs = pictureInputs(model.id).map(field => ({ name: field.name, ...field.kind === 'enum' ? { enum: field.values } : {} }))
      return {
        ...model,
        ...inputs.length === 0 ? {} : { controls: controlsFromInputs('image', inputs) },
        ...goodAt === undefined ? {} : { goodAt },
      }
    }),
    inputs: modelId => Promise.resolve(pictureInputs(modelId)),
    refresh: async () => {
      const key = await options.resolveApiKey().catch(() => undefined)
      credentialConfigured = key !== undefined && key !== ''
      if (key === undefined || key === '') return
      const signal = AbortSignal.timeout(options.timeoutMs)
      const listed: GenModelInfo[] = []
      let token: string | undefined
      for (let page = 0; page < LIST_PAGES; page += 1) {
        const query = new URLSearchParams({ pageSize: String(LIST_PAGE), ...token === undefined ? {} : { pageToken: token } })
        const response = await send(`${options.baseUrl}/models?${query.toString()}`, key, {}, signal, 'model list')
        if (!response.ok) await refuse(response, 'model list request')
        const read = pictureModelsFrom(await response.json())
        listed.push(...read.models)
        token = read.next
        if (token === undefined) break
      }
      models = withoutSupersededPreviews(listed)
      options.onCatalog?.(models)
    },
    generate: async (request, onProgress, signal) => {
      const id = request.model.model
      // A published model runs before the first list arrives, so a key pasted a moment ago already works.
      const info = models.find(model => model.id === id) ?? (id in GOOGLE_PICTURE_MODELS ? pictureModel(id) : undefined)
      if (info === undefined) throw new GenerationError(`${options.name} offers no model "${id}"`, 'NO_MODEL')
      onProgress({ phase: 'queued' })
      const key = await resolveKey()
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)])
      const uploaded: string[] = []
      try {
        onProgress({ phase: 'sending' })
        const body = await prepare(request, key, bounded, uploaded)
        // The API has no count field: each picture is its own request, and its own charge.
        const count = request.settings?.['count']
        const asked = typeof count === 'number' && Number.isInteger(count) && count > 1 ? count : 1
        const answers = await Promise.allSettled(Array.from({ length: asked }, () => ask(body, key, bounded)))
        const made = answers.flatMap(answer => answer.status === 'fulfilled' ? [answer.value] : [])
        // One failure among several keeps the pictures that were made, because they are charged for.
        if (made.length === 0) throw (answers[0] as PromiseRejectedResult).reason
        const outputs: GenerationOutput[] = made.flatMap(answer => answer.outputs)
        onProgress({ phase: 'done' })
        return {
          schemaVersion: GENERATION_SCHEMA_VERSION,
          backend: options.id,
          model: info.id,
          artefact: 'image',
          outputs,
          ...made.length === 1 && made[0]?.usage !== undefined ? { usage: made[0].usage } : {},
          timestamp: Date.now(),
        }
      } finally {
        for (const name of uploaded) {
          // Google deletes an upload itself after 48 hours, so a delete that fails leaves nothing to undo.
          void send(`${options.baseUrl}/${name}`, key, { method: 'DELETE' }, AbortSignal.timeout(options.timeoutMs), 'clean-up').catch(() => {})
        }
      }
    },
  }
}
