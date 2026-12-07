/**
 * The notes a person drops on an opened clip, and the message they become
 * (JJ, 2 Dec 2026: "clip: notes at a moment and a position on screen"). A
 * note is a mark on the clip's timeline, a line of text and, when the person
 * pointed at something, a position in the picture. The timeline mark is a
 * section, with a start and an end in seconds, or one moment.
 *
 * Sending the notes posts one message on the chat. It lists each change in
 * words for the chat's model and ends with a `[notes …]` tag that carries the
 * clip's artefact id and one entry per note: the section in seconds, followed
 * by the area the position stands for when the note has one. The tool re-makes
 * those sections and keeps the clip's own frames outside them. No code in this
 * module draws anything.
 * @module @idealize/ui-gallery/client/clip-notes
 */

import { acrossAndDown, areaOf, fraction, NOTES_TAG, PLACE_WORDS, placeOf } from './notes.ts'
import type { NoteArea, NotePoint } from './notes.ts'
import { draggedBy, sectionOf, whenOf } from './sound-notes.ts'
import type { SoundGrip, SoundSection } from './sound-notes.ts'

/**
 * One note: when it applies, where in the picture it points, and what should
 * change. Exactly one of `at` and `section` is set; `point` is set when the
 * person pointed at something.
 */
export interface ClipNote {
  readonly id: number
  readonly text: string
  /** A moment note's time, in seconds. */
  readonly at?: number
  readonly section?: SoundSection
  /** The thing the note points at, as fractions of the picture's width and height. */
  readonly point?: NotePoint
}

/** A mark with no text yet: what the editor at the mark is writing. */
export type ClipMark = Pick<ClipNote, 'at' | 'section' | 'point'>

/**
 * The area the tool changes for a note that points at something: the square a
 * picture's pin stands for, around the note's position.
 * @param note - the note or the mark.
 * @param aspect - the clip's width divided by its height.
 * @returns the area as fractions of the picture, or undefined when the note has no position.
 */
export function clipAreaOf(note: Pick<ClipNote, 'point'>, aspect: number): NoteArea | undefined {
  return note.point === undefined ? undefined : areaOf({ point: note.point }, aspect)
}

/**
 * Whether a note's stretch of the clip covers a moment, so its pin is drawn over the picture then.
 * @param note - the note or the mark.
 * @param moment - the playhead's time in seconds.
 * @param duration - the clip's length in seconds.
 * @returns true inside the note's section, ends included.
 */
export function covers(note: Pick<ClipNote, 'at' | 'section'>, moment: number, duration: number): boolean {
  const { start, end } = sectionOf(note, duration)
  return moment >= start && moment <= end
}

/**
 * A note changed by a drag along the timeline, kept inside the clip; its position in the picture stays.
 * @param note - the note being dragged.
 * @param grip - what the drag holds.
 * @param by - how far the pointer moved, in seconds.
 * @param duration - the clip's length in seconds.
 * @returns the note at its new time.
 */
export function clipDraggedBy(note: ClipNote, grip: SoundGrip, by: number, duration: number): ClipNote {
  return { ...note, ...draggedBy(note, grip, by, duration) }
}

/** The shortest stretch of a clip the editing tool re-makes, in seconds; `edit_video` refuses a shorter one. */
export const MIN_CLIP_SECTION = 0.4

/**
 * A section widened to the shortest the tool takes, about its own middle and
 * kept inside the clip. A quick drag marks a third of a second, and the first
 * message with one was refused (4 Dec 2026).
 * @param section - the section in seconds.
 * @param section.start - where it starts.
 * @param section.end - where it ends.
 * @param duration - the clip's length in seconds.
 * @returns the section, at least {@link MIN_CLIP_SECTION} long when the clip is.
 */
export function longEnough(section: { start: number; end: number }, duration: number): { start: number; end: number } {
  const short = MIN_CLIP_SECTION - (section.end - section.start)
  if (short <= 0) return section
  const start = Math.max(0, Math.min(section.start - short / 2, duration - MIN_CLIP_SECTION))
  const round = (value: number): number => Math.round(value * 100) / 100
  return { start: round(start), end: round(Math.min(duration, start + MIN_CLIP_SECTION)) }
}

/** The clip a set of notes sits on, as the message names it. */
export interface NotedClip {
  /** What the tool takes as `reference_video`: an artefact id. */
  readonly reference: string
  /** How the message names the clip to the model. */
  readonly label: string
}

/**
 * The message the notes become. The model reads it in English whatever the
 * person's language, as it reads the tool's own description.
 * @param clip - the clip the notes sit on.
 * @param notes - the notes, in their numbered order; never empty.
 * @param duration - the clip's length in seconds.
 * @param aspect - the clip's width divided by its height.
 * @returns the message text.
 */
export function clipNotesMessage(clip: NotedClip, notes: readonly ClipNote[], duration: number, aspect: number): string {
  const lines: string[] = []
  const entries: string[] = []
  for (const [index, note] of notes.entries()) {
    const { start, end } = longEnough(sectionOf(note, duration), duration)
    const when = `${whenOf(note)} (${String(start)} to ${String(end)} seconds)`
    const area = clipAreaOf(note, aspect)
    if (area === undefined) {
      lines.push(`${String(index + 1)}. ${when}: ${note.text}`)
      entries.push(`${String(start)} ${String(end)}`)
      continue
    }
    lines.push(`${String(index + 1)}. ${when}, ${PLACE_WORDS[placeOf(note.point as NotePoint)]} (${acrossAndDown(area)}): ${note.text}`)
    entries.push([String(start), String(end), ...[area.x, area.y, area.w, area.h].map(fraction)].join(' '))
  }
  return [
    `Make a new version of this clip: ${clip.label}.`,
    `Change only what the ${notes.length === 1 ? 'note marks' : `${String(notes.length)} notes mark`} and leave the rest exactly as it is.`,
    ...lines,
    `${NOTES_TAG}reference_video ${clip.reference}, change_only ${entries.join('; ')}]`,
  ].join('\n')
}
