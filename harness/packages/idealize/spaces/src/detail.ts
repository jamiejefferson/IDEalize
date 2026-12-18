/**
 * Surfaces and light from the same free library as the models (board 03): Poly Haven's textures and its
 * light settings (HDRIs). Each is downloaded once, at 1K, into IDEalize's own folder and handed to Blender
 * as files. Nothing here costs anything or needs a credit: every one is CC0.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'
import { get, json, stem, type PropsOptions } from './props.ts'

export const detailId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'Use an id from search_surfaces or search_light.')
const SOURCE = 'Poly Haven'
/** A surface whose size the library leaves out is laid at this many metres a picture. */
const TILE = 2

/** One surface a search found. */
export interface SurfaceResult {
  id: string
  name: string
  source: string
  /** The width and height one picture of it covers, in metres. */
  size: [number, number]
  categories: string[]
}
/** One light setting a search found. */
export interface LightResult {
  id: string
  name: string
  source: string
  categories: string[]
}
/** A surface kept on disk: its three pictures and the ground one covers. */
export interface Surface {
  id: string
  name: string
  size: [number, number]
  files: { colour: string; rough: string; normal: string }
}
/** A light setting kept on disk. */
export interface Light {
  id: string
  name: string
  file: string
}

/** Four light settings to start from, named for the time of day they give (board 03). */
export const LIGHTS: readonly { id: string; name: string }[] = [
  { id: 'spruit_sunrise', name: 'Sunrise' },
  { id: 'kloofendal_43d_clear_puresky', name: 'Noon' },
  { id: 'snowy_field', name: 'Winter' },
  { id: 'belfast_sunset_puresky', name: 'Dusk' },
]

const listingSchema = z.record(z.string(), z.object({
  name: z.string(),
  categories: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  dimensions: z.array(z.number()).optional(),
  download_count: z.number().optional(),
}).loose())
type Listing = z.infer<typeof listingSchema>
type Kind = 'textures' | 'hdris'
const lists = new Map<Kind, { at: number; value: Promise<Listing> }>()
function listOf(kind: Kind, options: PropsOptions): Promise<Listing> {
  const cached = lists.get(kind)
  if (cached !== undefined && Date.now() - cached.at < 3600000) return cached.value
  const value = json(`https://api.polyhaven.com/assets?t=${kind}`, options).then(data => listingSchema.parse(data))
  value.catch(() => { lists.delete(kind) })
  lists.set(kind, { at: Date.now(), value })
  return value
}
/** Forget the cached lists, for tests. */
export function forgetDetail(): void { lists.clear() }

/** The closest matches to the words, by the rule free models use: every word first, the last word weighed most. */
function match(listing: Listing, query: string, limit: number): [string, Listing[string]][] {
  const words = query.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(stem)
  if (words.length === 0) throw Error('Say what to look for, such as "old wooden floor".')
  const last = words.at(-1)
  const found = Object.entries(listing).flatMap(([id, item]) => {
    const name = item.name.split(/\W+/).map(stem)
    const rest = [...item.tags ?? [], ...item.categories ?? []].flatMap(tag => tag.split(/\W+/)).map(stem)
    const held = words.filter(word => name.includes(word) || rest.includes(word))
    if (held.length === 0) return []
    const named = words.filter(word => name.includes(word)).length
    return [{ id, item, score: held.length + (last !== undefined && held.includes(last) ? 0.5 : 0) + named * 0.1 }]
  })
  found.sort((a, b) => b.score - a.score || (b.item.download_count ?? 0) - (a.item.download_count ?? 0))
  const best = found[0]?.score ?? 0
  return found.filter(one => one.score > best - 1).slice(0, limit).map(one => [one.id, one.item])
}

const metres = (item: Listing[string]): [number, number] => {
  const [width, height] = item.dimensions ?? []
  return width !== undefined && height !== undefined && width > 0 && height > 0 ? [width / 1000, height / 1000] : [TILE, TILE]
}

/**
 * Surfaces that match the words, such as "old wooden floor" or "plaster".
 * @param query - the words.
 * @param options - how to reach the library.
 * @param limit - the most to return.
 * @returns the closest matches.
 */
export async function searchSurfaces(query: string, options: PropsOptions = {}, limit = 12): Promise<SurfaceResult[]> {
  return match(await listOf('textures', options), query, limit).map(([id, item]) => ({
    id, name: item.name, source: SOURCE, size: metres(item), categories: item.categories ?? [],
  }))
}

/**
 * Light settings that match the words, such as "sunrise" or "overcast".
 * @param query - the words.
 * @param options - how to reach the library.
 * @param limit - the most to return.
 * @returns the closest matches.
 */
export async function searchLights(query: string, options: PropsOptions = {}, limit = 12): Promise<LightResult[]> {
  return match(await listOf('hdris', options), query, limit).map(([id, item]) => ({
    id, name: item.name, source: SOURCE, categories: item.categories ?? [],
  }))
}

const fileSchema = z.object({ url: z.string(), size: z.number(), md5: z.string().optional() }).loose()
const mapSchema = z.object({ '1k': z.object({ jpg: fileSchema }).loose() }).loose()
const surfaceFiles = z.object({ Diffuse: mapSchema, Rough: mapSchema, nor_gl: mapSchema }).loose()
const lightFiles = z.object({ hdri: z.object({ '1k': z.object({ hdr: fileSchema }).loose() }).loose() }).loose()

async function download(file: z.infer<typeof fileSchema>, options: PropsOptions): Promise<Uint8Array> {
  const bytes = await get(file.url, options, file.size)
  if (file.md5 !== undefined && createHash('md5').update(bytes).digest('hex') !== file.md5) throw Error('A file arrived damaged. Try again.')
  return bytes
}
/** Write files into a folder that appears whole or not at all. */
async function keep(dir: string, files: Record<string, Uint8Array | string>): Promise<void> {
  const temp = `${dir}.${randomUUID()}.tmp`
  try {
    await mkdir(temp, { recursive: true, mode: 0o700 })
    for (const [name, bytes] of Object.entries(files)) await writeFile(join(temp, name), bytes, { mode: 0o600 })
    await rm(dir, { recursive: true, force: true })
    await rename(temp, dir)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

/**
 * Fetch a surface once and keep it: its colour, roughness and bumps, and the ground one picture covers.
 * @param id - the surface's id from a search.
 * @param options - how to reach the library, and where to keep it.
 * @returns the kept surface.
 */
export async function fetchSurface(id: string, options: PropsOptions = {}): Promise<Surface> {
  const name = detailId.parse(id)
  const dir = join(options.home ?? dshHomePath('props'), 'surfaces', name)
  const paths = { colour: join(dir, 'colour.jpg'), rough: join(dir, 'rough.jpg'), normal: join(dir, 'normal.jpg') }
  if (existsSync(join(dir, 'surface.json'))) {
    const saved = JSON.parse(await readFile(join(dir, 'surface.json'), 'utf8')) as Pick<Surface, 'name' | 'size'>
    return { id: name, ...saved, files: paths }
  }
  const item = (await listOf('textures', options))[name]
  if (item === undefined) throw Error('There is no surface called ' + name + '. Search with search_surfaces first.')
  const files = surfaceFiles.parse(await json('https://api.polyhaven.com/files/' + name, options))
  const [colour, rough, normal] = await Promise.all([
    download(files.Diffuse['1k'].jpg, options), download(files.Rough['1k'].jpg, options), download(files.nor_gl['1k'].jpg, options),
  ])
  const saved = { name: item.name, size: metres(item) }
  await keep(dir, { 'colour.jpg': colour, 'rough.jpg': rough, 'normal.jpg': normal, 'surface.json': JSON.stringify(saved) })
  return { id: name, ...saved, files: paths }
}

/**
 * Fetch a light setting once and keep it.
 * @param id - its id from a search, or one of the four to start from.
 * @param options - how to reach the library, and where to keep it.
 * @returns the kept light, named for its time of day when it is one of the four.
 */
export async function fetchLight(id: string, options: PropsOptions = {}): Promise<Light> {
  const name = detailId.parse(id)
  const dir = join(options.home ?? dshHomePath('props'), 'lights', name)
  const file = join(dir, 'Light.hdr')
  const preset = LIGHTS.find(one => one.id === name)?.name
  if (existsSync(join(dir, 'light.json'))) {
    const saved = JSON.parse(await readFile(join(dir, 'light.json'), 'utf8')) as Pick<Light, 'name'>
    return { id: name, name: preset ?? saved.name, file }
  }
  const item = (await listOf('hdris', options))[name]
  if (item === undefined) throw Error('There is no light called ' + name + '. Search with search_light first.')
  const files = lightFiles.parse(await json('https://api.polyhaven.com/files/' + name, options))
  const bytes = await download(files.hdri['1k'].hdr, options)
  await keep(dir, { 'Light.hdr': bytes, 'light.json': JSON.stringify({ name: item.name }) })
  return { id: name, name: preset ?? item.name, file }
}
