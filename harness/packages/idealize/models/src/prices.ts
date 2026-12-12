/**
 * Where token prices come from, besides the person typing them. OpenRouter
 * publishes every model's price inside its `/api/v1/models` payload, so a
 * connected OpenRouter route prices its own usage; the prices are cached on
 * disk beside the media catalogues (`<home>/service-catalogues/openrouter-prices.json`)
 * with the instant they were read, and refreshed when the cache is older
 * than the configured age. The model catalogue the app ships (pi-ai's
 * provider data, read through `@idealize/services`) carries a published price
 * per catalogue model, which prices a metered route the person has not typed
 * a price for. Nothing here estimates: a model no source prices stays
 * unpriced, and the sources rank typed price, then OpenRouter's directory,
 * then the shipped catalogue.
 *
 * This module also validates the `POST /idealize/models/prices` body — the
 * one place a price enters the settings document from the pane.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TokenPrice, TokenPriceTable } from './pricing.ts'

/** The OpenRouter route id, as `llm-pi-ai` declares it. */
export const OPENROUTER_PROVIDER = 'openrouter'

/** OpenRouter's public model directory; each row carries its `pricing`. */
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models'

/** Directory under the harness home shared with the media catalogues. */
const DIR = 'service-catalogues'
const FILE = 'openrouter-prices.json'

/**
 * Who supplied a price: the person, the public market directory the app
 * fetches, or the model catalogue it ships. The market's own name stays in
 * the payload beside the prices, so a surface can say which market without
 * naming a provider in its source (the mode/provider boundary, AC-03).
 */
export type PriceSource = 'user' | 'market' | 'catalogue'

/** A price with its origin, so the pane can say where a figure came from. */
export type PricedModel = TokenPrice & { source: PriceSource }

/** Prices with their origin, per provider then model. */
export type PricedTable = Record<string, Record<string, PricedModel>>

/**
 * What OpenRouter's directory says about one model beyond its price, for the
 * model browser: every field is optional, because a row states what it states.
 */
export interface OpenRouterModelDetail {
  name?: string
  description?: string
  /** When the model was listed, as an ISO date (`YYYY-MM-DD`). */
  released?: string
  /** The context window in tokens. */
  contextLength?: number
  /** What the model reads: `text`, `image`, `file`, `audio`, `video`. */
  inputModalities?: string[]
  /** Whether the model takes tool definitions. */
  tools?: boolean
  /** Whether the model reasons before it answers. */
  reasoning?: boolean
  /** Whether the model refuses a request that turns its reasoning off. */
  reasoningRequired?: boolean
  /** Whether the model answers chat requests; a batch-only version does not. */
  chat?: boolean
  /** What the model writes: `text`, `image`, `audio`. */
  outputModalities?: string[]
  /** The most tokens one answer may hold, when the directory states it. */
  maxOutput?: number
}

/** What the price cache file holds. */
export interface OpenRouterPriceCache {
  /** ISO instant the directory was read. */
  fetchedAt: string
  /** USD per million tokens, by OpenRouter model id. */
  prices: Record<string, TokenPrice>
  /** Each model's description and capabilities, by OpenRouter model id; absent in a cache written before the browser. */
  details?: Record<string, OpenRouterModelDetail>
}

/** A USD-per-token string as OpenRouter prints it, or a number, to a finite non-negative per-million figure. */
function perMillion(value: unknown): number | undefined {
  const perToken = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN
  if (!Number.isFinite(perToken) || perToken < 0) return undefined
  // The published strings are per token to nine decimals; scaling leaves float
  // residue (2.4999999) that would print as a wrong price.
  return Math.round(perToken * 1e6 * 1e6) / 1e6
}

/**
 * Read the prices out of an OpenRouter `/api/v1/models` payload.
 *
 * `pricing.prompt` and `pricing.completion` are required for a row to count;
 * a row missing either, or printing a non-numeric string, is skipped rather
 * than priced at zero. `input_cache_read` and `input_cache_write` are absent
 * for models whose upstream provider offers no cache discount; such a model
 * bills a cached token at its prompt price, so that is what the absent field
 * resolves to — no discount is assumed.
 * @param payload - the parsed JSON body.
 * @returns USD per million tokens by model id; empty when the payload has no usable rows.
 */
export function openRouterPrices(payload: unknown): Record<string, TokenPrice> {
  const prices: Record<string, TokenPrice> = {}
  const rows = (payload as { data?: unknown } | null)?.data
  if (!Array.isArray(rows)) return prices
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue
    const { id, pricing } = row as { id?: unknown; pricing?: unknown }
    if (typeof id !== 'string' || id === '' || typeof pricing !== 'object' || pricing === null) continue
    const fields = pricing as Record<string, unknown>
    const input = perMillion(fields.prompt)
    const output = perMillion(fields.completion)
    if (input === undefined || output === undefined) continue
    prices[id] = {
      input,
      output,
      cacheRead: perMillion(fields.input_cache_read) ?? input,
      cacheWrite: perMillion(fields.input_cache_write) ?? input,
    }
  }
  return prices
}

/** The endpoint a chat turn is sent to, as the directory names it. */
const CHAT_ENDPOINT = '/api/v1/chat/completions'

const MODALITIES: readonly string[] = ['text', 'image', 'file', 'audio', 'video']

/**
 * One model's detail, validated field by field: from an OpenRouter row (with
 * `created` in seconds, `architecture.input_modalities` and
 * `supported_parameters`) or from a cache file (already in this shape).
 */
function detailFrom(raw: unknown): OpenRouterModelDetail | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const row = raw as Record<string, unknown>
  const detail: OpenRouterModelDetail = {}
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  const name = text(row.name)
  if (name !== undefined) detail.name = name
  const description = text(row.description)
  if (description !== undefined) detail.description = description
  const released = typeof row.created === 'number' && Number.isFinite(row.created) && row.created > 0
    ? new Date(row.created * 1000).toISOString().slice(0, 10)
    : typeof row.released === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.released) ? row.released : undefined
  if (released !== undefined) detail.released = released
  const context = row.context_length ?? row.contextLength
  if (typeof context === 'number' && Number.isInteger(context) && context > 0) detail.contextLength = context
  const modalities = (row.architecture as { input_modalities?: unknown } | undefined)?.input_modalities ?? row.inputModalities
  if (Array.isArray(modalities)) {
    const kept = modalities.filter((one): one is string => typeof one === 'string' && MODALITIES.includes(one))
    if (kept.length > 0) detail.inputModalities = [...new Set(kept)]
  }
  const outputs = (row.architecture as { output_modalities?: unknown } | undefined)?.output_modalities ?? row.outputModalities
  if (Array.isArray(outputs)) {
    const kept = outputs.filter((one): one is string => typeof one === 'string' && one !== '')
    if (kept.length > 0) detail.outputModalities = [...new Set(kept)]
  }
  const maxOutput = (row.top_provider as { max_completion_tokens?: unknown } | undefined)?.max_completion_tokens ?? row.maxOutput
  if (typeof maxOutput === 'number' && Number.isInteger(maxOutput) && maxOutput > 0) detail.maxOutput = maxOutput
  if (Array.isArray(row.supported_parameters)) {
    const parameters = row.supported_parameters.filter((one): one is string => typeof one === 'string')
    detail.tools = parameters.includes('tools')
    detail.reasoning = parameters.includes('reasoning') || parameters.includes('include_reasoning')
  } else {
    if (typeof row.tools === 'boolean') detail.tools = row.tools
    if (typeof row.reasoning === 'boolean') detail.reasoning = row.reasoning
  }
  const required = (row.reasoning as { mandatory?: unknown } | null | undefined)?.mandatory ?? row.reasoningRequired
  if (typeof required === 'boolean') detail.reasoningRequired = required
  if (Array.isArray(row.endpoints)) detail.chat = row.endpoints.includes(CHAT_ENDPOINT)
  else if (typeof row.chat === 'boolean') detail.chat = row.chat
  return detail
}

/**
 * Read each model's description and capabilities out of an OpenRouter
 * `/api/v1/models` payload, for the model browser.
 * @param payload - the parsed JSON body.
 * @returns details by model id; empty when the payload has no usable rows.
 */
export function openRouterDetails(payload: unknown): Record<string, OpenRouterModelDetail> {
  const details: Record<string, OpenRouterModelDetail> = {}
  const rows = (payload as { data?: unknown } | null)?.data
  if (!Array.isArray(rows)) return details
  for (const row of rows) {
    const id = (row as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || id === '') continue
    const detail = detailFrom(row)
    if (detail !== undefined) details[id] = detail
  }
  return details
}

/** One cached price, validated: the file is a boundary, whoever wrote it. */
function priceFrom(raw: unknown): TokenPrice | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const row = raw as Record<string, unknown>
  const read = (key: keyof TokenPrice): number | undefined => {
    const value = row[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  }
  const input = read('input')
  const output = read('output')
  const cacheRead = read('cacheRead')
  const cacheWrite = read('cacheWrite')
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined
  return { input, output, cacheRead, cacheWrite }
}

/**
 * Read the last OpenRouter price list this home fetched.
 * @param home - the harness home directory.
 * @returns the cache, or undefined when there is no readable one.
 */
export function readOpenRouterPriceCache(home: string): OpenRouterPriceCache | undefined {
  let raw: string
  try {
    raw = readFileSync(join(home, DIR, FILE), 'utf8')
  } catch {
    // No cache: a first run, or a home that never had a connected OpenRouter route.
    return undefined
  }
  try {
    const parsed = JSON.parse(raw) as { fetchedAt?: unknown; prices?: unknown; details?: unknown }
    if (typeof parsed.fetchedAt !== 'string' || typeof parsed.prices !== 'object' || parsed.prices === null) return undefined
    const prices: Record<string, TokenPrice> = {}
    for (const [id, row] of Object.entries(parsed.prices as Record<string, unknown>)) {
      const price = priceFrom(row)
      if (price !== undefined) prices[id] = price
    }
    if (typeof parsed.details !== 'object' || parsed.details === null) return { fetchedAt: parsed.fetchedAt, prices }
    const details: Record<string, OpenRouterModelDetail> = {}
    for (const [id, row] of Object.entries(parsed.details as Record<string, unknown>)) {
      const detail = detailFrom(row)
      if (detail !== undefined) details[id] = detail
    }
    return { fetchedAt: parsed.fetchedAt, prices, details }
  } catch {
    // A truncated or hand-edited file reads as no cache; the next fetch replaces it.
    return undefined
  }
}

/**
 * Record the prices OpenRouter just published.
 * @param home - the harness home directory.
 * @param prices - the converted per-million prices.
 * @param fetchedAt - the instant they were read (ms).
 * @param details - each model's description and capabilities, when read.
 * @returns the cache as written.
 */
export function writeOpenRouterPriceCache(
  home: string, prices: Record<string, TokenPrice>, fetchedAt: number, details?: Record<string, OpenRouterModelDetail>,
): OpenRouterPriceCache {
  const dir = join(home, DIR)
  mkdirSync(dir, { recursive: true })
  const body: OpenRouterPriceCache = {
    fetchedAt: new Date(fetchedAt).toISOString(), prices, ...details === undefined ? {} : { details },
  }
  writeFileSync(join(dir, FILE), `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  return body
}

/**
 * The OpenRouter price list, refreshed from the directory when the cache is
 * missing or older than `maxAgeMs`, else read from disk. A failed fetch keeps
 * the cache it has; a failed fetch with no cache yields nothing, which prices
 * nothing.
 * @param options.home - the harness home directory.
 * @param options.fetchImpl - the fetch to use (tests inject one).
 * @param options.maxAgeMs - how old a cache may be before it is refreshed; 0 disables fetching.
 * @param options.now - the current instant (ms).
 * @param options.signal - cancels a directory read on plugin disposal.
 * @param options.force - read the directory however fresh the cache is; an app start asks this way.
 * @returns the prices with their read time, or undefined.
 */
export async function refreshOpenRouterPrices(options: {
  home: string
  fetchImpl: typeof fetch
  maxAgeMs: number
  now: number
  force?: boolean
  signal?: AbortSignal
}): Promise<OpenRouterPriceCache | undefined> {
  const cached = readOpenRouterPriceCache(options.home)
  if (options.maxAgeMs <= 0) return cached
  // A cache written before the browser read details is refreshed once, so
  // the browser does not wait a day to describe OpenRouter's models.
  const fresh = cached !== undefined && cached.details !== undefined && options.now - Date.parse(cached.fetchedAt) < options.maxAgeMs
  if (fresh && options.force !== true) return cached
  try {
    const signal = AbortSignal.timeout(15_000)
    const response = await options.fetchImpl(OPENROUTER_MODELS_URL, {
      signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal,
    })
    if (!response.ok) return cached
    const payload: unknown = await response.json()
    const prices = openRouterPrices(payload)
    if (Object.keys(prices).length === 0) return cached
    return writeOpenRouterPriceCache(options.home, prices, options.now, openRouterDetails(payload))
  } catch {
    // Offline or refused: the last list read stands until the next request.
    return cached
  }
}

/**
 * The price table cost is computed from, lowest source first: the shipped
 * catalogue's prices per route, OpenRouter's published prices under its
 * route, then the person's own entries over both, each marked with its source.
 * @param user - the configured `tokenPrices`.
 * @param openRouter - the cached OpenRouter prices, when the route is connected and the currency is USD.
 * @param shipped - the catalogue prices per route, when the currency is USD; a route absent here has none.
 * @returns the merged, source-marked table.
 */
export function effectivePrices(
  user: TokenPriceTable,
  openRouter: Record<string, TokenPrice> | undefined,
  shipped: TokenPriceTable = {},
): PricedTable {
  const table: PricedTable = {}
  const lay = (provider: string, byModel: Record<string, TokenPrice>, source: PriceSource): void => {
    const target = table[provider] ??= {}
    for (const [model, price] of Object.entries(byModel)) target[model] = { ...price, source }
  }
  for (const [provider, byModel] of Object.entries(shipped)) lay(provider, byModel, 'catalogue')
  if (openRouter !== undefined) lay(OPENROUTER_PROVIDER, openRouter, 'market')
  for (const [provider, byModel] of Object.entries(user)) lay(provider, byModel, 'user')
  return table
}

/** A valid `POST /idealize/models/prices` body: a price to store, or `null` to clear one. */
export interface PriceWrite {
  provider: string
  model: string
  price: TokenPrice | null
}

/**
 * Validate a `POST /idealize/models/prices` body. Every price kind must be
 * present and a finite non-negative number: a missing kind is never read as
 * free.
 * @param body - the parsed JSON body.
 * @returns the write to apply, or the reason it is refused.
 */
export function parsePriceBody(body: unknown): { ok: true; write: PriceWrite } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null) return { ok: false, error: 'body must be an object' }
  const { provider, model, price } = body as { provider?: unknown; model?: unknown; price?: unknown }
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    return { ok: false, error: 'provider and model are required' }
  }
  if (price === null) return { ok: true, write: { provider, model, price: null } }
  const parsed = priceFrom(price)
  if (parsed === undefined) {
    return { ok: false, error: 'price must carry input, output, cacheRead and cacheWrite as non-negative numbers per million tokens' }
  }
  return { ok: true, write: { provider, model, price: parsed } }
}

/** Output assumed for a model whose directory row states no ceiling. */
const DEFAULT_MAX_OUTPUT = 32_768

/** A chat model the directory lists, in the fields the chat adapter's live list takes. */
export interface OpenRouterLiveModel {
  id: string
  name: string
  vision: boolean
  reasoning: boolean
  /** Whether a reasoning model will answer with reasoning off; false until the directory says so. */
  reasoningOff: boolean
  contextWindow: number
  maxTokens: number
  cost: TokenPrice
}

/**
 * The directory's chat models, for the chat route's live list: a model that
 * answers chat requests, takes tools, writes text only, and states its context window. The
 * shipped catalogue keeps the same tool rule, so the two lists agree on what
 * a chat model is; picture and sound models stay with the media services.
 * @param cache - the directory as last read.
 * @returns the models, in the directory's order.
 */
export function openRouterLiveModels(cache: OpenRouterPriceCache | undefined): OpenRouterLiveModel[] {
  const models: OpenRouterLiveModel[] = []
  for (const [id, detail] of Object.entries(cache?.details ?? {})) {
    const cost = cache?.prices[id]
    if (id.endsWith(':batch') || detail.tools !== true || detail.chat === false || detail.contextLength === undefined) continue
    const outputs = detail.outputModalities
    if (outputs === undefined || outputs.length !== 1 || outputs[0] !== 'text') continue
    models.push({
      id,
      name: detail.name ?? id,
      vision: detail.inputModalities?.includes('image') === true,
      reasoning: detail.reasoning === true,
      reasoningOff: detail.reasoningRequired === false,
      contextWindow: detail.contextLength,
      maxTokens: Math.min(detail.maxOutput ?? DEFAULT_MAX_OUTPUT, detail.contextLength),
      cost: cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })
  }
  return models
}

/**
 * Every model id the directory serves over chat. A shipped model missing from
 * it leaves the picker, which is how the batch-only versions go: they are
 * listed, and they refuse every chat turn.
 * @param cache - the directory as last read.
 * @returns the ids, each once.
 */
export function openRouterListedIds(cache: OpenRouterPriceCache): string[] {
  const ids = new Set([...Object.keys(cache.prices), ...Object.keys(cache.details ?? {})])
  return [...ids].filter(id => !id.endsWith(':batch') && cache.details?.[id]?.chat !== false)
}
