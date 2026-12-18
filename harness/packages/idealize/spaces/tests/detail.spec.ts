import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { surfaceEdit } from '../src/blender.ts'
import { fetchLight, fetchSurface, forgetDetail, LIGHTS, searchLights, searchSurfaces } from '../src/detail.ts'

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value))
const md5 = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex')
const TEXTURES = {
  wood_floor_worn: { name: 'Wood Floor Worn', categories: ['floor', 'wood'], tags: ['planks', 'old'], dimensions: [2000, 2000], download_count: 5 },
  wood_planks: { name: 'Wood Planks', categories: ['floor', 'wood'], tags: ['planks'], dimensions: [3000, 1500], download_count: 90 },
  white_plaster: { name: 'White Plaster', categories: ['wall', 'plaster-concrete'], tags: ['smooth'], download_count: 40 },
}
const HDRIS = {
  spruit_sunrise: { name: 'Spruit Sunrise', categories: ['outdoor', 'sunrise-sunset'], tags: ['clear'], download_count: 9 },
  dikhololo_night: { name: 'Dikhololo Night', categories: ['outdoor', 'night'], tags: [], download_count: 8 },
}
const DL = 'https://dl.polyhaven.org/file/'
const colour = new Uint8Array([1, 2, 3])
const rough = new Uint8Array([4, 5])
const normal = new Uint8Array([6])
const sky = new Uint8Array([7, 7, 7, 7])
const map = (name: string, bytes: Uint8Array, sum = md5(bytes)) => ({ '1k': { jpg: { url: DL + name, size: bytes.length, md5: sum } } })

/** A pretend library: answers from these files and remembers every address asked for. */
function library(files: Record<string, Uint8Array>) {
  const asked: string[] = []
  const fetcher = async (url: string): Promise<Response> => {
    asked.push(url)
    const body = files[url]
    return body === undefined ? new Response('missing', { status: 404 }) : new Response(Buffer.from(body))
  }
  return { asked, fetch: fetcher }
}
const files = (damaged = false) => ({
  'https://api.polyhaven.com/assets?t=textures': encode(TEXTURES),
  'https://api.polyhaven.com/assets?t=hdris': encode(HDRIS),
  'https://api.polyhaven.com/files/wood_floor_worn': encode({
    Diffuse: map('diff.jpg', colour), Rough: map('rough.jpg', rough, damaged ? 'nope' : md5(rough)), nor_gl: map('nor.jpg', normal),
  }),
  'https://api.polyhaven.com/files/spruit_sunrise': encode({ hdri: { '1k': { hdr: { url: DL + 'sky.hdr', size: sky.length, md5: md5(sky) } } } }),
  [DL + 'diff.jpg']: colour, [DL + 'rough.jpg']: rough, [DL + 'nor.jpg']: normal, [DL + 'sky.hdr']: sky,
})

beforeEach(() => { forgetDetail() })

it('finds surfaces by their words, with the ground one picture covers in metres', async () => {
  const { fetch } = library(files())
  const found = await searchSurfaces('wood floor', { fetch })
  expect(found.map(one => one.id)).toEqual(['wood_floor_worn', 'wood_planks'])
  expect(found[1]?.size).toEqual([3, 1.5])
  // A surface the library gives no size for is laid at 2 m a picture.
  expect((await searchSurfaces('plaster', { fetch }))[0]).toMatchObject({ id: 'white_plaster', size: [2, 2], source: 'Poly Haven' })
})

it('finds light settings, and starts from four named for the time of day', async () => {
  const { fetch } = library(files())
  expect((await searchLights('sunrise', { fetch })).map(one => one.id)).toEqual(['spruit_sunrise'])
  expect(LIGHTS.map(one => one.name)).toEqual(['Sunrise', 'Noon', 'Winter', 'Dusk'])
})

it('keeps a surface\'s three pictures once, and reads them from disk after that', async () => {
  const home = mkdtempSync(join(tmpdir(), 'detail-'))
  const { fetch, asked } = library(files())
  const kept = await fetchSurface('wood_floor_worn', { fetch, home })
  expect(kept).toMatchObject({ id: 'wood_floor_worn', name: 'Wood Floor Worn', size: [2, 2] })
  expect([...await readFile(kept.files.colour)]).toEqual([...colour])
  expect([...await readFile(kept.files.rough)]).toEqual([...rough])
  expect([...await readFile(kept.files.normal)]).toEqual([...normal])
  const count = asked.length
  expect(await fetchSurface('wood_floor_worn', { fetch, home })).toEqual(kept)
  expect(asked).toHaveLength(count)
})

it('keeps nothing when a picture arrives damaged', async () => {
  const home = mkdtempSync(join(tmpdir(), 'detail-'))
  const { fetch } = library(files(true))
  await expect(fetchSurface('wood_floor_worn', { fetch, home })).rejects.toThrow('damaged')
  expect(existsSync(join(home, 'surfaces', 'wood_floor_worn'))).toBe(false)
  expect(existsSync(join(home, 'surfaces')) ? readdirSync(join(home, 'surfaces')) : []).toEqual([])
})

it('keeps a light setting, named for its time of day when it is one of the four', async () => {
  const home = mkdtempSync(join(tmpdir(), 'detail-'))
  const { fetch } = library(files())
  const kept = await fetchLight('spruit_sunrise', { fetch, home })
  expect(kept.name).toBe('Sunrise')
  expect([...await readFile(kept.file)]).toEqual([...sky])
})

it('refuses an id that is not in the library, and any address outside it', async () => {
  const { fetch, asked } = library(files())
  await expect(fetchSurface('no_such_surface', { fetch, home: mkdtempSync(join(tmpdir(), 'detail-')) })).rejects.toThrow('search_surfaces')
  await expect(fetchLight('../etc', { fetch })).rejects.toThrow()
  expect(asked.every(url => url.startsWith('https://api.polyhaven.com/') || url.startsWith(DL))).toBe(true)
})

it('puts one surface on one part, or on every part listed in one edit', () => {
  expect(JSON.parse(surfaceEdit({ name: 'Floor', detail: 'wood_floor_worn' }))).toEqual({ parts: [{ name: 'Floor', surface: 'wood_floor_worn' }] })
  expect(JSON.parse(surfaceEdit({ parts: ['Wall north', 'Wall south'], detail: '' })))
    .toEqual({ parts: [{ name: 'Wall north', surface: '' }, { name: 'Wall south', surface: '' }] })
  expect(() => surfaceEdit({ parts: [], detail: 'wood_floor_worn' })).toThrow()
})
