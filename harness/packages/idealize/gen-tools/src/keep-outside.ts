/**
 * Keeps a re-made picture's change to the things a person pointed at. A person
 * opens a picture in Studio, marks the parts to change and writes a note on
 * each (JJ, 2 Dec 2026: "the agent needs to then deliver the new version being
 * careful to only change the selected elements"). No model is trusted to leave
 * the rest alone: the model re-makes the whole picture, and this module then
 * takes the re-made pixels where the change belongs and the original's pixels
 * everywhere else.
 *
 * A mark is a pointer. The first build cut the change to the drawn rectangle,
 * and a note on someone's hair came back as a band with straight edges (JJ,
 * 2 Dec 2026: "the zoning of the comments needs to be more intelligent - you
 * can see that it's only edited within a specific window rather than working
 * out what the prompt referred to"). So the change is now found by comparing
 * the two pictures: the pixels the model changed strongly inside a mark are
 * the start, and the change is followed outward through every strongly changed
 * pixel connected to them. The kept shape is the shape of what changed.
 *
 * When the model changed nothing strongly inside any mark, or changed most of
 * the picture, there is no shape to follow and the marked rectangles are used.
 *
 * `ffmpeg` only brings both pictures to the same size as RGBA PNGs; the
 * comparison and the merge are computed here. The result is a PNG, so the kept
 * pixels are stored without loss.
 * @module @idealize/gen-tools/keep-outside
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'
import type { GenAttachment } from '@idealize/generate'

/** One marked area, as fractions of the picture: its left and top edge, its width and its height. */
export interface PictureArea {
  x: number
  y: number
  w: number
  h: number
}

/** The picture's width and height in pixels. */
export interface PictureSize {
  width: number
  height: number
}

/** A decoded picture: four bytes a pixel, red, green, blue, alpha. */
export interface Raster extends PictureSize {
  data: Uint8Array
}

/** The most areas one call may mark. */
export const MAX_AREAS = 16

/** The longest side, in pixels, of the copies the two pictures are compared at. */
export const COMPARE_SIDE = 384

/** The least difference in one colour channel, out of 255, that counts as a change the person asked for. */
export const CHANGE_FLOOR = 18

/**
 * How far past the found shape the re-made picture can still show, in pixels
 * of the comparison copy: the shape is grown by 2 and its edge fades over 3.
 */
export const EDGE_REACH = 5

/** The file extension `ffmpeg` reads each picture type by. */
const EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
}

/** What the merge needs from the computer; tests replace all three. */
export interface KeepDeps {
  /** The absolute path of `ffmpeg`, or undefined when this computer has none. */
  findFfmpeg(): Promise<string | undefined>
  /** What `ffmpeg -i` prints about one file. */
  describe(program: string, file: string, signal: AbortSignal): Promise<string>
  /** Run `ffmpeg` with these arguments; rejects with its last words when it fails. */
  run(program: string, args: readonly string[], signal: AbortSignal): Promise<void>
}

/**
 * The marked areas one call carries, validated at the model JSON boundary and
 * cut to the picture's edges.
 * @param toolName - the calling tool, for the refusal.
 * @param raw - the `change_only` argument as the model sent it.
 * @returns the areas, or undefined when the call marks none.
 * @throws when the value is not a list of one to {@link MAX_AREAS} areas inside the picture.
 */
export function readAreas(toolName: string, raw: unknown): PictureArea[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_AREAS) {
    throw new Error(`${toolName}: change_only must list 1 to ${String(MAX_AREAS)} areas`)
  }
  return raw.map((entry: unknown, index) => {
    const area = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
    const { x, y, w, h } = area
    const inside = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1
    const sized = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
    if (!inside(x) || !inside(y) || !sized(w) || !sized(h)) {
      throw new Error(`${toolName}: change_only area ${String(index + 1)} needs x and y from 0 up to 1 and w and h above 0, as fractions of the picture`)
    }
    return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) }
  })
}

/**
 * Read a picture's width and height from `ffmpeg -i` output.
 * @param text - what `ffmpeg` printed.
 * @returns the size, or undefined when the output names no picture.
 */
export function pictureSize(text: string): PictureSize | undefined {
  const picture = /Stream #.*Video:.*/.exec(text)?.[0] ?? ''
  const size = /,\s*(\d{1,5})x(\d{1,5})[\s,[]/.exec(`${picture} `)
  return size === null ? undefined : { width: Number(size[1]), height: Number(size[2]) }
}

/**
 * The size the two pictures are compared at: the picture's own shape, its longest side {@link COMPARE_SIDE} at most.
 * @param size - the picture's size.
 * @returns the comparison copy's size.
 */
export function compareSize(size: PictureSize): PictureSize {
  const scale = Math.min(1, COMPARE_SIDE / Math.max(size.width, size.height))
  return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) }
}

/** The four files one `ffmpeg` run writes: both pictures at the original's size, and both at the comparison size. */
export interface PreparedFiles {
  original: string
  remade: string
  originalSmall: string
  remadeSmall: string
}

/**
 * The `ffmpeg` arguments that bring both pictures to RGBA PNGs of one size, with a small copy of each to compare.
 * @param original - the original picture's file.
 * @param remade - the re-made picture's file.
 * @param size - the original's size, which the re-made picture is scaled to.
 * @param outputs - where the four PNGs are written.
 * @returns the argument list.
 */
export function prepareArguments(original: string, remade: string, size: PictureSize, outputs: PreparedFiles): string[] {
  const small = compareSize(size)
  const shrink = `scale=${String(small.width)}:${String(small.height)}:flags=area`
  const graph = [
    '[0:v]format=rgba,split[o][o2]',
    `[o2]${shrink}[os]`,
    `[1:v]scale=${String(size.width)}:${String(size.height)}:flags=lanczos,format=rgba,split[r][r2]`,
    `[r2]${shrink}[rs]`,
  ].join(';')
  const png = (label: string, file: string): string[] => ['-map', `[${label}]`, '-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba', file]
  return [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', original, '-i', remade, '-filter_complex', graph,
    ...png('o', outputs.original), ...png('r', outputs.remade), ...png('os', outputs.originalSmall), ...png('rs', outputs.remadeSmall),
  ]
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * Decode an 8-bit RGBA PNG, the one kind {@link prepareArguments} asks `ffmpeg` for.
 * @param bytes - the file.
 * @returns the pixels.
 * @throws when the file is not a PNG of that kind.
 */
export function decodePng(bytes: Uint8Array): Raster {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (!file.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG file')
  let width = 0
  let height = 0
  const packed: Buffer[] = []
  for (let at = 8; at + 8 <= file.length;) {
    const length = file.readUInt32BE(at)
    const type = file.toString('latin1', at + 4, at + 8)
    const body = file.subarray(at + 8, at + 8 + length)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      if (body[8] !== 8 || body[9] !== 6 || body[12] !== 0) throw new Error('not an 8-bit RGBA PNG')
    }
    if (type === 'IDAT') packed.push(body)
    at += 12 + length
  }
  const raw = inflateSync(Buffer.concat(packed))
  const stride = width * 4
  const data = new Uint8Array(stride * height)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const from = y * (stride + 1) + 1
    const row = y * stride
    for (let x = 0; x < stride; x += 1) {
      // The byte to the left, the byte above, and the byte above-left; 0 past the picture's edge.
      const left = x >= 4 ? (data[row + x - 4] as number) : 0
      const up = y > 0 ? (data[row - stride + x] as number) : 0
      const corner = x >= 4 && y > 0 ? (data[row - stride + x - 4] as number) : 0
      const guess = left + up - corner
      const nearest = Math.abs(guess - left) <= Math.abs(guess - up) && Math.abs(guess - left) <= Math.abs(guess - corner)
        ? left
        : Math.abs(guess - up) <= Math.abs(guess - corner) ? up : corner
      const predicted = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : nearest
      data[row + x] = ((raw[from + x] as number) + predicted) & 0xff
    }
  }
  return { width, height, data }
}

const CRC_TABLE = Int32Array.from({ length: 256 }, (_unused, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value
})

function chunk(type: string, body: Buffer): Buffer {
  const tagged = Buffer.concat([Buffer.from(type, 'latin1'), body])
  let crc = -1
  for (const byte of tagged) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length)
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE((crc ^ -1) >>> 0)
  return Buffer.concat([head, tagged, tail])
}

/**
 * Encode pixels as an 8-bit RGBA PNG.
 * @param raster - the pixels.
 * @returns the file.
 */
export function encodePng(raster: Raster): Buffer {
  const stride = raster.width * 4
  const raw = Buffer.alloc((stride + 1) * raster.height)
  for (let y = 0; y < raster.height; y += 1) {
    raw.set(raster.data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(raster.width, 0)
  header.writeUInt32BE(raster.height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/** The mean of each pixel's square neighbourhood, `radius` pixels to each side, cut at the picture's edges. */
function boxBlur(values: Float32Array, width: number, height: number, radius: number): Float32Array {
  const across = new Float32Array(values.length)
  const out = new Float32Array(values.length)
  for (const [from, to, vertical] of [[values, across, false], [across, out, true]] as const) {
    const lines = vertical ? width : height
    const length = vertical ? height : width
    const step = vertical ? width : 1
    for (let line = 0; line < lines; line += 1) {
      const start = vertical ? line : line * width
      for (let at = 0; at < length; at += 1) {
        const low = Math.max(0, at - radius)
        const high = Math.min(length - 1, at + radius)
        let sum = 0
        for (let near = low; near <= high; near += 1) sum += (from[start + near * step] as number)
        to[start + at * step] = sum / (high - low + 1)
      }
    }
  }
  return out
}

/** What comparing the two pictures found. */
export interface ChangeMask extends PictureSize {
  /** How much of the re-made picture each pixel takes, 0 to 1, at the comparison size. */
  mask: Float32Array
  /** True when the mask follows the shape of what changed; false when it is the marked rectangles. */
  followed: boolean
}

/**
 * Find where the re-made picture's change belongs. Pixels that changed
 * strongly inside a marked area are the start, and the change is followed
 * through every strongly changed pixel touching them, across the areas' edges.
 * "Strongly" is measured against how much the model moved the rest of the
 * picture, so a model that shifts every colour a little does not count as
 * changing everything.
 * @param original - the original picture at the comparison size.
 * @param remade - the re-made picture at the same size.
 * @param areas - the marked areas.
 * @returns the mask, with a soft edge.
 */
export function changeMask(original: Raster, remade: Raster, areas: readonly PictureArea[]): ChangeMask {
  const { width, height } = original
  const count = width * height
  const difference = new Float32Array(count)
  for (let at = 0; at < count; at += 1) {
    const p = at * 4
    difference[at] = Math.max(
      Math.abs((original.data[p] as number) - (remade.data[p] as number)),
      Math.abs((original.data[p + 1] as number) - (remade.data[p + 1] as number)),
      Math.abs((original.data[p + 2] as number) - (remade.data[p + 2] as number)),
    )
  }
  // Averaged over 5 by 5, so a hairline of difference along a shifted edge does not count as a change.
  const smooth = boxBlur(difference, width, height, 2)
  const marked = new Uint8Array(count)
  for (const area of areas) {
    const left = Math.floor(area.x * width)
    const top = Math.floor(area.y * height)
    const right = Math.min(width, Math.max(left + 1, Math.ceil((area.x + area.w) * width)))
    const bottom = Math.min(height, Math.max(top + 1, Math.ceil((area.y + area.h) * height)))
    for (let y = top; y < bottom; y += 1) marked.fill(1, y * width + left, y * width + right)
  }
  // How far the model moved the picture where nobody asked: the middle value outside the marks.
  const elsewhere = Array.from(smooth).filter((_value, at) => marked[at] === 0).sort((a, b) => a - b)
  const drift = elsewhere[elsewhere.length >> 1] ?? 0
  const threshold = Math.max(CHANGE_FLOOR, drift * 3 + 8)

  const taken = new Uint8Array(count)
  const queue: number[] = []
  for (let at = 0; at < count; at += 1) {
    if (marked[at] === 1 && (smooth[at] as number) > threshold) {
      taken[at] = 1
      queue.push(at)
    }
  }
  const started = queue.length
  for (let next = 0; next < queue.length; next += 1) {
    const at = (queue[next] as number)
    const x = at % width
    const y = (at - x) / width
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const nx = x + dx
        const ny = y + dy
        const near = ny * width + nx
        if (nx < 0 || ny < 0 || nx >= width || ny >= height || taken[near] === 1 || (smooth[near] as number) <= threshold) continue
        taken[near] = 1
        queue.push(near)
      }
    }
  }
  // Nothing to follow, or the model re-made most of the picture: keep to the marked rectangles.
  // Every strongly changed pixel inside a mark was a start, so what was reached afterwards lies outside the marks.
  const followed = started > 0 && queue.length - started <= elsewhere.length / 2
  const shape = followed ? taken : marked

  // Grown by 2 pixels so the changed thing's own edge is inside, then faded over 3.
  const grown = new Float32Array(count)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let hit = 0
      for (let ny = Math.max(0, y - 2); ny <= Math.min(height - 1, y + 2) && hit === 0; ny += 1) {
        for (let nx = Math.max(0, x - 2); nx <= Math.min(width - 1, x + 2) && hit === 0; nx += 1) hit = (shape[ny * width + nx] as number)
      }
      grown[y * width + x] = hit
    }
  }
  return { width, height, mask: boxBlur(boxBlur(grown, width, height, 1), width, height, 2), followed }
}

/**
 * Merge the re-made picture into the original through a mask. A pixel the
 * mask leaves at 0 is the original's own, byte for byte, and the original's
 * transparency is kept everywhere.
 * @param original - the original picture.
 * @param remade - the re-made picture at the same size.
 * @param change - the mask, at the comparison size.
 * @returns the merged picture.
 */
export function mergeThrough(original: Raster, remade: Raster, change: ChangeMask): Raster {
  const { width, height } = original
  const data = Uint8Array.from(original.data)
  const sx = change.width / width
  const sy = change.height / height
  for (let y = 0; y < height; y += 1) {
    // The mask is read between its pixels, so its soft edge stays soft at full size.
    const my = Math.min(change.height - 1, Math.max(0, (y + 0.5) * sy - 0.5))
    const y0 = Math.floor(my)
    const y1 = Math.min(change.height - 1, y0 + 1)
    const fy = my - y0
    for (let x = 0; x < width; x += 1) {
      const mx = Math.min(change.width - 1, Math.max(0, (x + 0.5) * sx - 0.5))
      const x0 = Math.floor(mx)
      const x1 = Math.min(change.width - 1, x0 + 1)
      const fx = mx - x0
      const top = (change.mask[y0 * change.width + x0] as number) * (1 - fx) + (change.mask[y0 * change.width + x1] as number) * fx
      const bottom = (change.mask[y1 * change.width + x0] as number) * (1 - fx) + (change.mask[y1 * change.width + x1] as number) * fx
      const share = top * (1 - fy) + bottom * fy
      if (share <= 0) continue
      const p = (y * width + x) * 4
      for (let channel = 0; channel < 3; channel += 1) {
        data[p + channel] = Math.round((original.data[p + channel] as number) * (1 - share) + (remade.data[p + channel] as number) * share)
      }
    }
  }
  return { width, height, data }
}

/**
 * Merge one re-made picture into its original, keeping the change to what the marked areas point at.
 * @param deps - how `ffmpeg` is run.
 * @param program - the `ffmpeg` program.
 * @param toolName - the calling tool, for the refusal.
 * @param original - the picture the person marked.
 * @param remade - the model's re-made picture.
 * @param areas - the marked areas.
 * @param signal - stops the merge.
 * @returns the merged PNG's bytes.
 * @throws when either picture is not a PNG, JPEG or WebP, or `ffmpeg` cannot read them.
 */
export async function keepOutside(
  deps: Pick<KeepDeps, 'describe' | 'run'>, program: string, toolName: string,
  original: GenAttachment, remade: GenAttachment, areas: readonly PictureArea[], signal: AbortSignal,
): Promise<Buffer> {
  const originalType = EXTENSIONS[original.mediaType]
  const remadeType = EXTENSIONS[remade.mediaType]
  if (originalType === undefined || remadeType === undefined) {
    const odd = originalType === undefined ? original.mediaType : remade.mediaType
    throw new Error(`${toolName}: change_only works on PNG, JPEG and WebP pictures, and this one is ${odd}`)
  }
  const folder = await mkdtemp(join(tmpdir(), 'idealize-keep-outside-'))
  try {
    const originalFile = join(folder, `original${originalType}`)
    const remadeFile = join(folder, `remade${remadeType}`)
    const prepared: PreparedFiles = {
      original: join(folder, 'original-full.png'),
      remade: join(folder, 'remade-full.png'),
      originalSmall: join(folder, 'original-small.png'),
      remadeSmall: join(folder, 'remade-small.png'),
    }
    await writeFile(originalFile, Buffer.from(original.data, 'base64'))
    await writeFile(remadeFile, Buffer.from(remade.data, 'base64'))
    const size = pictureSize(await deps.describe(program, originalFile, signal))
    if (size === undefined) throw new Error(`${toolName}: the original picture could not be read, so the change could not be kept to the marked parts`)
    await deps.run(program, prepareArguments(originalFile, remadeFile, size, prepared), signal)
    const change = changeMask(decodePng(await readFile(prepared.originalSmall)), decodePng(await readFile(prepared.remadeSmall)), areas)
    return encodePng(mergeThrough(decodePng(await readFile(prepared.original)), decodePng(await readFile(prepared.remade)), change))
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
