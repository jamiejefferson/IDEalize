/**
 * The notes a person drops on a picture, as data: where a mark sits in words,
 * the area the tool changes for a pin and for a drawn area, what a press and
 * release marks, how a mark moves, and the message the notes become.
 */
import { describe, expect, it } from 'vitest'
import { areaOf, centreOf, markBetween, movedBy, notesMessage, PIN_REACH, placeOf, withoutNotesTag } from '../src/client/notes.ts'
import type { AssetNote } from '../src/client/notes.ts'

describe('where a mark sits', () => {
  it('names the ninth of the picture a point is in', () => {
    expect(placeOf({ x: 0.1, y: 0.1 })).toBe('top-left')
    expect(placeOf({ x: 0.5, y: 0.2 })).toBe('top-centre')
    expect(placeOf({ x: 0.9, y: 0.5 })).toBe('middle-right')
    expect(placeOf({ x: 0.5, y: 0.5 })).toBe('centre')
    expect(placeOf({ x: 0.2, y: 0.9 })).toBe('bottom-left')
  })

  it('takes an area\'s middle, a pin\'s own point, and the picture\'s middle for a mark with neither', () => {
    expect(centreOf({ area: { x: 0.2, y: 0.4, w: 0.2, h: 0.2 } })).toEqual({ x: 0.2 + 0.1, y: 0.5 })
    expect(centreOf({ point: { x: 0.3, y: 0.7 } })).toEqual({ x: 0.3, y: 0.7 })
    expect(centreOf({})).toEqual({ x: 0.5, y: 0.5 })
  })
})

describe('the area a note changes', () => {
  it('is the drawn area as it is', () => {
    const area = { x: 0.2, y: 0.4, w: 0.2, h: 0.2 }
    expect(areaOf({ area }, 2)).toBe(area)
  })

  it('is a square of pixels around a pin, cut at the picture\'s edges', () => {
    // A picture twice as wide as it is tall: the same pixels are twice the fraction of its height.
    const middle = areaOf({ point: { x: 0.5, y: 0.5 } }, 2)
    expect(middle.x).toBeCloseTo(0.5 - PIN_REACH)
    expect(middle.w).toBeCloseTo(PIN_REACH * 2)
    expect(middle.y).toBeCloseTo(0.5 - PIN_REACH * 2)
    expect(middle.h).toBeCloseTo(PIN_REACH * 4)
    const corner = areaOf({ point: { x: 0.02, y: 0.98 } }, 1)
    expect(corner.x).toBe(0)
    expect(corner.w).toBeCloseTo(0.02 + PIN_REACH)
    expect(corner.y + corner.h).toBeCloseTo(1)
  })
})

describe('a press and release on the picture', () => {
  it('marks an area when the pointer travelled, in either direction', () => {
    const mark = markBetween({ x: 0.6, y: 0.5 }, { x: 0.2, y: 0.1 })
    expect('area' in mark && mark.area.x).toBeCloseTo(0.2)
    expect('area' in mark && mark.area.y).toBeCloseTo(0.1)
    expect('area' in mark && mark.area.w).toBeCloseTo(0.4)
    expect('area' in mark && mark.area.h).toBeCloseTo(0.4)
  })

  it('drops a pin where the pointer went down when it barely moved, or moved along one line', () => {
    expect(markBetween({ x: 0.6, y: 0.5 }, { x: 0.601, y: 0.502 })).toEqual({ point: { x: 0.6, y: 0.5 } })
    expect(markBetween({ x: 0.2, y: 0.5 }, { x: 0.8, y: 0.5 })).toEqual({ point: { x: 0.2, y: 0.5 } })
  })
})

describe('a mark dragged to a new place', () => {
  it('moves a pin and an area, and keeps both inside the picture', () => {
    const pin: AssetNote = { id: 1, text: 'a', point: { x: 0.5, y: 0.5 } }
    expect(movedBy(pin, 0.25, -0.25).point).toEqual({ x: 0.75, y: 0.25 })
    expect(movedBy(pin, 2, -2).point).toEqual({ x: 1, y: 0 })
    const area: AssetNote = { id: 2, text: 'b', area: { x: 0.5, y: 0.5, w: 0.25, h: 0.25 } }
    expect(movedBy(area, -0.25, 0.125).area).toEqual({ x: 0.25, y: 0.625, w: 0.25, h: 0.25 })
    expect(movedBy(area, 2, -2).area).toEqual({ x: 0.75, y: 0, w: 0.25, h: 0.25 })
  })
})

describe('the message the notes become', () => {
  const artefact = { reference: 'artefact-1', label: 'Images/2026-12-02_artefact-1.png' }

  it('lists each change with its place, and ends with the tag the tool reads', () => {
    const notes: AssetNote[] = [
      { id: 4, text: 'Remove the red Save button', point: { x: 0.2, y: 0.5 } },
      { id: 7, text: 'Fix the spelling', area: { x: 0.62, y: 0.9, w: 0.28, h: 0.09 } },
    ]
    expect(notesMessage(artefact, notes, 1)).toBe([
      'Make a new version of this picture: Images/2026-12-02_artefact-1.png.',
      'Change only what the 2 notes mark and leave the rest exactly as it is.',
      '1. middle left (11% to 29% across and 41% to 59% down): Remove the red Save button',
      '2. bottom right (62% to 90% across and 90% to 99% down): Fix the spelling',
      '[notes reference_image artefact-1, change_only 0.11 0.41 0.18 0.18; 0.62 0.9 0.28 0.09]',
    ].join('\n'))
  })

  it('says "the note marks" for one note', () => {
    expect(notesMessage(artefact, [{ id: 1, text: 'Warmer light', area: { x: 0, y: 0, w: 0.5, h: 0.5 } }], 1.5))
      .toContain('Change only what the note marks and leave the rest exactly as it is.')
  })

  it('is shown to the person without its tag, and any other message is shown whole', () => {
    const message = notesMessage(artefact, [{ id: 1, text: 'Warmer light', area: { x: 0, y: 0, w: 0.5, h: 0.5 } }], 1)
    expect(withoutNotesTag(message)).toBe(message.split('\n').slice(0, 3).join('\n'))
    expect(withoutNotesTag('a kite [aspect 16:9]')).toBe('a kite [aspect 16:9]')
    expect(withoutNotesTag('about [notes and tags')).toBe('about [notes and tags')
  })
})
