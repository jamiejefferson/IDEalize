/**
 * How heavy a saved place is to show: counted from its GLB, kept as one record
 * per version, filled in by the view's timing, and compared with the records
 * before it.
 */
import { mkdtemp, readFile, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compare, measureGlb, pictureSize, readMeasures, recordSeen, weigh, type Measure } from '../src/measure.ts'

/** A PNG header for a picture of the given size. */
function png(width: number, height: number): Uint8Array {
  const out = new Uint8Array(33)
  const view = new DataView(out.buffer)
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  view.setUint32(16, width)
  view.setUint32(20, height)
  return out
}
/** A JPEG's first markers, with a table before the frame header as real files have. */
function jpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xc4, 0, 4, 0, 0,
    0xff, 0xc0, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0,
  ])
}

/** A GLB whose JSON is given and whose binary chunk holds the pictures, one after another. */
function glb(json: Record<string, unknown>, pictures: Uint8Array[] = []): Uint8Array {
  let offset = 0
  const bufferViews = pictures.map((picture) => {
    const view = { buffer: 0, byteOffset: offset, byteLength: picture.byteLength }
    offset += Math.ceil(picture.byteLength / 4) * 4
    return view
  })
  const images = pictures.map((_, index) => ({ bufferView: index, mimeType: 'image/png' }))
  const text = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' }, ...json, ...pictures.length > 0 ? { images, bufferViews, buffers: [{ byteLength: offset }] } : {},
  }))
  const padded = new Uint8Array(Math.ceil(text.byteLength / 4) * 4).fill(0x20)
  padded.set(text)
  const bin = new Uint8Array(offset)
  pictures.forEach((picture, index) => { bin.set(picture, bufferViews[index]?.byteOffset ?? 0) })
  const out = new Uint8Array(20 + padded.byteLength + 8 + bin.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, out.byteLength, true)
  view.setUint32(12, padded.byteLength, true)
  view.setUint32(16, 0x4e4f534a, true)
  out.set(padded, 20)
  view.setUint32(20 + padded.byteLength, bin.byteLength, true)
  view.setUint32(24 + padded.byteLength, 0x004e4942, true)
  out.set(bin, 28 + padded.byteLength)
  return out
}

/** Two meshes: a box of 12 triangles in two pieces, and a strip of 4 triangles shown by two nodes. */
const ROOM = {
  scene: 0,
  scenes: [{ nodes: [0, 3] }],
  nodes: [{ mesh: 0, children: [1, 2] }, { mesh: 1 }, { mesh: 1 }, { children: [] }],
  meshes: [
    { primitives: [{ attributes: { POSITION: 0 }, indices: 1 }, { attributes: { POSITION: 0 }, indices: 2 }] },
    { primitives: [{ attributes: { POSITION: 3 }, mode: 5 }, { attributes: { POSITION: 3 }, mode: 1 }] },
  ],
  accessors: [{ count: 24 }, { count: 18 }, { count: 18 }, { count: 6 }],
}

describe('measuring a GLB', () => {
  it('counts triangles and draw calls for every node that shows a mesh', () => {
    const weight = measureGlb(glb(ROOM))
    // 6 + 6 for the box, then the strip's 4 triangles twice; its line piece adds a draw call and no triangles.
    expect(weight.triangles).toBe(20)
    expect(weight.drawCalls).toBe(6)
    expect(weight).toMatchObject({ textureMB: 0, pictures: 0, unread: 0 })
  })

  it('counts only the scene shown, and positions when a piece has no index', () => {
    const weight = measureGlb(glb({
      scene: 1,
      scenes: [{ nodes: [0] }, { nodes: [1] }],
      nodes: [{ mesh: 0 }, { mesh: 1 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }, { primitives: [{ attributes: { POSITION: 1 } }] }],
      accessors: [{ count: 300 }, { count: 9 }],
    }))
    expect(weight).toMatchObject({ triangles: 3, drawCalls: 1 })
  })

  it('reads each picture\'s size and counts its memory once unpacked', () => {
    expect(pictureSize(png(2048, 1024))).toEqual({ width: 2048, height: 1024 })
    expect(pictureSize(jpeg(1000, 500))).toEqual({ width: 1000, height: 500 })
    expect(pictureSize(new Uint8Array([0x52, 0x49, 0x46, 0x46]))).toBeUndefined()
    const weight = measureGlb(glb(ROOM, [png(2048, 2048), jpeg(1024, 1024), new Uint8Array([1, 2, 3, 4])]))
    // (2048² + 1024²) pixels × 4 bytes × 4/3 for the smaller copies.
    expect(weight.textureMB).toBe(Math.round((2048 * 2048 + 1024 * 1024) * 4 * 4 / 3 / 1e5) / 10)
    expect(weight).toMatchObject({ pictures: 3, unread: 1 })
  })

  it('refuses a file that is not a GLB', () => {
    expect(() => measureGlb(new Uint8Array(40))).toThrow('That is not a GLB file.')
  })
})

describe('the records', () => {
  const record = (version: string, at: number, triangles: number, frameMs?: number): Measure => ({
    version, at, triangles, drawCalls: triangles / 1000, textureMB: triangles / 10_000, fileMB: 1, pictures: 0, unread: 0,
    ...frameMs === undefined ? {} : { seen: { frameMs, drawCalls: 1, triangles, width: 10, height: 10 } },
  })

  it('compares a version with the heaviest of those measured before it', () => {
    const records = [record('a', 1, 40_000, 3), record('b', 2, 90_000), record('c', 3, 60_000, 7), record('d', 9, 500_000)]
    const compared = compare(records, record('c', 3, 60_000, 7))
    expect(compared).toMatchObject({ triangles: 60_000, frameMs: 7 })
    // d came later, so it is left out; c is not compared with itself.
    expect(compared.before).toEqual({ versions: 2, mostTriangles: 90_000, mostTextureMB: 9, mostDrawCalls: 90, slowestFrameMs: 3 })
    expect(compare([], record('a', 1, 10)).before).toEqual({ versions: 0, mostTriangles: 0, mostTextureMB: 0, mostDrawCalls: 0 })
  })

  it('measures a version once, adds the view\'s timing, and skips a line cut short', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'measure-'))
    const log = join(folder, 'measures.jsonl')
    const [first, second] = ['a'.repeat(32), 'b'.repeat(32)]
    for (const version of [first, second]) {
      await mkdir(join(folder, version))
      await writeFile(join(folder, version, 'Scene.glb'), glb(ROOM))
    }
    expect((await weigh(log, folder, first)).before.versions).toBe(0)
    expect(await weigh(log, folder, first)).toMatchObject({ triangles: 20, before: { versions: 0 } })
    expect((await readFile(log, 'utf8')).trim().split('\n')).toHaveLength(1)

    await recordSeen(log, first, { frameMs: 2.5, drawCalls: 9, triangles: 40, width: 800, height: 600 })
    // A crash part way through writing a record leaves half a line at the end.
    await writeFile(log, (await readFile(log, 'utf8')) + '\n{"version":"cut sho')
    const compared = await weigh(log, folder, second)
    expect(compared.before).toMatchObject({ versions: 1, mostTriangles: 20, slowestFrameMs: 2.5 })
    expect((await readMeasures(log)).map(one => one.version)).toEqual([first, second])

    await expect(recordSeen(log, first, { frameMs: -1, drawCalls: 9, triangles: 40, width: 800, height: 600 })).rejects.toThrow()
    await expect(recordSeen(log, '../x', { frameMs: 1, drawCalls: 9, triangles: 40, width: 800, height: 600 })).rejects.toThrow()
    await expect(weigh(log, folder, '../../etc')).rejects.toThrow()
  })
})
