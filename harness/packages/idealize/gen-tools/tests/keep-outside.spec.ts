/**
 * What keeps a re-made picture's change to the things a person pointed at: the
 * areas a call may carry, the files `ffmpeg` is asked to prepare, the PNG
 * reading and writing, the mask that follows the shape of what changed, the
 * merge through it, and the files the whole step reads and removes.
 */
import { stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  BESIDE_LEAST, CHECK_ROWS, CHECK_TILE, checkGuide, checkSheet,
  changeMask, compareSize, COMPARE_SIDE, decodePng, EDGE_REACH, encodePng, keepOutside, MAX_AREAS, mergeThrough, unchangedNotice,
  pictureSize, prepareArguments, readAreas,
} from '../src/keep-outside.ts'
import type { Raster } from '../src/keep-outside.ts'

const png = (text: string) => ({ mediaType: 'image/png', data: Buffer.from(text).toString('base64') })
const signal = new AbortController().signal

type Colour = readonly [number, number, number]

/** A picture of one colour, changed pixel by pixel by `paint` when given. */
function picture(width: number, height: number, colour: Colour, paint?: (x: number, y: number) => Colour | undefined, alpha = 255): Raster {
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint?.(x, y) ?? colour
      data.set([r, g, b, alpha], (y * width + x) * 4)
    }
  }
  return { width, height, data }
}

const inDisc = (cx: number, cy: number, radius: number) => (x: number, y: number): boolean => Math.hypot(x - cx, y - cy) <= radius
const at = (width: number, x: number, y: number): number => y * width + x

describe('the marked areas of a call', () => {
  it('reads none when the call marks none', () => {
    expect(readAreas('generate_image', undefined)).toBeUndefined()
    expect(readAreas('generate_image', null)).toBeUndefined()
  })

  it('refuses anything but a list of 1 to 16 areas', () => {
    expect(() => readAreas('generate_image', 'left')).toThrow('generate_image: change_only must list 1 to 16 areas')
    expect(() => readAreas('generate_image', [])).toThrow('must list 1 to 16 areas')
    expect(() => readAreas('generate_image', Array.from({ length: MAX_AREAS + 1 }, () => ({ x: 0, y: 0, w: 0.1, h: 0.1 })))).toThrow('must list 1 to 16 areas')
  })

  it('refuses an area outside the picture or without a size, naming which', () => {
    const good = { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }
    for (const bad of ['area', null, { ...good, x: 1 }, { ...good, y: -0.1 }, { ...good, w: 0 }, { ...good, h: Number.NaN }, { ...good, x: '0.1' }, { ...good, h: '1' }]) {
      expect(() => readAreas('generate_image', [good, bad])).toThrow('change_only area 2 needs x and y from 0 up to 1 and w and h above 0')
    }
  })

  it('cuts an area to the picture\'s edges', () => {
    expect(readAreas('generate_image', [{ x: 0.8, y: 0.5, w: 0.5, h: 0.25 }, { x: 0, y: 0.9, w: 1, h: 3 }])).toEqual([
      { x: 0.8, y: 0.5, w: 1 - 0.8, h: 0.25 },
      { x: 0, y: 0.9, w: 1, h: 1 - 0.9 },
    ])
  })
})

describe('what ffmpeg is asked for', () => {
  it('reads the size from the picture stream', () => {
    expect(pictureSize('Input #0, image2\n  Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 1920x1080 [SAR 1:1 DAR 16:9], 25 fps')).toEqual({ width: 1920, height: 1080 })
    expect(pictureSize('  Stream #0:0: Video: png, rgba(pc), 64x48')).toEqual({ width: 64, height: 48 })
    expect(pictureSize('remade.png: Invalid data found when processing input')).toBeUndefined()
  })

  it('compares at the picture\'s own shape, never larger than the picture', () => {
    expect(compareSize({ width: 1920, height: 1080 })).toEqual({ width: COMPARE_SIDE, height: 216 })
    expect(compareSize({ width: 64, height: 48 })).toEqual({ width: 64, height: 48 })
    expect(compareSize({ width: 4000, height: 2 })).toEqual({ width: COMPARE_SIDE, height: 1 })
  })

  it('brings both pictures to RGBA PNGs at the original\'s size, with a small copy of each', () => {
    const args = prepareArguments('/w/original.jpg', '/w/remade.webp', { width: 1920, height: 1080 }, {
      original: '/w/o.png', remade: '/w/r.png', originalSmall: '/w/os.png', remadeSmall: '/w/rs.png',
    })
    expect(args.slice(0, 8)).toEqual(['-y', '-hide_banner', '-loglevel', 'error', '-i', '/w/original.jpg', '-i', '/w/remade.webp'])
    const graph = args[args.indexOf('-filter_complex') + 1]!
    expect(graph).toBe('[0:v]format=rgba,split[o][o2];[o2]scale=384:216:flags=area[os];[1:v]scale=1920:1080:flags=lanczos,format=rgba,split[r][r2];[r2]scale=384:216:flags=area[rs]')
    expect(args.slice(-36)).toEqual([
      '-map', '[o]', '-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba', '/w/o.png',
      '-map', '[r]', '-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba', '/w/r.png',
      '-map', '[os]', '-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba', '/w/os.png',
      '-map', '[rs]', '-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba', '/w/rs.png',
    ])
  })
})

/** A PNG whose rows use the given filters in turn, with a text chunk before the pixels, as an encoder may write it. */
function filteredPng(raster: Raster, filters: readonly number[], colourType = 6): Buffer {
  const stride = raster.width * 4
  const raw = Buffer.alloc((stride + 1) * raster.height)
  for (let y = 0; y < raster.height; y += 1) {
    const filter = filters[y % filters.length]!
    raw[y * (stride + 1)] = filter
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? raster.data[y * stride + x - 4]! : 0
      const up = y > 0 ? raster.data[(y - 1) * stride + x]! : 0
      const corner = x >= 4 && y > 0 ? raster.data[(y - 1) * stride + x - 4]! : 0
      const guess = left + up - corner
      const distances = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)]
      const nearest = distances[0]! <= distances[1]! && distances[0]! <= distances[2]! ? left : distances[1]! <= distances[2]! ? up : corner
      const predicted = [0, left, up, (left + up) >> 1, nearest][filter]!
      raw[y * (stride + 1) + 1 + x] = (raster.data[y * stride + x]! - predicted) & 0xff
    }
  }
  const part = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(body.length)
    return Buffer.concat([head, Buffer.from(type, 'latin1'), body, Buffer.alloc(4)])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(raster.width, 0)
  header.writeUInt32BE(raster.height, 4)
  header[8] = 8
  header[9] = colourType
  const packed = deflateSync(raw)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    part('IHDR', header), part('tEXt', Buffer.from('Software\0proof')),
    // The pixels arrive in two pieces, as a large picture's do.
    part('IDAT', packed.subarray(0, 9)), part('IDAT', packed.subarray(9)), part('IEND', Buffer.alloc(0)),
  ])
}

describe('reading and writing a PNG', () => {
  // Uneven values, so each row filter predicts from the left, from above and from the corner somewhere.
  const noisy = picture(9, 7, [0, 0, 0], (x, y) => [(x * 53 + y * 101) % 256, (x * x * 17 + y * 29) % 256, (x * 7 + y * y * 61) % 256], 200)

  it('writes a picture it reads back unchanged', () => {
    const read = decodePng(encodePng(noisy))
    expect(read.width).toBe(9)
    expect(read.height).toBe(7)
    expect(Buffer.from(read.data).equals(Buffer.from(noisy.data))).toBe(true)
  })

  it('reads every row filter an encoder may choose', () => {
    for (const filters of [[0], [1], [2], [3], [4], [4, 3, 2, 1, 0]]) {
      expect(Buffer.from(decodePng(filteredPng(noisy, filters)).data).equals(Buffer.from(noisy.data))).toBe(true)
    }
  })

  it('refuses a file that is not an 8-bit RGBA PNG', () => {
    expect(() => decodePng(Buffer.from('JPEGBYTES-not-a-png'))).toThrow('not a PNG file')
    expect(() => decodePng(filteredPng(noisy, [0], 2))).toThrow('not an 8-bit RGBA PNG')
  })
})

describe('finding where the change belongs', () => {
  const grey: readonly [number, number, number] = [120, 120, 120]
  const original = picture(96, 72, grey)

  it('follows the changed thing past the mark\'s edges, and leaves other changes out', () => {
    // The model turned a disc pink, shifted every other colour a little, and also changed a spot nobody pointed at.
    const disc = inDisc(30, 30, 20)
    const spot = inDisc(82, 60, 5)
    const remade = picture(96, 72, [123, 122, 121], (x, y) => disc(x, y) || spot(x, y) ? [230, 90, 160] : undefined)
    // The mark is a small square in the middle of the disc.
    const found = changeMask(original, remade, [{ x: 0.26, y: 0.36, w: 0.1, h: 0.12 }])
    expect(found.followed).toBe(true)
    expect(found.mask[at(96, 30, 30)]).toBe(1)
    // Well outside the mark and still inside the disc.
    expect(found.mask[at(96, 46, 30)]).toBe(1)
    expect(found.mask[at(96, 30, 13)]).toBe(1)
    // Past the disc by more than the soft edge: the original's.
    expect(found.mask[at(96, 30 + 20 + EDGE_REACH + 3, 30)]).toBe(0)
    expect(found.mask[at(96, 82, 60)]).toBe(0)
    expect(found.mask[at(96, 90, 5)]).toBe(0)
  })

  it('keeps the original inside a mark where the thing was not', () => {
    // The mark is far larger than the changed thing: its corners take nothing.
    const disc = inDisc(48, 36, 8)
    const remade = picture(96, 72, grey, (x, y) => disc(x, y) ? [20, 200, 220] : undefined)
    const found = changeMask(original, remade, [{ x: 0.2, y: 0.1, w: 0.6, h: 0.8 }])
    expect(found.followed).toBe(true)
    expect(found.mask[at(96, 48, 36)]).toBe(1)
    expect(found.mask[at(96, 22, 10)]).toBe(0)
    expect(found.mask[at(96, 74, 62)]).toBe(0)
  })

  it('keeps to the marked rectangle when nothing changed strongly inside it', () => {
    const remade = picture(96, 72, [124, 121, 119])
    const found = changeMask(original, remade, [{ x: 0.25, y: 0.25, w: 0.5, h: 0.5 }])
    expect(found.followed).toBe(false)
    expect(found.mask[at(96, 48, 36)]).toBe(1)
    expect(found.mask[at(96, 24 - EDGE_REACH - 2, 36)]).toBe(0)
    expect(found.mask[at(96, 5, 5)]).toBe(0)
  })

  it('keeps to the marked rectangle when the model re-made most of the picture', () => {
    // Every pixel moved a little and three quarters of the picture changed outright, starting inside the mark.
    const remade = picture(96, 72, [122, 118, 121], x => x < 72 ? [30, 60, 200] : undefined)
    const found = changeMask(original, remade, [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }])
    expect(found.followed).toBe(false)
    expect(found.mask[at(96, 19, 14)]).toBe(1)
    expect(found.mask[at(96, 60, 60)]).toBe(0)
  })

  it('follows a change when the whole picture is marked, and marks one pixel for a sliver of an area', () => {
    const disc = inDisc(48, 36, 10)
    const remade = picture(96, 72, grey, (x, y) => disc(x, y) ? [250, 250, 20] : undefined)
    const whole = changeMask(original, remade, [{ x: 0, y: 0, w: 1, h: 1 }])
    expect(whole.followed).toBe(true)
    expect(whole.mask[at(96, 48, 36)]).toBe(1)
    expect(whole.mask[at(96, 5, 5)]).toBe(0)
    const sliver = changeMask(original, picture(96, 72, grey), [{ x: 0.5, y: 0.5, w: 0.0001, h: 0.0001 }])
    expect(sliver.followed).toBe(false)
    expect(sliver.mask[at(96, 48, 36)]).toBeGreaterThan(0)
  })

  it('names the mark the model skipped, and keeps the changes it did make', () => {
    // Three notes, as on the meadow of 4 Dec: the model drew two things and left the third mark as it was.
    const birds = inDisc(48, 12, 5)
    const rabbits = inDisc(76, 44, 6)
    const remade = picture(96, 72, [122, 121, 120], (x, y) => birds(x, y) || rabbits(x, y) ? [240, 240, 250] : undefined)
    const marks = [{ x: 0.4, y: 0.08, w: 0.18, h: 0.3 }, { x: 0.7, y: 0.45, w: 0.18, h: 0.3 }, { x: 0.11, y: 0.45, w: 0.18, h: 0.3 }]
    const found = changeMask(original, remade, marks)
    expect(found.followed).toBe(true)
    expect(found.unchanged).toEqual([2])
    expect(found.mask[at(96, 48, 12)]).toBe(1)
    expect(found.mask[at(96, 76, 44)]).toBe(1)
    expect(found.mask[at(96, 19, 43)]).toBe(0)
    // Nothing strong anywhere: every mark is named, and the rectangles are still used.
    const none = changeMask(original, picture(96, 72, [124, 121, 119]), marks)
    expect(none.followed).toBe(false)
    expect(none.unchanged).toEqual([0, 1, 2])
    // A model that repainted everything hides whether a note was made: nothing is claimed.
    expect(changeMask(original, picture(96, 72, [30, 60, 200]), marks).unchanged).toEqual([])
  })

  it('takes a thing the model set down just beside its mark, and not one far from it', () => {
    // The robot was drawn right of its box; a second thing far away belongs to nobody.
    const robot = inDisc(36, 44, 4)
    const stray = inDisc(84, 10, 4)
    const remade = picture(96, 72, grey, (x, y) => robot(x, y) || stray(x, y) ? [200, 60, 60] : undefined)
    const mark = { x: 0.11, y: 0.45, w: 0.18, h: 0.3 }
    const found = changeMask(original, remade, [mark])
    expect(found.followed).toBe(true)
    expect(found.unchanged).toEqual([])
    expect(found.mask[at(96, 36, 44)]).toBe(1)
    expect(found.mask[at(96, 84, 10)]).toBe(0)
    // A speck beside the mark is not a thing: it is given back and the mark is named.
    const speck = changeMask(original, picture(96, 72, grey, (x, y) => x === 33 && y === 44 ? [255, 0, 0] : undefined), [mark])
    expect(BESIDE_LEAST).toBeGreaterThan(1)
    expect(speck.unchanged).toEqual([0])
    expect(speck.mask[at(96, 33, 44)]).toBe(0)
    expect(speck.mask[at(96, 19, 43)]).toBeGreaterThan(0)
  })

  it('lays each mark out before and after for a model to check', () => {
    // The left half of the original is red and the right half blue; the result turned the right half green.
    const before = picture(200, 100, [200, 0, 0], x => x >= 100 ? [0, 0, 200] : undefined)
    const after = picture(200, 100, [200, 0, 0], x => x >= 100 ? [0, 200, 0] : undefined)
    const sheet = checkSheet(before, after, [{ x: 0.6, y: 0.25, w: 0.2, h: 0.5 }, { x: 0, y: 0, w: 0.2, h: 0.2 }])
    expect(sheet.width).toBe(CHECK_TILE * 2 + 24)
    // First row: the mark with half its size around it is 80 by 100 of the picture, so the tile is 320 by 400.
    const pixel = (x: number, y: number): number[] => {
      const from = (y * sheet.width + x) * 4
      return Array.from(sheet.data.subarray(from, from + 4))
    }
    expect(pixel(2, 2)).toEqual([255, 255, 255, 255])
    expect(pixel(8 + 160, 8 + 200)).toEqual([0, 0, 200, 255])
    expect(pixel(16 + CHECK_TILE + 160, 8 + 200)).toEqual([0, 200, 0, 255])
    // Second row, cut at the picture's corner: 60 by 30 of the picture, both sides the original's red.
    expect(Math.abs(sheet.height - (8 + 400 + 8 + 160 + 8))).toBeLessThan(6)
    expect(pixel(8 + 10, 416 + 10)).toEqual([200, 0, 0, 255])
    expect(pixel(16 + CHECK_TILE + 10, 416 + 10)).toEqual([200, 0, 0, 255])
    // More marks than rows: the first rows are drawn and the guide says so.
    const many = Array.from({ length: CHECK_ROWS + 2 }, () => ({ x: 0.4, y: 0.4, w: 0.1, h: 0.2 }))
    const tall = checkSheet(before, after, many)
    expect((tall.height - 8) % CHECK_ROWS).toBe(0)
    expect(tall.height).toBeLessThan(8 + (CHECK_ROWS + 1) * 320)
    expect(checkGuide(CHECK_ROWS + 2)).toContain(`one row for each of the first ${String(CHECK_ROWS)} marked areas`)
    expect(checkGuide(3)).toContain('one row for each of the 3 marked areas, in the order of the notes')
    expect(checkGuide(1)).toContain('one row for the marked area')
  })

  it('words the skipped marks for the calling model', () => {
    expect(unchangedNotice([], 3)).toBeUndefined()
    expect(unchangedNotice([2], 3)).toContain('Area 3 of 3 came back with no visible change')
    expect(unchangedNotice([2], 3)).toContain('Do not tell the person it was made')
    expect(unchangedNotice([0, 2], 3)).toContain('Areas 1 and 3 of 3 came back')
    expect(unchangedNotice([0, 2], 3)).toContain('only those areas')
  })
})

describe('the merge', () => {
  it('takes the re-made colours where the mask says, and the original everywhere else, transparency included', () => {
    const original = picture(8, 8, [10, 20, 30], undefined, 128)
    const remade = picture(8, 8, [210, 220, 230])
    // The mask is half the picture's size: its left half takes the change.
    const mask = Float32Array.from({ length: 16 }, (_unused, index) => index % 4 < 2 ? 1 : 0)
    const merged = mergeThrough(original, remade, { width: 4, height: 4, mask, followed: true, unchanged: [] })
    expect(Array.from(merged.data.subarray(0, 4))).toEqual([210, 220, 230, 128])
    expect(Array.from(merged.data.subarray(7 * 4, 8 * 4))).toEqual([10, 20, 30, 128])
    // Between the two the edge is a blend, read between the mask's pixels.
    const middle = merged.data[4 * 4]!
    expect(middle).toBeGreaterThan(10)
    expect(middle).toBeLessThan(210)
    expect(original.data[0]).toBe(10)
  })
})

describe('the whole step', () => {
  /** Stands in for ffmpeg: writes the four PNGs the arguments name. */
  const prepare = (original: Raster, remade: Raster) => async (_program: string, args: readonly string[]): Promise<void> => {
    const [full, remadeFull, small, remadeSmall] = args.filter(arg => arg.endsWith('-full.png') || arg.endsWith('-small.png'))
    await writeFile(full!, encodePng(original))
    await writeFile(remadeFull!, encodePng(remade))
    await writeFile(small!, encodePng(original))
    await writeFile(remadeSmall!, encodePng(remade))
  }

  it('writes both pictures, has ffmpeg prepare them, merges, and removes its files', async () => {
    const original = picture(40, 20, [120, 120, 120])
    const disc = inDisc(10, 10, 6)
    const remade = picture(40, 20, [121, 121, 121], (x, y) => disc(x, y) ? [240, 80, 150] : undefined)
    const runs: (readonly string[])[] = []
    const described: string[] = []
    const merged = await keepOutside({
      describe: async (_program, file) => {
        described.push(file)
        return '  Stream #0:0: Video: mjpeg, yuvj420p(pc), 40x20 [SAR 1:1 DAR 2:1]'
      },
      run: async (program, args) => {
        runs.push(args)
        await prepare(original, remade)(program, args)
      },
    }, '/opt/tools/ffmpeg', 'generate_image', { mediaType: 'image/jpeg', data: Buffer.from('ORIGINAL').toString('base64') }, { mediaType: 'image/webp', data: Buffer.from('REMADE').toString('base64') }, [{ x: 0.2, y: 0.4, w: 0.1, h: 0.2 }], signal)
    expect(described[0]).toMatch(/original\.jpg$/)
    const folder = dirname(described[0]!)
    expect(runs[0]).toEqual(prepareArguments(described[0]!, `${folder}/remade.webp`, { width: 40, height: 20 }, {
      original: `${folder}/original-full.png`, remade: `${folder}/remade-full.png`, originalSmall: `${folder}/original-small.png`, remadeSmall: `${folder}/remade-small.png`,
    }))
    expect(merged.unchanged).toEqual([])
    expect(decodePng(merged.sheet).width).toBe(CHECK_TILE * 2 + 24)
    const result = decodePng(merged.data)
    expect(Array.from(result.data.subarray(at(40, 10, 10) * 4, at(40, 10, 10) * 4 + 3))).toEqual([240, 80, 150])
    // Away from the disc the original is untouched, the model's small shift left out.
    expect(Array.from(result.data.subarray(at(40, 34, 10) * 4, at(40, 34, 10) * 4 + 3))).toEqual([120, 120, 120])
    await expect(stat(folder)).rejects.toThrow()
  })

  it('refuses a picture type ffmpeg is not asked to read, and an original it cannot read', async () => {
    const deps = { describe: () => Promise.resolve('Invalid data'), run: () => Promise.resolve() }
    const area = [{ x: 0, y: 0, w: 0.5, h: 0.5 }]
    await expect(keepOutside(deps, 'ffmpeg', 'generate_image', { mediaType: 'image/gif', data: '' }, png('b'), area, signal))
      .rejects.toThrow('generate_image: change_only works on PNG, JPEG and WebP pictures, and this one is image/gif')
    await expect(keepOutside(deps, 'ffmpeg', 'generate_image', png('a'), { mediaType: 'image/avif', data: '' }, area, signal))
      .rejects.toThrow('this one is image/avif')
    await expect(keepOutside(deps, 'ffmpeg', 'generate_image', png('a'), png('b'), area, signal))
      .rejects.toThrow('the original picture could not be read')
  })
})
