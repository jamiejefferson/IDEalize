/**
 * Google's picture requests and answers, pure: build the Interactions API
 * body, read the pictures out of the answer, and classify a refusal into the
 * shared GenerationError codes.
 * @module @idealize/services/adapters/google-api
 */

import type { GenerationErrorCode, GenerationOutput, GenerationRequest, GenInputField, GenModelInfo } from '@idealize/generate'
import { classifyStatus } from './images-api.ts'
import { coerceLiteral } from './input-schema.ts'
import { GOOGLE_BACKGROUNDS, GOOGLE_PICTURE_MODELS, isPictureModel } from './google-models.ts'

/** One picture as the request carries it: inside the body, or by the address of an uploaded file. */
export type PicturePart =
  | { type: 'image'; mime_type: string; data: string }
  | { type: 'image'; mime_type: string; uri: string }

/** A value as an object's fields; undefined for anything else. */
function fieldsOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/**
 * The pictures a request carries, as parts of the body.
 * @param request - the task request.
 * @returns one part per picture attachment, in order.
 */
export function pictureParts(request: GenerationRequest): { type: 'image'; mime_type: string; data: string }[] {
  return (request.attachments ?? [])
    .filter(attachment => attachment.mediaType.startsWith('image/'))
    .map(attachment => ({ type: 'image', mime_type: attachment.mediaType, data: attachment.data }))
}

/**
 * The picture settings of a request under Google's names. `aspect` (`16:9` or
 * `1024x768`) becomes `aspect_ratio`, and `resolution` becomes `image_size`; a
 * setting already carrying Google's name wins. Each value becomes the nearest
 * one the model publishes. A setting Google has no field for is left out,
 * because the API refuses a request that names one.
 * @param request - the task request.
 * @returns the `response_format` object.
 */
export function pictureFormat(request: GenerationRequest): Record<string, string> {
  const settings = request.settings ?? {}
  const published = GOOGLE_PICTURE_MODELS[request.model.model]
  const format: Record<string, string> = { type: 'image' }
  const set = (field: string, value: unknown, values: readonly string[] | undefined): void => {
    const fitted = values === undefined
      ? typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
      : coerceLiteral(value, values)
    if (fitted !== undefined) format[field] = fitted
  }
  const aspect = settings['aspect_ratio'] ?? settings['aspect']
  set('aspect_ratio', typeof aspect === 'string' ? aspect.trim().replace(/^(\d+)x(\d+)$/i, '$1:$2') : aspect, published?.aspects)
  set('image_size', settings['image_size'] ?? settings['resolution'], published?.sizes)
  if (published?.background === true) set('background', settings['background'], GOOGLE_BACKGROUNDS)
  return format
}

/**
 * The body of `POST /interactions`. `store` is off because Google otherwise
 * keeps the request and its pictures, for 55 days on a paid account.
 * @param request - the task request.
 * @param pictures - the pictures to change or draw from.
 * @returns the JSON body.
 */
export function interactionBody(request: GenerationRequest, pictures: readonly PicturePart[]): Record<string, unknown> {
  return {
    model: request.model.model,
    input: [{ type: 'text', text: request.prompt }, ...pictures],
    response_format: pictureFormat(request),
    store: false,
  }
}

/** What one answer held. */
export interface InteractionAnswer {
  outputs: GenerationOutput[]
  /** Why there is no picture, in Google's or the model's own words; empty when neither said. */
  reason: string
  /** The machine names beside the reason, joined, for {@link classifyGoogleFailure}. */
  codes: string
  usage?: Readonly<Record<string, unknown>>
}

/**
 * Read an answer. Only the `model_output` steps count: the `thought` steps
 * carry drafts the model made on the way to the final picture.
 * @param body - the parsed answer (wire boundary: untrusted).
 * @returns the pictures, and the reason when there are none.
 */
export function readInteraction(body: unknown): InteractionAnswer {
  const answer = fieldsOf(body) ?? {}
  const outputs: GenerationOutput[] = []
  const words: string[] = []
  const codes: string[] = typeof answer['status'] === 'string' ? [answer['status']] : []
  for (const step of Array.isArray(answer['steps']) ? answer['steps'].map(fieldsOf) : []) {
    if (step?.['type'] !== 'model_output' || !Array.isArray(step['content'])) continue
    for (const part of step['content'].map(fieldsOf)) {
      if (part?.['type'] === 'image' && typeof part['data'] === 'string' && part['data'] !== '') {
        outputs.push({ mediaType: typeof part['mime_type'] === 'string' ? part['mime_type'] : 'image/jpeg', data: part['data'] })
      }
      if (part?.['type'] === 'text' && typeof part['text'] === 'string') words.push(part['text'].trim())
    }
  }
  const faults = Array.isArray(answer['errors']) ? answer['errors'].map(fieldsOf) : []
  for (const fault of faults) if (typeof fault?.['code'] === 'string') codes.push(fault['code'])
  const stated = faults.map(fault => fault?.['message']).filter(message => typeof message === 'string')
  const usage = fieldsOf(answer['usage'])
  return {
    outputs,
    reason: (stated.length > 0 ? stated : words).join(' ').trim().slice(0, 300),
    codes: codes.join(' '),
    ...usage === undefined ? {} : { usage },
  }
}

/** A refusal's message and the machine names beside it. */
export interface GoogleFault {
  message: string
  codes: string
}

/**
 * Read a refusal. Google wraps the same error object in an array on some
 * addresses, and names the cause in `code`, `status` or `details[].reason`.
 * @param text - the response body.
 * @returns the message and the names; both empty when the body is not Google's JSON.
 */
export function readFault(text: string): GoogleFault {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return { message: '', codes: '' }
  }
  const error = fieldsOf(fieldsOf(Array.isArray(body) ? body[0] : body)?.['error'])
  const details = Array.isArray(error?.['details']) ? error['details'].map(fieldsOf) : []
  const names = [error?.['code'], error?.['status'], ...details.flatMap(detail => [detail?.['reason'], detail?.['@type']])]
  return {
    message: typeof error?.['message'] === 'string' ? error['message'].trim().slice(0, 300) : '',
    codes: names.filter(name => typeof name === 'string').join(' '),
  }
}

/**
 * Classify a refusal. The status alone misleads: Google answers 400, where
 * others answer 401, to a key it does not know, and 429 both for a request
 * that came too soon and for an account with nothing left to spend.
 * @param status - the HTTP status; 200 when the answer held no picture.
 * @param fault - the message and the names the body carried.
 * @returns the provider-neutral code.
 */
export function classifyGoogleFailure(status: number, fault: GoogleFault): GenerationErrorCode {
  if (/API_KEY_INVALID/.test(fault.codes)) return 'AUTH'
  if (status === 404) return 'NO_MODEL'
  if (status === 400 && /\bbilling\b/i.test(fault.message)) return 'QUOTA'
  if (status === 429) {
    const spent = /quota_exceeded/i.test(fault.codes)
      || (/\bquota\b|\bbilling\b|\bcredits?\b/i.test(fault.message) && !/RetryInfo/.test(fault.codes))
    return spent ? 'QUOTA' : 'RATE_LIMIT'
  }
  if (status < 400) return /safety|prohibited|blocklist|recitation/i.test(fault.codes) ? 'INVALID_REQUEST' : 'PROVIDER_ERROR'
  return classifyStatus(status)
}

/**
 * The catalogue row for one picture model.
 * @param id - the model id.
 * @param name - the name Google gives it.
 * @param description - what Google says it is for.
 * @returns the row, with a price where Google publishes one.
 */
export function pictureModel(id: string, name: string = id, description?: string): GenModelInfo {
  const published = GOOGLE_PICTURE_MODELS[id]
  return {
    id,
    name,
    artefact: 'image',
    inputModalities: ['text', 'image'],
    outputMediaTypes: ['image/jpeg', 'image/png'],
    maker: 'Google',
    ...description === undefined || description === '' ? {} : { description },
    ...published === undefined ? {} : {
      price: { unitPrice: published.usdPerImage, unit: 'image', currency: 'USD', perOutput: { amount: published.usdPerImage, output: 'image' } },
    },
  }
}

/**
 * Read one page of the model list, keeping the picture models.
 * @param body - the parsed page (wire boundary: untrusted).
 * @returns the rows, and the token of the next page when there is one.
 */
export function pictureModelsFrom(body: unknown): { models: GenModelInfo[]; next?: string } {
  const page = fieldsOf(body)
  const rows = Array.isArray(page?.['models']) ? page['models'].map(fieldsOf) : []
  const models = rows.flatMap((row) => {
    const id = typeof row?.['name'] === 'string' ? row['name'].replace(/^models\//, '') : ''
    if (!isPictureModel(id)) return []
    const text = (field: string): string | undefined => typeof row?.[field] === 'string' && row[field] !== '' ? row[field] : undefined
    return [pictureModel(id, text('displayName'), text('description'))]
  })
  const next = page?.['nextPageToken']
  return { models, ...typeof next === 'string' && next !== '' ? { next } : {} }
}

/**
 * Drop each preview whose finished model is listed too, which Google keeps
 * serving under both ids.
 * @param models - every picture model listed.
 * @returns the rows to offer.
 */
export function withoutSupersededPreviews(models: readonly GenModelInfo[]): GenModelInfo[] {
  const ids = new Set(models.map(model => model.id))
  return models.filter(model => !model.id.endsWith('-preview') || !ids.has(model.id.slice(0, -'-preview'.length)))
}

/**
 * The settings a person may choose for one model before generating.
 * @param id - the model id.
 * @returns the fields, empty for a model Google publishes no settings for.
 */
export function pictureInputs(id: string): GenInputField[] {
  const published = GOOGLE_PICTURE_MODELS[id]
  if (published === undefined) return []
  return [
    { kind: 'enum', name: 'aspect_ratio', label: 'Aspect', values: published.aspects },
    ...published.sizes.length === 0 ? [] : [{ kind: 'enum', name: 'image_size', label: 'Resolution', values: published.sizes, default: '1K' } as const],
    ...published.background === true ? [{ kind: 'enum', name: 'background', label: 'Background', values: GOOGLE_BACKGROUNDS, default: 'auto' } as const] : [],
  ]
}
