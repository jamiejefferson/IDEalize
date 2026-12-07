/**
 * What a clip's notes are made of: the area a position stands for, whether a
 * note's stretch covers the playhead, how a drag along the timeline keeps the
 * position, and the message the notes become.
 */
import { describe, expect, it } from 'vitest'
import { clipAreaOf, clipDraggedBy, clipNotesMessage, covers, longEnough, MIN_CLIP_SECTION } from '../src/client/clip-notes.ts'
import { acrossAndDown, areaOf, fraction, withoutNotesTag } from '../src/client/notes.ts'

describe('a clip\'s notes', () => {
  it('gives a position the square a picture\'s pin stands for, and no area to a note without one', () => {
    expect(clipAreaOf({}, 16 / 9)).toBeUndefined()
    expect(clipAreaOf({ point: { x: 0.5, y: 0.5 } }, 16 / 9)).toEqual(areaOf({ point: { x: 0.5, y: 0.5 } }, 16 / 9))
    // A pin at the edge is cut to the picture.
    expect(clipAreaOf({ point: { x: 0, y: 0 } }, 2)).toEqual({ x: 0, y: 0, w: 0.09, h: 0.18 })
  })

  it('covers the playhead inside a section, at its ends, and for a second each side of a moment', () => {
    const section = { section: { start: 4, end: 9 } }
    expect(covers(section, 4, 30)).toBe(true)
    expect(covers(section, 9, 30)).toBe(true)
    expect(covers(section, 3.9, 30)).toBe(false)
    expect(covers(section, 9.1, 30)).toBe(false)
    expect(covers({ at: 12 }, 11.2, 30)).toBe(true)
    expect(covers({ at: 12 }, 13.5, 30)).toBe(false)
  })

  it('keeps a note\'s position when its time is dragged', () => {
    const pointed = { id: 1, text: 'x', section: { start: 4, end: 9 }, point: { x: 0.2, y: 0.7 } }
    expect(clipDraggedBy(pointed, 'whole', 2, 30)).toEqual({ ...pointed, section: { start: 6, end: 11 } })
    expect(clipDraggedBy(pointed, 'end', -2, 30)).toEqual({ ...pointed, section: { start: 4, end: 7 } })
    expect(clipDraggedBy({ id: 2, text: 'y', at: 12 }, 'whole', 3, 30)).toEqual({ id: 2, text: 'y', at: 15 })
  })

  it('words an area as the picture message does, with at most three decimals in the tag', () => {
    expect(acrossAndDown({ x: 0.2, y: 0.4, w: 0.18, h: 0.18 })).toBe('20% to 38% across and 40% to 58% down')
    expect(fraction(0.12345)).toBe('0.123')
    expect(fraction(0.5)).toBe('0.5')
  })

  it('becomes one message that lists each note and ends with the tag the tool reads', () => {
    const message = clipNotesMessage({ reference: 'v1', label: 'Video/a.mp4' }, [
      { id: 1, text: 'Make the sea rougher', section: { start: 3.984, end: 8.979 } },
      { id: 2, text: 'Remove the gull', at: 14, point: { x: 0.29, y: 0.49 } },
      { id: 3, text: 'Turn the lamp on', section: { start: 20, end: 24 }, point: { x: 0.9, y: 0.1 } },
    ], 30, 1)
    expect(message.split('\n')).toEqual([
      'Make a new version of this clip: Video/a.mp4.',
      'Change only what the 3 notes mark and leave the rest exactly as it is.',
      '1. 0:04 to 0:09 (3.98 to 8.98 seconds): Make the sea rougher',
      '2. at 0:14 (13 to 15 seconds), middle left (20% to 38% across and 40% to 58% down): Remove the gull',
      '3. 0:20 to 0:24 (20 to 24 seconds), top right (81% to 99% across and 1% to 19% down): Turn the lamp on',
      '[notes reference_video v1, change_only 3.98 8.98; 13 15 0.2 0.4 0.18 0.18; 20 24 0.81 0.01 0.18 0.18]',
    ])
    expect(withoutNotesTag(message).split('\n')).toHaveLength(5)
  })

  it('widens a section too short for the tool, about its middle and inside the clip', () => {
    expect(MIN_CLIP_SECTION).toBe(0.4)
    expect(longEnough({ start: 2, end: 5 }, 8)).toEqual({ start: 2, end: 5 })
    expect(longEnough({ start: 0.13, end: 0.47 }, 8.04)).toEqual({ start: 0.1, end: 0.5 })
    expect(longEnough({ start: 0, end: 0.25 }, 8)).toEqual({ start: 0, end: 0.4 })
    expect(longEnough({ start: 7.75, end: 8 }, 8)).toEqual({ start: 7.6, end: 8 })
    const message = clipNotesMessage({ reference: 'v1', label: 'Video/a.mp4' }, [{ id: 1, text: 'Beam in', section: { start: 0.13, end: 0.47 } }], 8.04, 16 / 9)
    expect(message).toContain('(0.1 to 0.5 seconds): Beam in')
    expect(message).toContain('change_only 0.1 0.5]')
  })

  it('speaks of one note in the singular and cuts a moment at the clip\'s ends', () => {
    const message = clipNotesMessage({ reference: 'v1', label: 'Video/a.mp4' }, [{ id: 1, text: 'Hold longer', at: 0.4 }], 8, 16 / 9)
    expect(message.split('\n').slice(1)).toEqual([
      'Change only what the note marks and leave the rest exactly as it is.',
      '1. at 0:00 (0 to 1.4 seconds): Hold longer',
      '[notes reference_video v1, change_only 0 1.4]',
    ])
  })
})
