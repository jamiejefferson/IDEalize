/**
 * The parts of `edit_video` that need no running app: what `ffmpeg` says about
 * a clip, the sections a call may carry, the piece a model is sent, where a
 * join falls, the order models are tried in, and the arguments that cut a
 * piece, write frames to compare and put a re-made section back. The tool
 * itself runs over the real composition in `gen-tools.spec.ts`.
 */
import { describe, expect, it } from 'vitest'
import {
  CLIP_FADE_S, clipFacts, clipModelRank, compareArguments, cutArguments, frameMasks, joinClipArguments, joinFrames,
  CHECK_FRAME_WIDTH, checkMoments, clipCheckGuide, clipSheet, frameArguments, heldFrameArguments, heldMoments,
  MAX_CLIP_SECTIONS, MIN_SENT_S, readClipSections, sentSpan,
} from '../src/edit-video.ts'
import { decodePng, encodePng } from '../src/keep-outside.ts'

const facts = { duration: 8, width: 1920, height: 1080, fps: 24 }
const graphOf = (args: readonly string[]): string[] => (args[args.indexOf('-filter_complex') + 1] ?? '').split(';')
const new0 = 'setpts=1.000000*(PTS-STARTPTS),fps=24'

describe('what ffmpeg says about a clip', () => {
  it('reads the length, the frame size and the frame rate', () => {
    expect(clipFacts('  Duration: 00:00:08.00, start: 0.000000\n  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080, 3756 kb/s, 24 fps, 24 tbr')).toEqual(facts)
  })

  it('assumes 30 frames a second when the rate cannot be read, and reads nothing from a file with no picture', () => {
    expect(clipFacts('  Duration: 00:00:04.00\n  Stream #0:0: Video: vp9, yuv420p, 640x360, 1k tbn')).toEqual({ duration: 4, width: 640, height: 360, fps: 30 })
    expect(clipFacts('  Duration: 00:00:04.00\n  Stream #0:0: Video: vp9, yuv420p, 640x360, 0 fps')).toMatchObject({ fps: 30 })
    expect(clipFacts('  Duration: 00:00:10.00\n  Stream #0:0: Audio: aac, 44100 Hz, stereo')).toBeUndefined()
    expect(clipFacts('notes.txt: Invalid data found when processing input')).toBeUndefined()
  })
})

describe('the sections of a call', () => {
  const good = { start: 2, end: 4, prompt: 'make the jacket red' }

  it('keeps the order given, trims each prompt, cuts a section to the clip\'s length and keeps the place a note points at', () => {
    expect(readClipSections([{ start: 6, end: 30, prompt: '  the light fades  ' }, { ...good, area: { x: 0.4, y: 0.3, w: 0.2, h: 0.3 } }, { ...good, area: null }], 8)).toEqual([
      { start: 6, end: 8, prompt: 'the light fades' }, { ...good, area: { x: 0.4, y: 0.3, w: 0.2, h: 0.3 } }, good,
    ])
  })

  it('refuses anything but a list of 1 to 4 sections', () => {
    expect(() => readClipSections('the middle', 8)).toThrow('edit_video: change_only must list 1 to 4 sections')
    expect(() => readClipSections([], 8)).toThrow('must list 1 to 4 sections')
    expect(() => readClipSections(Array.from({ length: MAX_CLIP_SECTIONS + 1 }, () => good), 8)).toThrow('must list 1 to 4 sections')
  })

  it('refuses a section without its times, its prompt or enough of the clip, and one too long to send', () => {
    expect(() => readClipSections(['the middle'], 8)).toThrow('change_only section 1 needs start and end in seconds')
    expect(() => readClipSections([good, { ...good, start: '2' }], 8)).toThrow('change_only section 2 needs start and end')
    expect(() => readClipSections([{ ...good, end: Number.NaN }], 8)).toThrow('needs start and end')
    expect(() => readClipSections([{ ...good, start: Number.POSITIVE_INFINITY }], 8)).toThrow('needs start and end')
    expect(() => readClipSections([{ ...good, start: -1 }], 8)).toThrow('with start at 0 or later')
    expect(() => readClipSections([{ ...good, end: '4' }], 8)).toThrow('needs start and end')
    expect(() => readClipSections([{ ...good, prompt: '  ' }], 8)).toThrow('needs its own prompt')
    expect(() => readClipSections([{ start: 2, end: 4 }], 8)).toThrow('needs its own prompt')
    expect(() => readClipSections([{ ...good, start: 7.9, end: 9 }], 8)).toThrow('must cover at least 0.4 s of the clip, which is 8.00 s long')
    expect(() => readClipSections([{ ...good, start: 1, end: 12 }], 30)).toThrow('is 11.0 s long, and one section can be at most 10 s')
    expect(() => readClipSections([{ ...good, area: { x: 2, y: 0, w: 1, h: 1 } }], 8)).toThrow('edit_video')
  })
})

describe('the piece a model is sent', () => {
  it('is the section, widened to the shortest clip the models take and kept inside the clip', () => {
    expect(sentSpan({ start: 3, end: 5 }, 8)).toEqual({ start: 4 - MIN_SENT_S / 2, end: 4 + MIN_SENT_S / 2 })
    expect(sentSpan({ start: 1, end: 7 }, 8)).toEqual({ start: 1, end: 7 })
    expect(sentSpan({ start: 0, end: 1 }, 8)).toEqual({ start: 0, end: MIN_SENT_S })
    expect(sentSpan({ start: 7, end: 8 }, 8)).toEqual({ start: 8 - MIN_SENT_S, end: 8 })
    // A clip shorter than that is sent whole.
    expect(sentSpan({ start: 0.5, end: 1.5 }, 2)).toEqual({ start: 0, end: 2 })
  })

  it('is cut without its sound, and grown when its frames are smaller than the models take', () => {
    const args = cutArguments('/p/in.mp4', { start: 2.4, end: 5.6 }, facts, '/t/piece.mp4')
    expect(args.slice(0, 10)).toEqual(['-y', '-hide_banner', '-loglevel', 'error', '-ss', '2.4000', '-t', '3.2000', '-i', '/p/in.mp4'])
    expect(args).toContain('-an')
    const scaleOf = (cut: readonly string[]): string | undefined => cut[cut.indexOf('-vf') + 1]
    expect(scaleOf(args)).toBe('scale=1920:1080:flags=lanczos,format=yuv420p')
    expect(args.slice(-9)).toEqual(['-c:v', 'h264_videotoolbox', '-q:v', '62', '-allow_sw', '1', '-movflags', '+faststart', '/t/piece.mp4'])
    expect(scaleOf(cutArguments('in', { start: 0, end: 3 }, { width: 640, height: 360 }, 'out'))).toBe('scale=1280:720:flags=lanczos,format=yuv420p')
    expect(scaleOf(cutArguments('in', { start: 0, end: 3 }, { width: 405, height: 721 }, 'out'))).toBe('scale=720:1282:flags=lanczos,format=yuv420p')
  })
})

describe('where a join falls', () => {
  it('counts in frames, with a dissolve of six frames inside each end of the piece', () => {
    expect(CLIP_FADE_S).toBe(0.25)
    expect(joinFrames({ start: 2.4, end: 5.6 }, facts)).toEqual({ from: 58, to: 134, headFade: 6, tailFade: 6, sent: 58 })
  })

  it('holds the piece to the clip\'s own frames at each end that meets the clip', () => {
    expect(heldMoments({ start: 2.4, end: 5.6 }, facts)).toEqual({ first: 58 / 24, last: 133 / 24 })
    expect(heldMoments({ start: 0, end: 3.2 }, facts)).toEqual({ last: 76 / 24 })
    expect(heldMoments({ start: 4.8, end: 8 }, facts)).toEqual({ first: 115 / 24 })
    expect(heldMoments({ start: 0, end: 8 }, facts)).toEqual({})
    const args = heldFrameArguments('/p/in.mp4', 58 / 24, facts, '/t/held.jpg')
    expect(args.slice(4, 8)).toEqual(['-ss', '2.4167', '-i', '/p/in.mp4'])
    expect(args.slice(-8)).toEqual(['scale=1920:1080:flags=lanczos', '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '2', '/t/held.jpg'])
    expect(heldFrameArguments('in', 0, { width: 640, height: 360 }, 'out')).toContain('scale=1280:720:flags=lanczos')
  })

  it('has no dissolve at an end of the clip', () => {
    expect(joinFrames({ start: 0, end: 3.2 }, facts)).toEqual({ from: 0, to: 77, headFade: 0, tailFade: 6, sent: 0 })
    expect(joinFrames({ start: 4.8, end: 8 }, facts)).toEqual({ from: 115, to: undefined, headFade: 6, tailFade: 0, sent: 115 })
    // One frame a second still dissolves over one frame, and no dissolve is longer than a third of the piece.
    expect(joinFrames({ start: 2, end: 6 }, { duration: 8, fps: 1 })).toMatchObject({ from: 2, to: 6, headFade: 1, tailFade: 1 })
    expect(joinFrames({ start: 2, end: 2.5 }, facts)).toMatchObject({ headFade: 4, tailFade: 4 })
  })
})

describe('the order models are tried in', () => {
  it('puts the models that keep a clip\'s size and length first and the one that shrinks it last', () => {
    const ids = [
      'xai/grok-imagine-video/edit-video', 'fal-ai/kling-video/o3/4k/video-to-video/edit', 'blackforestlabs/flux-3/edit-video',
      'google/gemini-omni-flash/v1.2/edit', 'fal-ai/wan/v2.7/edit-video', 'fal-ai/kling-video/o3/standard/video-to-video/edit',
      'fal-ai/kling-video/o3/pro/video-to-video/edit', 'kling/v4/video-to-video/edit',
    ]
    expect([...ids].sort((a, b) => clipModelRank(a) - clipModelRank(b))).toEqual([
      'kling/v4/video-to-video/edit', 'fal-ai/kling-video/o3/pro/video-to-video/edit', 'fal-ai/kling-video/o3/standard/video-to-video/edit',
      'google/gemini-omni-flash/v1.2/edit', 'fal-ai/wan/v2.7/edit-video', 'blackforestlabs/flux-3/edit-video',
      'fal-ai/kling-video/o3/4k/video-to-video/edit', 'xai/grok-imagine-video/edit-video',
    ])
  })
})

describe('putting a re-made section back', () => {
  const middle = { from: 69, to: 123, headFade: 6, tailFade: 6, sent: 58 }
  const remade = (from: number): string => `[1:v]${new0},trim=start_frame=${String(from)},setpts=PTS-STARTPTS,scale=1920:1080:flags=lanczos,tpad=stop=-1:stop_mode=clone,format=yuv420p[new]`

  it('plays the original either side of the section and dissolves at both joins without taking time out', () => {
    const args = joinClipArguments('/p/in.mp4', '/t/remade.mp4', middle, facts, 1, '/t/out.mp4')
    expect(graphOf(args)).toEqual([
      '[0:v]fps=24,format=yuv420p,split=3[head0][base0][tail0]',
      '[head0]trim=end_frame=75,setpts=PTS-STARTPTS[head]',
      '[base0]trim=start_frame=69:end_frame=123,setpts=PTS-STARTPTS[base]',
      '[tail0]trim=start_frame=117,setpts=PTS-STARTPTS[tail]',
      remade(11),
      '[base][new]overlay=shortest=1[mid]',
      '[head][mid]xfade=transition=fade:duration=0.2500:offset=2.8750[joined]',
      '[joined][tail]xfade=transition=fade:duration=0.2500:offset=4.8750[out]',
    ])
    expect(args.slice(0, 8)).toEqual(['-y', '-hide_banner', '-loglevel', 'error', '-i', '/p/in.mp4', '-i', '/t/remade.mp4'])
    // The picture is the joined one and the sound is the original's, copied.
    expect(args.slice(args.indexOf('-map'))).toEqual([
      '-map', '[out]', '-map', '0:a?', '-c:v', 'h264_videotoolbox', '-q:v', '68', '-allow_sw', '1', '-c:a', 'copy', '-movflags', '+faststart', '/t/out.mp4',
    ])
  })

  it('has one join for a section at the start or the end, and none for the whole clip', () => {
    expect(graphOf(joinClipArguments('in', 're', { from: 0, to: 39, headFade: 0, tailFade: 6, sent: 0 }, facts, 1, 'out'))).toEqual([
      '[0:v]fps=24,format=yuv420p,split=2[base0][tail0]',
      '[base0]trim=start_frame=0:end_frame=39,setpts=PTS-STARTPTS[base]',
      '[tail0]trim=start_frame=33,setpts=PTS-STARTPTS[tail]',
      remade(0),
      '[base][new]overlay=shortest=1[mid]',
      '[mid][tail]xfade=transition=fade:duration=0.2500:offset=1.3750[out]',
    ])
    expect(graphOf(joinClipArguments('in', 're', { from: 153, to: undefined, headFade: 6, tailFade: 0, sent: 115 }, facts, 1, 'out'))).toEqual([
      '[0:v]fps=24,format=yuv420p,split=2[head0][base0]',
      '[head0]trim=end_frame=159,setpts=PTS-STARTPTS[head]',
      '[base0]trim=start_frame=153,setpts=PTS-STARTPTS[base]',
      remade(38),
      '[base][new]overlay=shortest=1[mid]',
      '[head][mid]xfade=transition=fade:duration=0.2500:offset=6.3750[out]',
    ])
    const whole = joinClipArguments('in', 're', { from: 0, to: undefined, headFade: 0, tailFade: 0, sent: 0 }, facts, 1, 'out')
    expect(graphOf(whole)).toEqual(['[0:v]fps=24,format=yuv420p[base0]', '[base0]trim=start_frame=0,setpts=PTS-STARTPTS[base]', remade(0), '[base][new]overlay=shortest=1[mid]'])
    expect(whole[whole.indexOf('-map') + 1]).toBe('[mid]')
  })

  it('stretches what a model returned to the length of the piece it was sent', () => {
    expect(graphOf(joinClipArguments('in', 're', middle, facts, 3.2 / 3, 'out'))[4]).toContain('[1:v]setpts=1.066667*(PTS-STARTPTS),fps=24,trim=start_frame=11,')
  })

  it('takes the re-made picture through the masks when the note points at a place', () => {
    const args = joinClipArguments('in', 're', middle, facts, 1, 'out', '/t/m-0-%05d.png')
    expect(args.slice(4, 14)).toEqual(['-i', 'in', '-i', 're', '-framerate', '24', '-start_number', '0', '-i', '/t/m-0-%05d.png'])
    expect(graphOf(args).slice(5, 8)).toEqual([
      '[2:v]scale=1920:1080:flags=bicubic,format=gray,tpad=stop=-1:stop_mode=clone[mask]',
      '[new][mask]alphamerge[cut]',
      '[base][cut]overlay=shortest=1:format=auto,format=yuv420p[mid]',
    ])
  })
})

describe('the frames compared for a note that points at a place', () => {
  const middle = { from: 69, to: 123, headFade: 6, tailFade: 6, sent: 58 }

  it('writes the original\'s frames and the re-made ones small, the same frames of each', () => {
    expect(compareArguments('/p/in.mp4', middle, facts, '/t/o-0-%05d.png')).toEqual([
      '-y', '-hide_banner', '-loglevel', 'error', '-i', '/p/in.mp4', '-an',
      '-vf', 'fps=24,trim=start_frame=69:end_frame=123,setpts=PTS-STARTPTS,scale=384:216:flags=area,format=rgba',
      '-c:v', 'png', '-start_number', '0', '/t/o-0-%05d.png',
    ])
    expect(compareArguments('/t/re.mp4', middle, facts, '/t/n-0-%05d.png', { stretch: 1, count: 54 })).toEqual([
      '-y', '-hide_banner', '-loglevel', 'error', '-i', '/t/re.mp4', '-an',
      '-vf', `${new0},trim=start_frame=11,setpts=PTS-STARTPTS,scale=384:216:flags=lanczos,tpad=stop=-1:stop_mode=clone,format=rgba`,
      '-frames:v', '54', '-c:v', 'png', '-start_number', '0', '/t/n-0-%05d.png',
    ])
  })

  it('takes the change at the marked place, and holds it a frame either side so the edge does not flicker', () => {
    const side = 40
    const frame = (disc: boolean): Uint8Array => {
      const data = new Uint8Array(side * side * 4)
      for (let y = 0; y < side; y += 1) {
        for (let x = 0; x < side; x += 1) {
          const inside = disc && (x - 20) ** 2 + (y - 20) ** 2 < 36
          data.set(inside ? [220, 30, 30, 255] : [40, 90, 60, 255], (y * side + x) * 4)
        }
      }
      return encodePng({ width: side, height: side, data })
    }
    // The disc is in the re-made clip's second frame only.
    const before = [frame(false), frame(false), frame(false), frame(false)]
    const masks = frameMasks(before, [frame(false), frame(true), frame(false), frame(false)], { x: 0.4, y: 0.4, w: 0.2, h: 0.2 })
    const centre = (mask: Buffer): number => decodePng(mask).data[(20 * side + 20) * 4] as number
    const corner = (mask: Buffer): number => decodePng(mask).data[0] as number
    expect(masks.map(centre)).toEqual([255, 255, 255, 0])
    expect(masks.map(corner)).toEqual([0, 0, 0, 0])
    expect(decodePng(masks[1] as Buffer)).toMatchObject({ width: side, height: side })
    // A thing that moves out of its mark is followed: each frame also starts from where the change was in the frame before.
    const moving = (cx: number): Buffer => {
      const data = new Uint8Array(side * side * 4)
      for (let y = 0; y < side; y += 1) {
        for (let x = 0; x < side; x += 1) {
          data.set((x - cx) ** 2 + (y - 20) ** 2 < 25 ? [220, 30, 30, 255] : [40, 90, 60, 255], (y * side + x) * 4)
        }
      }
      return encodePng({ width: side, height: side, data })
    }
    const mark = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 }
    const travelled = frameMasks([frame(false), frame(false), frame(false)], [moving(20), moving(27), moving(34)], mark)
    const at34 = (mask: Buffer): number => decodePng(mask).data[(20 * side + 36) * 4] as number
    expect(at34(travelled[2] as Buffer)).toBe(255)
    expect(corner(travelled[2] as Buffer)).toBe(0)
    // With no change to follow in any frame, the marked rectangle is taken throughout.
    const still = frameMasks([frame(false), frame(false)], [frame(false), frame(false)], { x: 0.4, y: 0.4, w: 0.2, h: 0.2 })
    expect(still.map(centre)).toEqual([255, 255])
    expect(still.map(corner)).toEqual([0, 0])
  })
})

describe('the frames a model checks a changed clip on', () => {
  it('takes four moments of a section, the last a little in from its end', () => {
    expect(checkMoments({ start: 2, end: 5 }, facts)).toEqual([2, 2.95, 3.9, 4.85])
    // A section that runs past the clip stops at the clip's end, and one shorter than the margin shows its start.
    expect(checkMoments({ start: 6, end: 30 }, facts).at(-1)).toBe(7.85)
    expect(checkMoments({ start: 7.95, end: 8 }, facts)).toEqual([7.95, 7.95, 7.95, 7.95])
    expect(checkMoments({ start: 0, end: 4 }, { duration: 8, fps: 2 }).at(-1)).toBe(3)
    const args = frameArguments('/p/in.mp4', 2.95, '/t/f.png')
    expect(args.slice(4, 8)).toEqual(['-ss', '2.9500', '-i', '/p/in.mp4'])
    expect(args).toContain(`scale=${String(CHECK_FRAME_WIDTH)}:-2:flags=area,format=rgba`)
  })

  it('lays each section out as a pair of rows, the original above the result', () => {
    const flat = (colour: readonly [number, number, number], width = CHECK_FRAME_WIDTH, height = 4) => {
      const data = new Uint8Array(width * height * 4)
      for (let pixel = 0; pixel < width * height; pixel += 1) data.set([...colour, 255], pixel * 4)
      return { width, height, data }
    }
    const red = flat([200, 0, 0])
    const blue = flat([0, 0, 200])
    // A frame wider than a column is cut to it, and a row is as tall as its tallest frame.
    const sheet = clipSheet([
      { before: [red, red, red, red], after: [blue, blue, blue, flat([0, 0, 200], CHECK_FRAME_WIDTH + 10, 6)] },
      { before: [red, red, red, red, red], after: [blue] },
    ])
    const pixel = (x: number, y: number): number[] => {
      const from = (y * sheet.width + x) * 4
      return Array.from(sheet.data.subarray(from, from + 3))
    }
    expect(sheet.width).toBe(6 + 4 * (CHECK_FRAME_WIDTH + 6))
    expect(sheet.height).toBe(6 + (4 + 6) + (6 + 18) + (4 + 6) + (4 + 18))
    expect(pixel(0, 0)).toEqual([255, 255, 255])
    expect(pixel(8, 7)).toEqual([200, 0, 0])
    expect(pixel(8, 17)).toEqual([0, 0, 200])
    expect(pixel(sheet.width - 3, 17)).toEqual([255, 255, 255])
    expect(pixel(8, 41)).toEqual([200, 0, 0])
    expect(pixel(8, 51)).toEqual([0, 0, 200])
    expect(pixel(8 + CHECK_FRAME_WIDTH + 6, 51)).toEqual([255, 255, 255])
    expect(clipSheet([{ before: [], after: [] }]).height).toBe(6 + (1 + 6) + (1 + 18))
  })

  it('tells the model which moments it is shown and what to do about a note that was not made', () => {
    const guide = clipCheckGuide([{ start: 2, end: 5 }, { start: 6, end: 8 }], facts)
    expect(guide).toContain('section 1 at 2 s, 2.95 s, 3.9 s, 4.85 s; section 2 at 6 s,')
    expect(guide).toContain('a thing shown twice, a see-through copy')
    expect(guide).toContain('Try a section twice more at most')
  })
})
