/**
 * The notes a person drops on an opened picture, and the message they become
 * (JJ, 2 Dec 2026: "open the asset and then add prompt notes to it… drop
 * notes referring to specific part of the image you want to tweak"). A note
 * is a mark and a line of text. A mark is a point or an area, held as
 * fractions of the picture so it stays put at any display size.
 *
 * Sending the notes posts one message on the chat. It lists each change in
 * words for the chat's model and ends with a `[notes …]` tag that carries the
 * picture's reference (an artefact id, or `attached:N`) and one area per note; `generate_image` passes those
 * areas through as `change_only`, and the tool keeps the original's pixels
 * outside them. No code in this module draws anything.
 * @module @idealize/ui-gallery/client/notes
 */

/** A point on the picture, as fractions of its width and height. */
export interface NotePoint {
  readonly x: number
  readonly y: number
}

/** An area of the picture, as fractions: its left and top edge, its width and its height. */
export interface NoteArea {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/** One note: where it points, and what should change there. Exactly one of `point` and `area` is set. */
export interface AssetNote {
  readonly id: number
  readonly text: string
  readonly point?: NotePoint
  readonly area?: NoteArea
}

/** A mark with no text yet: what the editor at the mark is writing. */
export type NoteMark = { readonly point: NotePoint } | { readonly area: NoteArea }

/**
 * How far a pin reaches to each side, as a fraction of the picture's width. A
 * pin names a thing and the tool needs an area, so a pin stands for the square
 * of this half-width around it; the view draws that square's ring.
 */
export const PIN_REACH = 0.09

/** The smallest drag, as a fraction of the picture, that marks an area; a shorter one is a pin. */
export const MIN_AREA = 0.012

/** The nine place words a mark is described with, by row then column. */
export type NotePlace =
  | 'top-left' | 'top-centre' | 'top-right'
  | 'middle-left' | 'centre' | 'middle-right'
  | 'bottom-left' | 'bottom-centre' | 'bottom-right'

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))

/**
 * Which ninth of the picture a point sits in.
 * @param point - the point.
 * @returns the place word's key.
 */
export function placeOf(point: NotePoint): NotePlace {
  const column = point.x < 1 / 3 ? 'left' : point.x < 2 / 3 ? 'centre' : 'right'
  const row = point.y < 1 / 3 ? 'top' : point.y < 2 / 3 ? 'middle' : 'bottom'
  if (row === 'middle' && column === 'centre') return 'centre'
  return `${row}-${column}` as NotePlace
}

/**
 * The middle of a note's mark.
 * @param note - the note or the mark.
 * @returns the point itself, or the centre of the area.
 */
export function centreOf(note: Pick<AssetNote, 'point' | 'area'>): NotePoint {
  if (note.area !== undefined) return { x: note.area.x + note.area.w / 2, y: note.area.y + note.area.h / 2 }
  return note.point ?? { x: 0.5, y: 0.5 }
}

/**
 * The area the tool changes for one note: the drawn area as it is, or the
 * square a pin stands for, cut to the picture's edges.
 * @param note - the note or the mark.
 * @param aspect - the picture's width divided by its height, so a pin's square is square in pixels.
 * @returns the area, as fractions of the picture.
 */
export function areaOf(note: Pick<AssetNote, 'point' | 'area'>, aspect: number): NoteArea {
  if (note.area !== undefined) return note.area
  const centre = centreOf(note)
  const halfHeight = PIN_REACH * aspect
  const left = clamp(centre.x - PIN_REACH, 0, 1)
  const top = clamp(centre.y - halfHeight, 0, 1)
  return {
    x: left,
    y: top,
    w: clamp(centre.x + PIN_REACH, 0, 1) - left,
    h: clamp(centre.y + halfHeight, 0, 1) - top,
  }
}

/**
 * The mark a press and release on the picture makes: an area when the pointer
 * travelled, a pin where it went down otherwise.
 * @param from - where the pointer went down.
 * @param to - where it came up.
 * @returns the mark.
 */
export function markBetween(from: NotePoint, to: NotePoint): NoteMark {
  const area = {
    x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), w: Math.abs(to.x - from.x), h: Math.abs(to.y - from.y),
  }
  return area.w >= MIN_AREA && area.h >= MIN_AREA ? { area } : { point: from }
}

/**
 * A note moved by a drag, kept inside the picture.
 * @param note - the note being dragged.
 * @param dx - how far it moved across, as a fraction of the width.
 * @param dy - how far it moved down, as a fraction of the height.
 * @returns the note at its new position.
 */
export function movedBy(note: AssetNote, dx: number, dy: number): AssetNote {
  if (note.area !== undefined) {
    const { area } = note
    return { ...note, area: { ...area, x: clamp(area.x + dx, 0, 1 - area.w), y: clamp(area.y + dy, 0, 1 - area.h) } }
  }
  const point = centreOf(note)
  return { ...note, point: { x: clamp(point.x + dx, 0, 1), y: clamp(point.y + dy, 0, 1) } }
}

/** The place words as the message states them. */
export const PLACE_WORDS: Readonly<Record<NotePlace, string>> = {
  'top-left': 'top left',
  'top-centre': 'top centre',
  'top-right': 'top right',
  'middle-left': 'middle left',
  'centre': 'centre',
  'middle-right': 'middle right',
  'bottom-left': 'bottom left',
  'bottom-centre': 'bottom centre',
  'bottom-right': 'bottom right',
}

const percent = (value: number): string => `${String(Math.round(value * 100))}%`
/**
 * A share of the picture as the tag writes it: at most three decimals.
 * @param value - the fraction.
 * @returns its text.
 */
export const fraction = (value: number): string => String(Math.round(value * 1000) / 1000)

/**
 * An area as the message words it: `20% to 38% across and 40% to 58% down`.
 * @param area - the area, as fractions of the picture.
 * @returns the wording.
 */
export function acrossAndDown(area: NoteArea): string {
  return `${percent(area.x)} to ${percent(area.x + area.w)} across and ${percent(area.y)} to ${percent(area.y + area.h)} down`
}

/** The picture a set of notes sits on, as the message names it. */
export interface NotedPicture {
  /** What `generate_image` takes as `reference_image`: an artefact id, or `attached:N` for a picture sent with the message. */
  readonly reference: string
  /** How the message names the picture to the model. */
  readonly label: string
}

/** What opens the tag the message ends with; `generate_image`'s description names the same word. */
export const NOTES_TAG = '[notes '

/**
 * The message the notes become. The model reads it in English whatever the
 * person's language, as it reads the tool's own description.
 * @param picture - the picture the notes sit on.
 * @param notes - the notes, in their numbered order; never empty.
 * @param aspect - the picture's width divided by its height.
 * @returns the message text.
 */
export function notesMessage(picture: NotedPicture, notes: readonly AssetNote[], aspect: number): string {
  const areas = notes.map(note => areaOf(note, aspect))
  const lines = notes.map((note, index) => {
    const area = areaOf(note, aspect)
    return `${String(index + 1)}. ${PLACE_WORDS[placeOf(centreOf(note))]} (${acrossAndDown(area)}): ${note.text}`
  })
  const tag = `${NOTES_TAG}reference_image ${picture.reference}, change_only ${areas.map(area => [area.x, area.y, area.w, area.h].map(fraction).join(' ')).join('; ')}]`
  return [
    `Make a new version of this picture: ${picture.label}.`,
    `Change only what the ${notes.length === 1 ? 'note marks' : `${String(notes.length)} notes mark`} and leave the rest exactly as it is.`,
    ...lines,
    tag,
  ].join('\n')
}

/**
 * A message as the grid shows it: without the tag the notes end with, which is for the tool.
 * @param text - the message.
 * @returns the text a person reads.
 */
export function withoutNotesTag(text: string): string {
  const start = text.lastIndexOf(NOTES_TAG)
  return start === -1 || !text.trimEnd().endsWith(']') ? text : text.slice(0, start).trimEnd()
}
