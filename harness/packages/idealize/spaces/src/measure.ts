/**
 * How heavy a saved place is to show, recorded for every version and never enforced.
 *
 * Each version Blender publishes is measured from its own GLB: the triangles and
 * draw calls the viewer will make, and the memory its pictures take once
 * unpacked. The view adds how long one frame took to draw on this computer.
 * The records build up so a new place can be compared with earlier ones; tiers
 * and limits wait until there are enough records to set them from.
 * @module @idealize/spaces/measure
 */
import { existsSync } from 'node:fs'
import { appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

/** What a version's file costs to draw, read from the file alone. */
export interface Weight {
  /** Triangles drawn in one pass, counting a mesh once for every node that shows it. */
  triangles: number
  /** One per piece of mesh with its own material, the viewer's draw calls before shadows. */
  drawCalls: number
  /** Memory the pictures take once unpacked with their smaller copies, in MB. */
  textureMB: number
  /** The GLB on disk, in MB. */
  fileMB: number
  /** Pictures in the file. */
  pictures: number
  /** Pictures whose size could not be read, so textureMB leaves them out. */
  unread: number
}

/** What the view measured drawing a version. */
export interface Seen {
  /** Mean time to draw one frame, waiting for the graphics card to finish each. */
  frameMs: number
  /** Draw calls in one frame, shadow pass included. */
  drawCalls: number
  /** Triangles in one frame, shadow pass included. */
  triangles: number
  /** The drawing's size in device pixels. */
  width: number
  height: number
}

/** One version's record. */
export interface Measure extends Weight {
  version: string
  /** When it was measured, in ms since 1970. */
  at: number
  seen?: Seen
}

/** A version's weight beside the heaviest earlier records, as the chat is told it. */
export interface Compared extends Weight {
  frameMs?: number
  before: {
    /** Earlier versions measured, from every chat. */
    versions: number
    mostTriangles: number
    mostTextureMB: number
    mostDrawCalls: number
    slowestFrameMs?: number
  }
}

interface Primitive {
  attributes: Record<string, number>
  indices?: number
  mode?: number
}
interface Gltf {
  scene?: number
  scenes?: { nodes?: number[] }[]
  nodes?: { children?: number[]; mesh?: number }[]
  meshes?: { primitives: Primitive[] }[]
  accessors?: { count: number }[]
  images?: { bufferView?: number; uri?: string }[]
  bufferViews?: { byteOffset?: number; byteLength: number }[]
}

const MAGIC = 0x46546c67
const JSON_CHUNK = 0x4e4f534a
const BIN_CHUNK = 0x004e4942
const MB = 1_000_000
const round = (value: number): number => Math.round(value * 10) / 10

/** A PNG's or JPEG's width and height from its header, or undefined for any other kind. */
export function pictureSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452)
    return { width: view.getUint32(16), height: view.getUint32(20) }
  if (bytes.byteLength < 4 || view.getUint16(0) !== 0xffd8) return undefined
  let at = 2
  while (at + 9 <= bytes.byteLength) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1] ?? 0
    // Start-of-frame markers carry the size; C4, C8 and CC share the range but are tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { height: view.getUint16(at + 5), width: view.getUint16(at + 7) }
    at += 2 + view.getUint16(at + 2)
  }
  return undefined
}

/**
 * Measure a GLB from its bytes.
 * @param bytes - the whole file.
 * @returns its triangles, draw calls and picture memory.
 */
export function measureGlb(bytes: Uint8Array): Weight {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== MAGIC || view.getUint32(16, true) !== JSON_CHUNK)
    throw Error('That is not a GLB file.')
  const jsonLength = view.getUint32(12, true)
  const gltf = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))) as Gltf
  const binAt = 20 + jsonLength
  const bin = binAt + 8 <= bytes.byteLength && view.getUint32(binAt + 4, true) === BIN_CHUNK
    ? bytes.subarray(binAt + 8, binAt + 8 + view.getUint32(binAt, true))
    : undefined

  let triangles = 0
  let drawCalls = 0
  const nodes = gltf.nodes ?? []
  const walk = (index: number, depth: number): void => {
    const node = nodes[index]
    if (node === undefined || depth > 256) return
    for (const primitive of node.mesh === undefined ? [] : gltf.meshes?.[node.mesh]?.primitives ?? []) {
      const accessor = primitive.indices ?? primitive.attributes.POSITION
      const count = accessor === undefined ? 0 : gltf.accessors?.[accessor]?.count ?? 0
      const mode = primitive.mode ?? 4
      triangles += mode === 4 ? Math.floor(count / 3) : mode === 5 || mode === 6 ? Math.max(0, count - 2) : 0
      drawCalls += 1
    }
    for (const child of node.children ?? []) walk(child, depth + 1)
  }
  for (const root of gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? []) walk(root, 0)

  let texture = 0
  let unread = 0
  for (const image of gltf.images ?? []) {
    const part = image.bufferView === undefined ? undefined : gltf.bufferViews?.[image.bufferView]
    const size = part === undefined || bin === undefined
      ? undefined
      : pictureSize(bin.subarray(part.byteOffset ?? 0, (part.byteOffset ?? 0) + part.byteLength))
    if (size === undefined) unread += 1
    // Four bytes a pixel, and a third more for the smaller copies drawn at a distance.
    else texture += size.width * size.height * 4 * 4 / 3
  }
  return {
    triangles,
    drawCalls,
    textureMB: round(texture / MB),
    fileMB: round(bytes.byteLength / MB),
    pictures: gltf.images?.length ?? 0,
    unread,
  }
}

const seenSchema = z.object({
  frameMs: z.number().positive().max(60_000),
  drawCalls: z.int().min(0).max(10_000_000),
  triangles: z.int().min(0).max(1_000_000_000),
  width: z.int().min(1).max(32_768),
  height: z.int().min(1).max(32_768),
})
const version = z.string().regex(/^[a-f0-9]{32}$/)
/** A record as a line of its own. It starts with a line break, so a line a crash cut short never swallows it. */
const line = (entry: object): string => '\n' + JSON.stringify(entry)

/** Every record in the log, a version's later lines filling in its first. */
export async function readMeasures(log: string): Promise<Measure[]> {
  if (!existsSync(log)) return []
  const byVersion = new Map<string, Measure>()
  for (const line of (await readFile(log, 'utf8')).split('\n')) {
    if (line.trim() === '') continue
    try {
      const entry = JSON.parse(line) as Partial<Measure> & { version: string }
      const known = byVersion.get(entry.version)
      if (known === undefined) {
        if (typeof entry.triangles === 'number') byVersion.set(entry.version, entry as Measure)
      } else if (entry.seen !== undefined) known.seen = entry.seen
    } catch {
      // A line cut short by a crash is skipped; the rest still count.
    }
  }
  return [...byVersion.values()]
}

/** One version beside the heaviest of the records made before it. */
export function compare(records: readonly Measure[], one: Measure): Compared {
  const earlier = records.filter(record => record.version !== one.version && record.at <= one.at)
  const most = (pick: (record: Measure) => number): number => earlier.reduce((top, record) => Math.max(top, pick(record)), 0)
  const frames = earlier.flatMap(record => record.seen === undefined ? [] : [record.seen.frameMs])
  const { triangles, drawCalls, textureMB, fileMB, pictures, unread, seen } = one
  return {
    triangles,
    drawCalls,
    textureMB,
    fileMB,
    pictures,
    unread,
    ...seen === undefined ? {} : { frameMs: seen.frameMs },
    before: {
      versions: earlier.length,
      mostTriangles: most(record => record.triangles),
      mostTextureMB: most(record => record.textureMB),
      mostDrawCalls: most(record => record.drawCalls),
      ...frames.length === 0 ? {} : { slowestFrameMs: frames.reduce((top, ms) => Math.max(top, ms), 0) },
    },
  }
}

/**
 * Measure a published version once and compare it with the records before it.
 * @param log - the records, one JSON line each.
 * @param folder - the chat's Blender folder, holding a folder per version.
 * @param name - the version.
 */
export async function weigh(log: string, folder: string, name: string): Promise<Compared> {
  const records = await readMeasures(log)
  let one = records.find(record => record.version === name)
  if (one === undefined) {
    const measured = measureGlb(await readFile(join(folder, version.parse(name), 'Scene.glb')))
    one = { version: name, at: Date.now(), ...measured }
    await appendFile(log, line(one), { mode: 0o600 })
    records.push(one)
  }
  return compare(records, one)
}

/**
 * Add what the view measured to a version's record.
 * @param log - the records.
 * @param name - the version.
 * @param seen - the view's numbers, checked here.
 */
export async function recordSeen(log: string, name: string, seen: unknown): Promise<void> {
  await appendFile(log, line({ version: version.parse(name), seen: seenSchema.parse(seen) }), { mode: 0o600 })
}
