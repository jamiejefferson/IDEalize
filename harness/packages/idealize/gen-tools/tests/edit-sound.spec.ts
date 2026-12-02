/**
 * The parts of `edit_sound` that need no running app: what `ffmpeg` says about
 * a sound, the sections a call may carry, the order models are tried in, and
 * the arguments that copy a sound for sending and put a re-made section back.
 * The tool itself runs over the real composition in `gen-tools.spec.ts`.
 */
import { describe, expect, it } from 'vitest'
import { JOIN_FADE_S, MAX_SECTIONS, readSections, sectionModelRank, soundFacts, spliceArguments, uploadArguments } from '../src/edit-sound.ts'

const facts = { duration: 10, rate: 44100, layout: 'stereo' as const }
const same = 'aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=stereo'
const graphOf = (args: readonly string[]): string[] => (args[args.indexOf('-filter_complex') + 1] ?? '').split(';')

describe('what ffmpeg says about a sound', () => {
  it('reads the length, the sample rate and the channels', () => {
    expect(soundFacts('  Duration: 00:01:02.50, start: 0.000000\n  Stream #0:0: Audio: mp3 (mp3float), 48000 Hz, mono, fltp, 128 kb/s')).toEqual({ duration: 62.5, rate: 48000, layout: 'mono' })
    expect(soundFacts('  Duration: 00:00:10.00\n  Stream #0:0(und): Audio: aac (LC), 44100 Hz, stereo, fltp')).toEqual(facts)
    // Anything wider than stereo is stored as stereo.
    expect(soundFacts('  Duration: 01:00:00.00\n  Stream #0:0: Audio: flac, 96000 Hz, 5.1(side), s32')).toEqual({ duration: 3600, rate: 96000, layout: 'stereo' })
  })

  it('reads nothing from a file with no sound', () => {
    expect(soundFacts('notes.txt: Invalid data found when processing input')).toBeUndefined()
    expect(soundFacts('  Duration: 00:00:08.00\n  Stream #0:0: Video: h264, 1280x720')).toBeUndefined()
  })
})

describe('the sections of a call', () => {
  const good = { start: 2, end: 4, prompt: 'a thunderclap' }

  it('keeps the order given, trims each prompt and cuts a section to the sound\'s length', () => {
    expect(readSections([{ start: 8, end: 30, prompt: '  a long fade  ' }, good], 10)).toEqual([{ start: 8, end: 10, prompt: 'a long fade' }, good])
  })

  it('refuses anything but a list of 1 to 8 sections', () => {
    expect(() => readSections('the middle', 10)).toThrow('edit_sound: change_only must list 1 to 8 sections')
    expect(() => readSections([], 10)).toThrow('must list 1 to 8 sections')
    expect(() => readSections(Array.from({ length: MAX_SECTIONS + 1 }, () => good), 10)).toThrow('must list 1 to 8 sections')
  })

  it('refuses a section without times, without its own prompt or shorter than 0.2 s, naming which', () => {
    for (const bad of ['section', null, { ...good, start: '2' }, { ...good, end: undefined }, { ...good, start: -1 }, { ...good, end: Number.POSITIVE_INFINITY }, { ...good, start: Number.NaN }]) {
      expect(() => readSections([good, bad], 10)).toThrow('change_only section 2 needs start and end in seconds, with start at 0 or later')
    }
    for (const bad of [{ ...good, prompt: '   ' }, { start: 2, end: 4 }, { ...good, prompt: 7 }]) {
      expect(() => readSections([bad], 10)).toThrow('change_only section 1 needs its own prompt')
    }
    expect(() => readSections([{ ...good, end: 2.1 }], 10)).toThrow('must cover at least 0.2 s of the sound, which is 10.00 s long')
    // A section that starts past the end has nothing left once it is cut.
    expect(() => readSections([{ ...good, start: 12, end: 14 }], 10)).toThrow('must cover at least 0.2 s')
  })
})

describe('the order models are tried in', () => {
  it('puts the full-size model first, then the one made for the kind of sound, and untuned variants last', () => {
    const ids = [
      'fam/small/sfx/base/audio-inpainting', 'fam/small/music/audio-inpainting', 'other/audio-inpaint',
      'fam/medium/base/audio-inpainting', 'fam/small/sfx/audio-inpainting', 'fam/medium/audio-inpainting',
    ]
    const ordered = (kind: 'music' | 'sound_effects' | undefined): string[] => [...ids].sort((a, b) => sectionModelRank(a, kind) - sectionModelRank(b, kind))
    expect(ordered('sound_effects').slice(0, 2)).toEqual(['fam/medium/audio-inpainting', 'fam/small/sfx/audio-inpainting'])
    expect(ordered('music').slice(0, 2)).toEqual(['fam/medium/audio-inpainting', 'fam/small/music/audio-inpainting'])
    expect(ordered(undefined)[0]).toBe('fam/medium/audio-inpainting')
    expect(ordered(undefined).slice(-2)).toEqual(['fam/medium/base/audio-inpainting', 'fam/small/sfx/base/audio-inpainting'])
    expect(sectionModelRank('fam/medium/base/audio-inpainting', undefined)).toBe(10)
  })
})

describe('what ffmpeg is asked for', () => {
  it('copies a sound for sending as AAC in an MP4 container', () => {
    expect(uploadArguments('/w/in.wav', '/w/up.mp4')).toEqual(['-y', '-hide_banner', '-loglevel', 'error', '-i', '/w/in.wav', '-vn', '-c:a', 'aac', '-b:a', '192k', '-f', 'mp4', '/w/up.mp4'])
  })

  it('puts a section from a whole re-made sound between the original before and after it', () => {
    const args = spliceArguments('/w/o.wav', '/w/r.mp3', { start: 2, end: 4 }, facts, 10, '/w/out.wav')
    expect(args.slice(0, 8)).toEqual(['-y', '-hide_banner', '-loglevel', 'error', '-i', '/w/o.wav', '-i', '/w/r.mp3'])
    // The original runs half a fade into the section at each side, and the re-made part half a fade out of it,
    // so each crossfade takes exactly its own length and nothing moves on the timeline.
    expect(graphOf(args)).toEqual([
      `[1:a]${same},atrim=start=1.9600:end=4.0400,asetpts=PTS-STARTPTS[mid]`,
      `[0:a]${same},asplit=2[before][after]`,
      '[before]atrim=end=2.0400,asetpts=PTS-STARTPTS[head]',
      '[after]atrim=start=3.9600,asetpts=PTS-STARTPTS[tail]',
      '[head][mid]acrossfade=d=0.0800:c1=tri:c2=tri[joined]',
      '[joined][tail]acrossfade=d=0.0800:c1=tri:c2=tri[out]',
    ])
    expect(args.slice(-5)).toEqual(['-map', '[out]', '-c:a', 'pcm_s16le', '/w/out.wav'])
    expect(JOIN_FADE_S).toBe(0.08)
  })

  it('has no original before a section at the start, and none after one at the end', () => {
    expect(graphOf(spliceArguments('o', 'r', { start: 0, end: 3 }, facts, 10, 'out'))).toEqual([
      `[1:a]${same},atrim=start=0.0000:end=3.0400,asetpts=PTS-STARTPTS[mid]`,
      `[0:a]${same},atrim=start=2.9600,asetpts=PTS-STARTPTS[tail]`,
      '[mid][tail]acrossfade=d=0.0800:c1=tri:c2=tri[out]',
    ])
    expect(graphOf(spliceArguments('o', 'r', { start: 7, end: 10 }, { ...facts, layout: 'mono' }, 10, 'out'))).toEqual([
      '[1:a]aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono,atrim=start=6.9600:end=10.0000,asetpts=PTS-STARTPTS[mid]',
      '[0:a]aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono,atrim=end=7.0400,asetpts=PTS-STARTPTS[head]',
      '[head][mid]acrossfade=d=0.0800:c1=tri:c2=tri[out]',
    ])
    // The whole sound re-made: the result is the re-made sound in the original's format.
    const all = spliceArguments('o', 'r', { start: 0, end: 10 }, facts, 10, 'out')
    expect(graphOf(all)).toEqual([`[1:a]${same},atrim=start=0.0000:end=10.0000,asetpts=PTS-STARTPTS[mid]`])
    expect(all.slice(-5)).toEqual(['-map', '[mid]', '-c:a', 'pcm_s16le', 'out'])
  })

  it('reads a returned sound that is only the new part from its start, and shortens the fade for a short section', () => {
    // The model sent back 2 s for a 2 s section: the joins fade inside the section's own edges.
    expect(graphOf(spliceArguments('o', 'r', { start: 2, end: 4 }, facts, 2, 'out'))).toEqual([
      `[1:a]${same},atrim=start=0.0000:end=2.0000,asetpts=PTS-STARTPTS[mid]`,
      `[0:a]${same},asplit=2[before][after]`,
      '[before]atrim=end=2.0800,asetpts=PTS-STARTPTS[head]',
      '[after]atrim=start=3.9200,asetpts=PTS-STARTPTS[tail]',
      '[head][mid]acrossfade=d=0.0800:c1=tri:c2=tri[joined]',
      '[joined][tail]acrossfade=d=0.0800:c1=tri:c2=tri[out]',
    ])
    expect(graphOf(spliceArguments('o', 'r', { start: 5, end: 5.2 }, facts, 10, 'out')).at(-1)).toBe('[joined][tail]acrossfade=d=0.0500:c1=tri:c2=tri[out]')
  })
})
