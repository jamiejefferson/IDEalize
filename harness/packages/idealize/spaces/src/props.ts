/**
 * Free 3D models from an outside library (JJ, 14 Dec 2026: Poly Haven first, Poly Pizza when a key is added).
 * A model is found by words, downloaded once into IDEalize's own folder, packed into one self-contained GLB,
 * and kept with a receipt naming where it came from, who made it, its licence and any credit it needs.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'

/** The most a packed model may weigh, the same cap as a GLB the person opens. */
export const MAX_MODEL = 64 * 1024 * 1024
/** Poly Haven's API terms ask for a User-Agent; this one names nothing about the person or their work. */
const AGENT = '3d-library/1.0'
const HOSTS = new Set(['api.polyhaven.com', 'dl.polyhaven.org', 'cdn.polyhaven.com'])
const assetId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'Use a model id from search_props.')

/** Where a kept model came from, saved with it in the Blender file. */
export interface Receipt {
  library: 'polyhaven'
  id: string
  name: string
  /** The library as the person reads it. */
  source: string
  /** The model's page in the library. */
  url: string
  makers: string[]
  licence: string
  /** The line a credit needs, or null when the licence asks for none. */
  credit: string | null
}
/** What a sketch carries into Blender: the shape, the model that made it and what it cost. */
export interface SketchReceipt {
  library: 'sketch'
  /** The artefact id. */
  id: string
  /** "Shape 2". */
  name: string
  /** "Tripo H3.1 sketch". */
  source: string
  /** Where the shape is saved, relative to the project. */
  file: string
  /** "$0.10", when the price was known. */
  price: string | null
}
export const sketchReceiptSchema = z.object({
  library: z.literal('sketch'),
  id: z.string().max(80),
  name: z.string().max(120),
  source: z.string().max(120),
  file: z.string().max(400),
  price: z.string().max(40).nullable(),
}).strict()
export const receiptSchema = z.object({
  library: z.literal('polyhaven'),
  id: assetId,
  name: z.string().max(120),
  source: z.string().max(60),
  url: z.url().max(300),
  makers: z.array(z.string().max(120)).max(20),
  licence: z.string().max(40),
  credit: z.string().max(400).nullable(),
}).strict()

/** One search result. */
export interface PropResult {
  id: string
  name: string
  source: string
  /** Width, depth and height in metres, as the library lists them. */
  size: [number, number, number]
  licence: string
  credit: string | null
  makers: string[]
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>
/** What the library code reaches outside itself through; tests pass their own. */
export interface PropsOptions {
  fetch?: Fetcher
  /** The folder kept models are saved in. */
  home?: string
  signal?: AbortSignal
}

/**
 * The credit line a licence asks for.
 * @param licence - the licence's short name.
 * @param name - the model's name.
 * @param makers - who made it.
 * @param source - the library.
 * @returns the line, or null when none is needed.
 */
export function creditLine(licence: string, name: string, makers: readonly string[], source: string): string | null {
  if (/^cc0$|public domain/i.test(licence)) return null
  return `"${name}" by ${makers.join(', ') || 'unknown'}, ${licence}, via ${source}`
}

/**
 * Download a file from the library, refusing any other host and anything over the limit.
 * @param url - the file's address.
 * @param options - how to reach the library.
 * @param limit - the most bytes it may weigh.
 * @returns its bytes.
 */
export async function get(url: string, options: PropsOptions, limit = MAX_MODEL): Promise<Uint8Array> {
  const address = new URL(url)
  if (address.protocol !== 'https:' || !HOSTS.has(address.hostname)) throw Error('That file is not from a library IDEalize uses.')
  const response = await (options.fetch ?? fetch)(url, {
    headers: { 'user-agent': AGENT },
    redirect: 'error',
    signal: options.signal ?? AbortSignal.timeout(60000),
  })
  if (!response.ok) throw Error(`The library answered ${String(response.status)}.`)
  const tooBig = limit === MAX_MODEL ? 'That model is over 64 MB.' : 'That file is larger than the library listed.'
  const told = Number(response.headers.get('content-length') ?? 0)
  if (told > limit) throw Error(tooBig)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > limit) throw Error(tooBig)
  return bytes
}
/** Read a JSON answer from the library. */
export const json = async (url: string, options: PropsOptions): Promise<unknown> =>
  JSON.parse(new TextDecoder().decode(await get(url, options))) as unknown

// ── Poly Haven ───────────────────────────────────────────────────────────
const listingSchema = z.record(z.string(), z.object({
  name: z.string(),
  categories: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  category: z.string().optional(),
  authors: z.record(z.string(), z.string()).optional(),
  dimensions: z.tuple([z.number(), z.number(), z.number()]).optional(),
  download_count: z.number().optional(),
}).loose())
type Listing = z.infer<typeof listingSchema>
let listing: { at: number; value: Promise<Listing> } | undefined
function models(options: PropsOptions): Promise<Listing> {
  if (listing === undefined || Date.now() - listing.at > 3600000) {
    const value = json('https://api.polyhaven.com/assets?t=models', options).then(data => listingSchema.parse(data))
    value.catch(() => { listing = undefined })
    listing = { at: Date.now(), value }
  }
  return listing.value
}
/** Forget the cached list, for tests. */
export function forgetListing(): void { listing = undefined }

/** A word without its plural ending, so "tables", "benches" and "shelves" find "table", "bench" and "shelf". */
export const stem = (word: string): string => {
  const lower = word.toLowerCase()
  if (lower.length <= 3) return lower
  if (/(ch|sh|x|ss)es$/.test(lower)) return lower.slice(0, -2)
  if (/ies$/.test(lower)) return lower.slice(0, -3) + 'y'
  if (/lves$/.test(lower)) return lower.slice(0, -3) + 'f'
  return lower.replace(/(?<!s)s$/, '')
}
const SOURCE = 'Poly Haven'
function result(id: string, item: Listing[string]): PropResult {
  const makers = Object.keys(item.authors ?? {})
  const [x = 0, y = 0, z = 0] = item.dimensions ?? []
  return { id, name: item.name, source: SOURCE, size: [x / 1000, y / 1000, z / 1000], licence: 'CC0', credit: null, makers }
}

/**
 * Models that match the search. A model holding every word comes first; otherwise the models holding the most
 * words, weighting the last, because in English it names the thing: "reading chair" finds chairs.
 * @param query - words such as "coffee table".
 * @param options - how to reach the library.
 * @returns up to `limit` results.
 */
export async function searchProps(query: string, options: PropsOptions = {}, limit = 12): Promise<PropResult[]> {
  const words = query.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(stem)
  if (words.length === 0) throw Error('Say what to look for, such as "coffee table".')
  const last = words.at(-1)
  const found = Object.entries(await models(options)).flatMap(([id, item]) => {
    const name = item.name.split(/\W+/).map(stem)
    const rest = [...item.tags ?? [], ...item.categories ?? [], item.category ?? '']
      .flatMap(tag => tag.split(/\W+/)).map(stem)
    const held = words.filter(word => name.includes(word) || rest.includes(word))
    if (held.length === 0) return []
    const named = words.filter(word => name.includes(word)).length
    const score = held.length + (last !== undefined && held.includes(last) ? 0.5 : 0) + named * 0.1
    return [{ id, item, score }]
  })
  found.sort((a, b) => b.score - a.score || (b.item.download_count ?? 0) - (a.item.download_count ?? 0))
  const best = found[0]?.score ?? 0
  // Keep only the closest matches, so a search for one thing does not fill with things that share a word.
  return found.filter(one => one.score > best - 1).slice(0, limit).map(({ id, item }) => result(id, item))
}

const filesSchema = z.object({
  gltf: z.record(z.string(), z.object({
    gltf: z.object({
      url: z.string(),
      size: z.number(),
      include: z.record(z.string(), z.object({ url: z.string(), size: z.number(), md5: z.string().optional() })).optional(),
    }).loose(),
  }).loose()),
}).loose()

// ── Packing ──────────────────────────────────────────────────────────────
interface GltfJson {
  buffers?: { uri?: string; byteLength: number }[]
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number }[]
  images?: { uri?: string; bufferView?: number; mimeType?: string }[]
  meshes?: unknown[]
}
const MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }
const pad = (length: number): number => (4 - (length % 4)) % 4

/**
 * One self-contained GLB from a glTF and the files it points to.
 * @param gltf - the .gltf text.
 * @param files - each file it names, by the name it uses.
 * @returns the GLB.
 */
export function packGlb(gltf: Uint8Array, files: ReadonlyMap<string, Uint8Array>): Uint8Array {
  let data: GltfJson
  try {
    data = JSON.parse(new TextDecoder().decode(gltf)) as GltfJson
  } catch {
    throw Error('That file is not a model.')
  }
  if (!Array.isArray(data.meshes) || data.meshes.length === 0) throw Error('That file is not a model.')
  const file = (uri: string): Uint8Array => {
    const bytes = files.get(decodeURIComponent(uri))
    if (bytes === undefined) throw Error('The model points to a file the library did not list.')
    return bytes
  }
  const pieces: Uint8Array[] = []
  let length = 0
  const append = (bytes: Uint8Array): number => {
    const at = length
    pieces.push(bytes, new Uint8Array(pad(bytes.length)))
    length += bytes.length + pad(bytes.length)
    if (length > MAX_MODEL) throw Error('That model is over 64 MB.')
    return at
  }
  const starts = (data.buffers ?? []).map(buffer => append(buffer.uri === undefined ? new Uint8Array(buffer.byteLength) : file(buffer.uri)))
  const views = (data.bufferViews ?? []).map(view => ({
    ...view, buffer: 0, byteOffset: (view.byteOffset ?? 0) + (starts[view.buffer] ?? 0),
  }))
  const images = (data.images ?? []).map((image) => {
    if (image.uri === undefined) return image
    const bytes = file(image.uri)
    const kind = MIME[image.uri.split('.').at(-1)?.toLowerCase() ?? '']
    if (kind === undefined) throw Error('The model uses a picture type IDEalize cannot pack.')
    views.push({ buffer: 0, byteOffset: append(bytes), byteLength: bytes.length })
    return { ...image, uri: undefined, bufferView: views.length - 1, mimeType: kind }
  })
  const packed = { ...data, buffers: [{ byteLength: length }], bufferViews: views, images: data.images === undefined ? undefined : images }
  const text = new TextEncoder().encode(JSON.stringify(packed))
  const jsonLength = text.length + pad(text.length)
  const total = 12 + 8 + jsonLength + 8 + length
  if (total > MAX_MODEL) throw Error('That model is over 64 MB.')
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonLength, true)
  view.setUint32(16, 0x4e4f534a, true)
  out.set(text, 20)
  out.fill(0x20, 20 + text.length, 20 + jsonLength)
  view.setUint32(20 + jsonLength, length, true)
  view.setUint32(24 + jsonLength, 0x004e4942, true)
  let at = 28 + jsonLength
  for (const piece of pieces) {
    out.set(piece, at)
    at += piece.length
  }
  return out
}

/** A kept model: its packed GLB on disk, the size the library lists, and its receipt. */
export interface Prop {
  file: string
  size: [number, number, number]
  receipt: Receipt
}

/**
 * Fetch a model once, pack it and keep it in IDEalize's folder, so it outlasts the library's copy.
 * Sizes are checked against the library's list before anything is downloaded.
 * @param id - the model's id from a search.
 * @param options - how to reach the library, and where to keep models.
 * @returns the kept model.
 */
export async function fetchProp(id: string, options: PropsOptions = {}): Promise<Prop> {
  const name = assetId.parse(id)
  const dir = join(options.home ?? dshHomePath('props'), name)
  const kept = join(dir, 'Model.glb')
  if (existsSync(kept) && existsSync(join(dir, 'prop.json')))
    return { file: kept, ...JSON.parse(await readFile(join(dir, 'prop.json'), 'utf8')) as Omit<Prop, 'file'> }
  const item = (await models(options))[name]
  if (item === undefined) throw Error('There is no model called ' + name + '. Search with search_props first.')
  const files = filesSchema.parse(await json('https://api.polyhaven.com/files/' + name, options))
  const choice = files.gltf['1k'] ?? Object.values(files.gltf)[0]
  if (choice === undefined) throw Error('The library has no glTF file for that model.')
  const include = Object.entries(choice.gltf.include ?? {})
  if (choice.gltf.size + include.reduce((sum, [, one]) => sum + one.size, 0) > MAX_MODEL) throw Error('That model is over 64 MB.')
  const gltf = await get(choice.gltf.url, options)
  const parts = new Map<string, Uint8Array>()
  for (const [path, one] of include) {
    const bytes = await get(one.url, options, one.size)
    if (one.md5 !== undefined && createHash('md5').update(bytes).digest('hex') !== one.md5) throw Error('A model file arrived damaged. Try again.')
    parts.set(path, bytes)
  }
  const glb = packGlb(gltf, parts)
  const found = result(name, item)
  const receipt: Receipt = {
    library: 'polyhaven', id: name, name: found.name, source: SOURCE, url: 'https://polyhaven.com/a/' + name,
    makers: found.makers, licence: found.licence, credit: creditLine(found.licence, found.name, found.makers, SOURCE),
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = `${kept}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, glb, { mode: 0o600 })
    await writeFile(join(dir, 'prop.json'), JSON.stringify({ size: found.size, receipt }), { mode: 0o600 })
    await rename(temp, kept)
  } finally {
    await rm(temp, { force: true })
  }
  return { file: kept, size: found.size, receipt }
}

/**
 * A model's small picture from the library.
 * @param id - the model's id.
 * @param options - how to reach the library.
 * @returns PNG bytes.
 */
export async function propThumb(id: string, options: PropsOptions = {}): Promise<Uint8Array> {
  const name = assetId.parse(id)
  const dir = join(options.home ?? dshHomePath('props'), name)
  const kept = join(dir, 'Thumb.png')
  if (existsSync(kept)) return readFile(kept)
  const bytes = await get(`https://cdn.polyhaven.com/asset_img/thumbs/${name}.png?width=256&height=256`, options, 4 * 1024 * 1024)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(kept, bytes, { mode: 0o600 })
  return bytes
}
