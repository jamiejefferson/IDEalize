/** Connected chat providers' model directories. Only model metadata crosses into the catalogue. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { nativeDirectory, setLiveCatalog } from '@idealize/services'
import type { LiveCatalogModel } from '@idealize/services'

type Fields = Record<string, unknown>
const fields = (value: unknown): Fields => typeof value === 'object' && value !== null && !Array.isArray(value)
  ? value as Fields : {}
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
function capacity(...values: unknown[]): number | undefined {
  for (const n of values) if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) return n
  return undefined
}

/** One connected provider's own authentication. */
export interface DirectoryAuth {
  access: string
  accountId?: string
}

/** Configured route limits apply when an endpoint only returns identifiers. */
export interface DirectoryProfile {
  apiKeyEnv?: unknown
  baseURL?: string
  api?: string
  catalog?: string
  models?: readonly unknown[]
  defaultContextWindow?: number
  defaultMaxTokens?: number
}

/** Codex gates models by client version. Follow upgrades without borrowing the CLI's sign-in or model list. */
async function clientVersion(): Promise<string> {
  const baseline = '0.177.3'
  try {
    const home = process.env.CODEX_HOME ?? join(homedir(), '.codex')
    const version = fields(JSON.parse(await readFile(join(home, 'models_cache.json'), 'utf8'))).client_version
    if (typeof version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/u.test(version)
      && version.localeCompare(baseline, 'en', { numeric: true }) > 0) return version
  } catch {
    // IDEalize also runs without a separate Codex installation.
  }
  return baseline
}

const NON_CHAT = new Set([
  'audio', 'batch', 'embed', 'embedding', 'embeddings', 'image', 'imagine', 'moderation', 'rerank', 'reranker',
  'realtime', 'speech', 'transcribe', 'tts', 'video', 'whisper', 'sora', 'guard', 'ocr',
])
const SAFE_ID = /^[a-z0-9][a-z0-9_.:/@+-]{0,255}$/iu

function validId(id: string): boolean {
  return SAFE_ID.test(id) && !id.includes('..') && id !== 'constructor' && !id.toLowerCase().split(/[-/:_.]/u).some(token => NON_CHAT.has(token))
    && !/(?:dall-e|search-preview|instruct-base)/iu.test(id)
}

function chatRow(provider: string, data: unknown, profile: DirectoryProfile): LiveCatalogModel | undefined {
  const row = fields(data)
  const codex = provider === 'openai-codex'
  const google = provider === 'google'
  const raw = codex ? row.slug : google ? row.name : row.id
  if (typeof raw !== 'string') return undefined
  const id = google ? raw.replace(/^models\//u, '') : raw
  if (!validId(id)) return undefined
  if (codex && (row.visibility !== 'list' || row.supported_in_api !== true)) return undefined
  if (google && !strings(row.supportedGenerationMethods).includes('generateContent')) return undefined
  if (provider === 'openai' && !/^(?:gpt-|chatgpt-|o\d|ft:gpt-)/u.test(id)) return undefined
  const capabilities = fields(row.capabilities)
  const inputs = strings(row.input_modalities)
  const outputs = strings(row.output_modalities)
  if (row.active === false || row.deprecated === true || row.supports_tools === false
    || capabilities.completion_chat === false || capabilities.function_calling === false
    || (outputs.length && !outputs.includes('text')) || (inputs.length && !inputs.includes('text'))) return undefined
  const efforts = Array.isArray(row.supported_reasoning_levels)
    ? row.supported_reasoning_levels.map(item => fields(item).effort).filter((item): item is string => typeof item === 'string') : []
  const name = [row.display_name, row.displayName, row.name].find(v => typeof v === 'string' && v.trim() && v.length <= 256)
  const contextWindow = capacity(row.context_window, row.context_length, row.inputTokenLimit, row.max_input_tokens,
    row.max_context_length, profile.defaultContextWindow)
  if (contextWindow === undefined) return undefined
  const maxTokens = capacity(row.max_output_tokens, row.outputTokenLimit, row.max_tokens, profile.defaultMaxTokens)
  if (maxTokens === undefined) return undefined
  return {
    id, name: typeof name === 'string' ? name : id, contextWindow, maxTokens: Math.min(contextWindow, maxTokens),
    vision: inputs.includes('image') || capabilities.vision === true || fields(capabilities.image_input).supported === true,
    reasoning: efforts.length > 0 || row.reasoning === true || row.thinking === true
      || fields(capabilities.thinking).supported === true || (provider === 'anthropic' && capabilities.thinking === undefined),
    ...efforts.length > 0 ? { efforts } : {},
    // The price reader treats four zeros as unknown and leaves the row unpriced.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

/** Refuse a truncated directory as a whole so earlier pages cannot replace a complete list. */
async function boundedPage(response: Response): Promise<Fields> {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('Directory unavailable')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 8 * 1024 * 1024) throw new Error('Directory too large')
    chunks.push(chunk)
  }
  return fields(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

/**
 * Read all pages from the registered provider. Page tokens never supply a target URL.
 * @param provider - the route that owns the credential.
 * @param profile - route limits for providers which omit model capacities.
 * @param auth - the provider's own sign-in or key.
 * @param signal - shared deadline across all pages.
 * @returns distinct usable chat models. Empty results leave the previous list in place.
 */
export async function readDirectory(
  provider: string, profile: DirectoryProfile, auth: DirectoryAuth, signal: AbortSignal,
): Promise<LiveCatalogModel[]> {
  const source = nativeDirectory(provider)
  if (!source || !auth.access || profile.baseURL || profile.catalog || profile.api || profile.models?.length) return []
  const url = new URL(source.url)
  const headers: Record<string, string> = { accept: 'application/json' }
  const anthropic = source.api === 'anthropic-messages'
  const google = source.api === 'google-generative-ai'
  if (anthropic) {
    headers['x-api-key'] = auth.access
    headers['anthropic-version'] = '2023-06-01'
    url.searchParams.set('limit', '100')
  } else if (google) {
    headers['x-goog-api-key'] = auth.access
    url.searchParams.set('pageSize', '1000')
  } else {
    headers.authorization = 'Bearer ' + auth.access
    if (provider === 'openai-codex') {
      if (!auth.accountId) return []
      headers['ChatGPT-Account-Id'] = auth.accountId
      url.searchParams.set('client_version', await clientVersion())
    }
  }
  const result = new Map<string, LiveCatalogModel>()
  const seen = new Set<string>()
  for (let page = 0; page < 32; page++) {
    const body = await boundedPage(await fetch(url.href, { headers, signal, redirect: 'error' }))
    const rows = google || provider === 'openai-codex' ? body.models : body.data
    if (!Array.isArray(rows)) return []
    for (const raw of rows) {
      const row = chatRow(provider, raw, profile)
      if (row) result.set(row.id, row)
    }
    const cursor = google ? body.nextPageToken : body.has_more === true ? body.last_id : undefined
    if (!cursor && body.has_more !== true) return [...result.values()]
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) return []
    seen.add(cursor)
    url.searchParams.set(google ? 'pageToken' : 'after_id', cursor)
  }
  return []
}

/** A saved list contains normalised metadata only. Read each field again on the way in. */
function cachedRows(file: string): LiveCatalogModel[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(raw)) return []
    const rows: LiveCatalogModel[] = []
    for (const item of raw) {
      const { id, name, vision, reasoning, efforts, contextWindow, maxTokens } = fields(item)
      if (typeof id !== 'string' || !validId(id) || typeof name !== 'string' || name.length > 256
        || typeof vision !== 'boolean' || typeof reasoning !== 'boolean'
        || typeof contextWindow !== 'number' || !capacity(contextWindow)
        || typeof maxTokens !== 'number' || !capacity(maxTokens)) return []
      rows.push({ id, name, vision, reasoning, contextWindow, maxTokens, ...efforts ? { efforts: strings(efforts) } : {},
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })
    }
    return rows
  } catch {
    // The first run, or an unreadable cache.
    return []
  }
}

/** Share reads across both pickers. A sign-in change invalidates the old list immediately. */
export class ChatDirectories {
  private readonly controller = new AbortController()
  private readonly current = new Map<string, { scope: string; until: number; pending?: Promise<void>; visible?: Set<string> }>()

  constructor(private readonly home: string) {}

  /**
   * Withdraw entries when their account profile leaves the settings.
   * @param providers - current profiles eligible for discovery.
   */
  retain(providers: ReadonlySet<string>): void {
    for (const provider of this.current.keys()) {
      if (providers.has(provider)) continue
      this.current.delete(provider)
      setLiveCatalog(provider, [])
    }
  }

  /**
   * Filter the picker while preserving a saved chat's exact model id.
   * @param provider - current route.
   * @param id - model offered by its adapter.
   * @returns whether the account lists this model, or true without a visibility filter.
   */
  visible(provider: string, id: string): boolean {
    return this.current.get(provider)?.visible?.has(id) ?? true
  }

  /** Cancel all reads and withdraw rows when this plugin unloads. */
  async close(): Promise<void> {
    this.controller.abort()
    const pending = [...this.current.values()].flatMap(entry => entry.pending ? [entry.pending] : [])
    this.retain(new Set())
    await Promise.allSettled(pending)
  }

  /**
   * Share concurrent reads and retain the last usable list on failure.
   * @param provider - installed route.
   * @param profile - configured capacity defaults.
   * @param auth - current account, or undefined to withdraw its entries.
   * @param age - cache lifetime in milliseconds.
   */
  async refresh(provider: string, profile: DirectoryProfile, auth: DirectoryAuth | undefined, age: number): Promise<void> {
    if (this.controller.signal.aborted) return
    const previous = this.current.get(provider)
    const scope = auth && createHash('sha256').update(auth.accountId ?? auth.access).digest('hex')
    if (previous && previous.scope !== scope) {
      this.current.delete(provider)
      setLiveCatalog(provider, [])
    }
    if (!auth || !scope || !nativeDirectory(provider)) return
    const entry = this.current.get(provider) ?? { scope, until: 0 }
    if (entry.pending || entry.until > Date.now()) return entry.pending
    const dir = join(this.home, 'service-catalogues')
    const file = join(dir, 'chat-' + provider + '-' + scope + '.json')
    const publish = (rows: LiveCatalogModel[]): void => {
      if (!rows.length) return
      if (provider === 'openai-codex') entry.visible = new Set(rows.map(row => row.id))
      setLiveCatalog(provider, rows)
    }
    if (!this.current.has(provider)) {
      this.current.set(provider, entry)
      publish(cachedRows(file))
    }
    if (age <= 0) return
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(8_000)])
    entry.pending = readDirectory(provider, profile, auth, signal).then((rows) => {
      if (signal.aborted || this.current.get(provider) !== entry || !rows.length) return
      publish(rows)
      entry.until = Date.now() + age
      try {
        mkdirSync(dir, { recursive: true })
        const temp = file + '.' + randomUUID()
        writeFileSync(temp, JSON.stringify(rows), { mode: 0o600, flag: 'wx' })
        renameSync(temp, file)
      } catch {
        // A read-only home can use the live rows for this session.
      }
    }).catch(() => {
      // Refused, offline or malformed. Keep the most recent usable catalogue.
    }).finally(() => {
      delete entry.pending
      entry.until = Math.max(entry.until, Date.now() + Math.min(age, 60_000))
    })
    return entry.pending
  }
}
