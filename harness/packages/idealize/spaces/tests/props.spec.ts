import { existsSync, mkdtempSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { creditLine, fetchProp, forgetListing, MAX_MODEL, packGlb, searchProps } from '../src/props.ts'

const LISTING = {
  modern_coffee_table_01: { name: 'Modern Coffee Table 01', tags: ['table', 'coffee'], categories: ['furniture'], authors: { Amin: 'All' }, dimensions: [1201, 600, 390], download_count: 10 },
  coffee_table_round_01: { name: 'Coffee Table Round 01', tags: ['round'], categories: ['furniture', 'tables'], authors: { Someone: 'All' }, dimensions: [1301, 1301, 491], download_count: 50 },
  CoffeeCart_01: { name: 'Coffee Cart 01', tags: ['cart'], categories: ['props'], authors: {}, dimensions: [2167, 1073, 1717], download_count: 99 },
  big_statue: { name: 'Big Statue', tags: ['statue'], categories: ['decorative'], authors: { Maker: 'All' }, dimensions: [1000, 1000, 3000] },
}
const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value))
const GLTF = {
  asset: { version: '2.0' },
  meshes: [{ primitives: [] }],
  buffers: [{ uri: 'table.bin', byteLength: 6 }],
  bufferViews: [{ buffer: 0, byteOffset: 2, byteLength: 4 }],
  images: [{ uri: 'textures/table%20diff.jpg' }],
}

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
const BASE = 'https://dl.polyhaven.org/file/'
function filesFor(id: string, sizes: { gltf: number; bin: number; image: number }, host = BASE) {
  return encode({ gltf: { '1k': { gltf: { url: host + id + '.gltf', size: sizes.gltf, include: {
    'table.bin': { url: host + 'table.bin', size: sizes.bin },
    'textures/table diff.jpg': { url: host + 'diff.jpg', size: sizes.image },
  } } } } })
}

beforeEach(() => { forgetListing() })

it('packs a glTF and the files it points to into one GLB that reads nothing outside itself', () => {
  const glb = packGlb(encode(GLTF), new Map([['table.bin', new Uint8Array([9, 9, 1, 2, 3, 4])], ['textures/table diff.jpg', new Uint8Array([7, 7, 7])]]))
  const view = new DataView(glb.buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(8, true)).toBe(glb.length)
  const jsonLength = view.getUint32(12, true)
  type Packed = typeof GLTF & { images: { bufferView: number; mimeType: string; uri?: string }[] }
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength))) as Packed
  expect(json.buffers).toEqual([{ byteLength: 12 }])
  expect(json.images[0]).toEqual({ bufferView: 1, mimeType: 'image/jpeg' })
  const bin = glb.subarray(28 + jsonLength)
  const [table, picture] = json.bufferViews as { byteOffset: number; byteLength: number }[]
  expect([...bin.subarray(table?.byteOffset, (table?.byteOffset ?? 0) + (table?.byteLength ?? 0))]).toEqual([1, 2, 3, 4])
  expect([...bin.subarray(picture?.byteOffset, (picture?.byteOffset ?? 0) + (picture?.byteLength ?? 0))]).toEqual([7, 7, 7])
  expect(glb.length % 4).toBe(0)
})

it('refuses a file that is not a model, or that points to a file the library did not list', () => {
  expect(() => packGlb(new TextEncoder().encode('<html>'), new Map())).toThrow('not a model')
  expect(() => packGlb(encode({ ...GLTF, meshes: [] }), new Map())).toThrow('not a model')
  expect(() => packGlb(encode(GLTF), new Map([['table.bin', new Uint8Array(6)]]))).toThrow('did not list')
})

it('finds models by every word of the search, names that match first', async () => {
  const { fetch } = library({ 'https://api.polyhaven.com/assets?t=models': encode(LISTING) })
  const found = await searchProps('coffee tables', { fetch })
  expect(found.map(one => one.id)).toEqual(['coffee_table_round_01', 'modern_coffee_table_01'])
  expect(found[1]).toMatchObject({ name: 'Modern Coffee Table 01', source: 'Poly Haven', size: [1.201, 0.6, 0.39], licence: 'CC0', credit: null, makers: ['Amin'] })
  expect((await searchProps('reading table', { fetch })).map(one => one.id)).toEqual(['coffee_table_round_01', 'modern_coffee_table_01'])
  expect(await searchProps('spaceship', { fetch })).toEqual([])
  await expect(searchProps('  ', { fetch })).rejects.toThrow('Say what to look for')
})

it('keeps a model once, packed, with its receipt, and asks the library only the first time', async () => {
  const home = mkdtempSync(join(tmpdir(), 'props-'))
  const files = {
    'https://api.polyhaven.com/assets?t=models': encode(LISTING),
    'https://api.polyhaven.com/files/modern_coffee_table_01': filesFor('modern_coffee_table_01', { gltf: 10, bin: 6, image: 3 }),
    [BASE + 'modern_coffee_table_01.gltf']: encode(GLTF),
    [BASE + 'table.bin']: new Uint8Array(6),
    [BASE + 'diff.jpg']: new Uint8Array(3),
  }
  const { asked, fetch } = library(files)
  const prop = await fetchProp('modern_coffee_table_01', { fetch, home })
  expect(prop.receipt).toEqual({
    library: 'polyhaven', id: 'modern_coffee_table_01', name: 'Modern Coffee Table 01', source: 'Poly Haven',
    url: 'https://polyhaven.com/a/modern_coffee_table_01', makers: ['Amin'], licence: 'CC0', credit: null,
  })
  expect((await readFile(prop.file)).toString('ascii', 0, 4)).toBe('glTF')
  const count = asked.length
  await fetchProp('modern_coffee_table_01', { fetch, home })
  expect(asked.length).toBe(count)
})

it('refuses a model over 64 MB before downloading any of it, and writes nothing', async () => {
  const home = join(mkdtempSync(join(tmpdir(), 'props-')), 'kept')
  const { asked, fetch } = library({
    'https://api.polyhaven.com/assets?t=models': encode(LISTING),
    'https://api.polyhaven.com/files/big_statue': filesFor('big_statue', { gltf: 10, bin: MAX_MODEL, image: 3 }),
  })
  await expect(fetchProp('big_statue', { fetch, home })).rejects.toThrow('over 64 MB')
  expect(asked.some(url => url.startsWith(BASE))).toBe(false)
  expect(existsSync(home)).toBe(false)
})

it('fetches only from the library, and only models it lists', async () => {
  const home = mkdtempSync(join(tmpdir(), 'props-'))
  const { asked, fetch } = library({
    'https://api.polyhaven.com/assets?t=models': encode(LISTING),
    'https://api.polyhaven.com/files/big_statue': filesFor('big_statue', { gltf: 10, bin: 6, image: 3 }, 'https://example.com/'),
  })
  await expect(fetchProp('big_statue', { fetch, home })).rejects.toThrow('not from a library')
  expect(asked.some(url => url.includes('example.com'))).toBe(false)
  await expect(fetchProp('not_listed', { fetch, home })).rejects.toThrow('no model called')
  await expect(fetchProp('../escape', { fetch, home })).rejects.toThrow()
})

it('writes a credit line only for a licence that asks for one', () => {
  expect(creditLine('CC0', 'Chair', ['A'], 'Poly Haven')).toBeNull()
  expect(creditLine('CC BY 4.0', 'Desk lamp', ['Sam Lee'], 'Poly Pizza')).toBe('"Desk lamp" by Sam Lee, CC BY 4.0, via Poly Pizza')
})
