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
 * A model given several notes can act on some and skip one, or put a new thing
 * just beside its mark. The first release dropped both without a word: three
 * notes went in, two changes came back and the chat reported three (JJ, 4 Dec
 * 2026: "only two got actioned"). So a mark with no change inside it now takes
 * the change that sits just beside it, and a mark with no change near it at
 * all is named to the caller, which says so and asks for that note again.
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

/**
 * How far beside a mark a change still belongs to it, as a share of the mark's
 * own width and height on each side. A model asked to add a thing often sets
 * it down next to the box a person drew.
 */
export const BESIDE_REACH = 0.5

/** The fewest strongly changed pixels of the comparison copy that count as a thing set down beside a mark. */
export const BESIDE_LEAST = 12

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
  /**
   * The marks, counted from 0 in the order given, that no strong change was found inside or beside.
   * Empty when the model moved the whole picture too far to tell.
   */
  unchanged: number[]
}

/**
 * Find where the re-made picture's change belongs. Pixels that changed
 * strongly inside a marked area are the start, and the change is followed
 * through every strongly changed pixel touching them, across the areas' edges.
 * "Strongly" is measured against how much the model moved the rest of the
 * picture, so a model that shifts every colour a little does not count as
 * changing everything. A mark with no strong change inside it takes the
 * change just beside it, and is reported when there is none there either.
 * @param original - the original picture at the comparison size.
 * @param remade - the re-made picture at the same size.
 * @param areas - the marked areas.
 * @param carried - for a frame of a clip: the mask of the frame before, whose shape is a start too,
 *   so a thing that moves is followed out of its mark.
 * @returns the mask, with a soft edge.
 */
export function changeMask(original: Raster, remade: Raster, areas: readonly PictureArea[], carried?: Float32Array): ChangeMask {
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
  const boxes = areas.map((area) => {
    const left = Math.floor(area.x * width)
    const top = Math.floor(area.y * height)
    const right = Math.min(width, Math.max(left + 1, Math.ceil((area.x + area.w) * width)))
    const bottom = Math.min(height, Math.max(top + 1, Math.ceil((area.y + area.h) * height)))
    for (let y = top; y < bottom; y += 1) marked.fill(1, y * width + left, y * width + right)
    return { left, top, right, bottom }
  })
  // How far the model moved the picture where nobody asked: the middle value outside the marks.
  const elsewhere = Array.from(smooth).filter((_value, at) => marked[at] === 0).sort((a, b) => a - b)
  const drift = elsewhere[elsewhere.length >> 1] ?? 0
  const threshold = Math.max(CHANGE_FLOOR, drift * 3 + 8)

  const taken = new Uint8Array(count)
  const queue: number[] = []
  /** Take every strongly changed pixel inside a box, and say how many there were. */
  const start = (left: number, top: number, right: number, bottom: number): number => {
    const before = queue.length
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const at = y * width + x
        if (taken[at] === 1 || (smooth[at] as number) <= threshold) continue
        taken[at] = 1
        queue.push(at)
      }
    }
    return queue.length - before
  }
  /** Follow the change through every strongly changed pixel touching one already taken. */
  const follow = (from: number): void => {
    for (let next = from; next < queue.length; next += 1) {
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
  }
  const found = boxes.map(box => start(box.left, box.top, box.right, box.bottom) > 0)
  if (carried !== undefined) {
    let began = false
    for (let at = 0; at < count; at += 1) {
      if ((carried[at] as number) < 0.5 || taken[at] === 1 || (smooth[at] as number) <= threshold) continue
      taken[at] = 1
      queue.push(at)
      began = true
    }
    // The thing has left every mark and is still changing where it went: no mark is called unchanged.
    if (began) found.fill(true)
  }
  follow(0)
  // A mark the first pass reached from a neighbouring mark has its change already.
  const unchanged: number[] = []
  boxes.forEach((box, index) => {
    if (found[index] === true) return
    // The model may have set the thing down beside the box: look half the box's size past each edge.
    const padX = Math.ceil((box.right - box.left) * BESIDE_REACH)
    const padY = Math.ceil((box.bottom - box.top) * BESIDE_REACH)
    const from = queue.length
    start(Math.max(0, box.left - padX), Math.max(0, box.top - padY), Math.min(width, box.right + padX), Math.min(height, box.bottom + padY))
    follow(from)
    if (queue.length - from >= BESIDE_LEAST) return
    // Too little to be a thing: give it back and report the mark.
    for (const at of queue.splice(from)) taken[at] = 0
    // A model that moved the whole picture this far hides whether the note was made, so nothing is claimed.
    if (drift < CHANGE_FLOOR) unchanged.push(index)
  })
  // Nothing to follow, or the model re-made most of the picture: keep to the marked rectangles.
  let outside = 0
  for (const at of queue) outside += marked[at] === 0 ? 1 : 0
  const followed = queue.length > 0 && outside <= elsewhere.length / 2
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
  return { width, height, mask: boxBlur(boxBlur(grown, width, height, 1), width, height, 2), followed, unchanged }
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

/** The width, in pixels, of each of the two pictures in one row of the check sheet. */
export const CHECK_TILE = 320

/** The most rows one check sheet holds. */
export const CHECK_ROWS = 6

/** The gap, in pixels, between the sheet's pictures. */
const CHECK_GAP = 8

/**
 * Draw the sheet the chat's model checks the result on: one row for each
 * mark, the original on the left and the result on the right, each showing the
 * mark with half its width and height again around it. Counting changed
 * pixels cannot tell a robot from a smudge, so a model that sees pictures
 * judges each note against its row (JJ, 4 Dec 2026: "use the studio model
 * … to check the output and if its not right, then say that and go fix it").
 * @param original - the picture the person marked.
 * @param merged - the result, at the same size.
 * @param areas - the marks, in the order of the notes.
 * @returns the sheet, on white.
 */
export function checkSheet(original: Raster, merged: Raster, areas: readonly PictureArea[]): Raster {
  const rows = areas.slice(0, CHECK_ROWS).map((area) => {
    const left = Math.max(0, Math.floor((area.x - area.w * BESIDE_REACH) * original.width))
    const top = Math.max(0, Math.floor((area.y - area.h * BESIDE_REACH) * original.height))
    const right = Math.min(original.width, Math.max(left + 1, Math.ceil((area.x + area.w * (1 + BESIDE_REACH)) * original.width)))
    const bottom = Math.min(original.height, Math.max(top + 1, Math.ceil((area.y + area.h * (1 + BESIDE_REACH)) * original.height)))
    const height = Math.max(1, Math.min(CHECK_TILE * 2, Math.round(CHECK_TILE * (bottom - top) / (right - left))))
    return { left, top, right, bottom, height }
  })
  const width = CHECK_TILE * 2 + CHECK_GAP * 3
  const height = rows.reduce((sum, row) => sum + row.height + CHECK_GAP, CHECK_GAP)
  const data = new Uint8Array(width * height * 4).fill(255)
  let down = CHECK_GAP
  for (const row of rows) {
    const stepX = (row.right - row.left) / CHECK_TILE
    const stepY = (row.bottom - row.top) / row.height
    for (const [source, across] of [[original, CHECK_GAP], [merged, CHECK_GAP * 2 + CHECK_TILE]] as const) {
      for (let y = 0; y < row.height; y += 1) {
        const fromY = Math.min(row.bottom - 1, row.top + Math.floor((y + 0.5) * stepY))
        for (let x = 0; x < CHECK_TILE; x += 1) {
          const fromX = Math.min(row.right - 1, row.left + Math.floor((x + 0.5) * stepX))
          const from = (fromY * source.width + fromX) * 4
          const to = ((down + y) * width + across + x) * 4
          data[to] = (source.data[from] as number)
          data[to + 1] = (source.data[from + 1] as number)
          data[to + 2] = (source.data[from + 2] as number)
        }
      }
    }
    down += row.height + CHECK_GAP
  }
  return { width, height, data }
}

/**
 * What the chat's model is told beside a check sheet.
 * @param total - how many marks the call carried.
 * @returns the instruction.
 */
export function checkGuide(total: number): string {
  const shown = Math.min(total, CHECK_ROWS)
  const rows = shown === 1 ? 'one row for the marked area' : `one row for each of ${total > shown ? 'the first ' : 'the '}${String(shown)} marked areas, in the order of the notes`
  return `Check this result before you report it. The next picture has ${rows}: the original on the left, the result on the right. `
    + 'Compare every row with its note. Where a note was not made, or was made wrongly, call again with `reference_image` set to this result\'s artefact id, '
    + '`change_only` holding only that area, and a prompt for that change alone, then check again. Try a note twice more at most. '
    + 'Then tell the person which notes were made and which were not. Never report a note as made unless its row shows it.'
}

/** One merged picture. */
export interface KeptPicture {
  /** The merged PNG's bytes. */
  data: Buffer
  /** The before-and-after sheet for a model that sees pictures to check the result on, as a PNG. */
  sheet: Buffer
  /** The marks, counted from 0 in the order given, that came back with no change inside or beside them. */
  unchanged: number[]
}

/**
 * Tell the calling model which marks came back unchanged, so it neither
 * reports them as made nor leaves them undone.
 * @param unchanged - the marks with no change, counted from 0.
 * @param total - how many marks the call carried.
 * @returns the sentence for the tool result, or undefined when every mark changed.
 */
export function unchangedNotice(unchanged: readonly number[], total: number): string | undefined {
  if (unchanged.length === 0) return undefined
  const names = unchanged.map(index => String(index + 1)).join(' and ')
  const which = unchanged.length === 1 ? `Area ${names} of ${String(total)} came back` : `Areas ${names} of ${String(total)} came back`
  return `${which} with no visible change, so the model skipped ${unchanged.length === 1 ? 'that note' : 'those notes'} unless a faint change was asked for. `
    + 'Do not tell the person it was made. Call again with `reference_image` set to this result\'s artefact id, '
    + `\`change_only\` holding only ${unchanged.length === 1 ? 'that area' : 'those areas'}, and a prompt for ${unchanged.length === 1 ? 'that change' : 'those changes'} alone. `
    + 'If it comes back unchanged again, tell the person which note was not made.'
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
 * @returns the merged PNG's bytes, and the marks that came back with no change.
 * @throws when either picture is not a PNG, JPEG or WebP, or `ffmpeg` cannot read them.
 */
export async function keepOutside(
  deps: Pick<KeepDeps, 'describe' | 'run'>, program: string, toolName: string,
  original: GenAttachment, remade: GenAttachment, areas: readonly PictureArea[], signal: AbortSignal,
): Promise<KeptPicture> {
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
    const whole = decodePng(await readFile(prepared.original))
    const merged = mergeThrough(whole, decodePng(await readFile(prepared.remade)), change)
    return { data: encodePng(merged), sheet: encodePng(checkSheet(whole, merged, areas)), unchanged: change.unchanged }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
