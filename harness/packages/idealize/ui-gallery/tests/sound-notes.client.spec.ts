/**
 * What a sound's notes are made of: clock readings, the section a mark
 * stands for, the mark a drag makes, how a drag moves a mark or one of its
 * edges, the message the notes become, and the heights a waveform is drawn from.
 */
import { describe, expect, it } from 'vitest'
import {
  clock, draggedBy, MIN_SECTION, peaksOf, POINT_REACH, sectionBetween, sectionOf, soundNotesMessage, startOf, whenOf,
} from '../src/client/sound-notes.ts'
import { withoutNotesTag } from '../src/client/notes.ts'

describe('a sound\'s notes', () => {
  it('reads a moment as minutes and two-digit seconds', () => {
    expect(clock(0)).toBe('0:00')
    expect(clock(4.9)).toBe('0:04')
    expect(clock(72)).toBe('1:12')
    expect(clock(-3)).toBe('0:00')
  })

  it('keeps a marked section as it is, rounded to hundredths and cut to the sound', () => {
    expect(sectionOf({ section: { start: 4.004, end: 9.129 } }, 30)).toEqual({ start: 4, end: 9.13 })
    expect(sectionOf({ section: { start: -2, end: 40 } }, 30)).toEqual({ start: 0, end: 30 })
  })

  it('gives a point one second to each side, cut at the sound\'s ends', () => {
    expect(POINT_REACH).toBe(1)
    expect(sectionOf({ at: 12 }, 30)).toEqual({ start: 11, end: 13 })
    expect(sectionOf({ at: 0.4 }, 30)).toEqual({ start: 0, end: 1.4 })
    expect(sectionOf({ at: 29.5 }, 30)).toEqual({ start: 28.5, end: 30 })
    // A mark with neither part reads as a point at the start.
    expect(sectionOf({}, 30)).toEqual({ start: 0, end: 1 })
  })

  it('never returns a section with no length', () => {
    expect(sectionOf({ section: { start: 5.001, end: 5.002 } }, 30)).toEqual({ start: 4.99, end: 5 })
    expect(sectionOf({ section: { start: 0, end: 0 } }, 30)).toEqual({ start: 0, end: 0.01 })
    // A start that rounds past the end is pulled back to it first.
    expect(sectionOf({ section: { start: 9, end: 4 } }, 30)).toEqual({ start: 3.99, end: 4 })
  })

  it('marks a section when the pointer travelled, in either direction, and nothing for a click', () => {
    expect(sectionBetween(4, 9)).toEqual({ start: 4, end: 9 })
    expect(sectionBetween(9, 4)).toEqual({ start: 4, end: 9 })
    expect(sectionBetween(4, 4 + MIN_SECTION)).toEqual({ start: 4, end: 4 + MIN_SECTION })
    expect(sectionBetween(4, 4.1)).toBeUndefined()
  })

  it('moves a whole mark inside the sound', () => {
    const section = { id: 1, text: 'x', section: { start: 4, end: 9 } }
    expect(draggedBy(section, 'whole', 2, 30).section).toEqual({ start: 6, end: 11 })
    expect(draggedBy(section, 'whole', -10, 30).section).toEqual({ start: 0, end: 5 })
    expect(draggedBy(section, 'whole', 100, 30).section).toEqual({ start: 25, end: 30 })
    // A section longer than the sound stays at its start.
    expect(draggedBy(section, 'whole', 3, 2).section).toEqual({ start: 0, end: 5 })
    const point = { id: 2, text: 'y', at: 12 }
    expect(draggedBy(point, 'whole', 3, 30).at).toBe(15)
    expect(draggedBy(point, 'start', -50, 30).at).toBe(0)
    expect(draggedBy(point, 'end', 50, 30).at).toBe(30)
    expect(draggedBy({ id: 3, text: 'z' }, 'whole', 3, 30).at).toBe(3)
  })

  it('moves one edge of a section, never past the other', () => {
    const section = { id: 1, text: 'x', section: { start: 4, end: 9 } }
    expect(draggedBy(section, 'start', 1, 30).section).toEqual({ start: 5, end: 9 })
    expect(draggedBy(section, 'start', 20, 30).section).toEqual({ start: 9 - MIN_SECTION, end: 9 })
    expect(draggedBy(section, 'start', -20, 30).section).toEqual({ start: 0, end: 9 })
    expect(draggedBy(section, 'end', 2, 30).section).toEqual({ start: 4, end: 11 })
    expect(draggedBy(section, 'end', -20, 30).section).toEqual({ start: 4, end: 4 + MIN_SECTION })
    expect(draggedBy(section, 'end', 100, 30).section).toEqual({ start: 4, end: 30 })
  })

  it('states when a note applies and where the playhead goes for it', () => {
    expect(whenOf({ section: { start: 4, end: 9 } })).toBe('0:04 to 0:09')
    expect(whenOf({ at: 72 })).toBe('at 1:12')
    // A mark a hair short of a second reads as that second.
    expect(whenOf({ section: { start: 3.97, end: 8.6 } })).toBe('0:04 to 0:09')
    expect(whenOf({})).toBe('at 0:00')
    expect(startOf({ section: { start: 4, end: 9 } })).toBe(4)
    expect(startOf({ at: 12 })).toBe(12)
    expect(startOf({})).toBe(0)
  })

  it('writes the message the tool reads: each change in words, then the tag with one section per note', () => {
    const sound = { reference: 'a1', label: 'Sounds/2026-12-02_a1.mp3' }
    const notes = [
      { id: 1, text: 'Make the drums louder', section: { start: 4, end: 9.129 } },
      { id: 2, text: 'Add a cymbal', at: 12 },
    ]
    const message = soundNotesMessage(sound, notes, 30)
    expect(message.split('\n')).toEqual([
      'Make a new version of this sound: Sounds/2026-12-02_a1.mp3.',
      'Change only what the 2 notes mark and leave the rest exactly as it is.',
      '1. 0:04 to 0:09 (4 to 9.13 seconds): Make the drums louder',
      '2. at 0:12 (11 to 13 seconds): Add a cymbal',
      '[notes reference_audio a1, change_only 4 9.13; 11 13]',
    ])
    expect(soundNotesMessage(sound, [notes[1]!], 12.5).split('\n').slice(1)).toEqual([
      'Change only what the note marks and leave the rest exactly as it is.',
      '1. at 0:12 (11 to 12.5 seconds): Add a cymbal',
      '[notes reference_audio a1, change_only 11 12.5]',
    ])
    // The grid shows the message without the tag, as it does for a picture's notes.
    expect(withoutNotesTag(message).endsWith('2. at 0:12 (11 to 13 seconds): Add a cymbal')).toBe(true)
  })

  it('reduces samples to the loudest of each stretch, scaled to the loudest stretch', () => {
    expect(peaksOf([0.1, -0.5, 0.2, 0.25, 0, 0], 3)).toEqual([1, 0.5, 0])
    expect(peaksOf(new Float32Array([0, 0, 0, 0]), 2)).toEqual([0, 0])
    expect(peaksOf([], 3)).toEqual([0, 0, 0])
    // More heights than samples: each sample lands in its own stretch.
    expect(peaksOf([0.5, 1], 4)).toEqual([0.5, 0, 1, 0])
  })
})
