/**
 * The notes a person drops on an opened sound, and the message they become
 * (JJ, 2 Dec 2026: "sound: timeline points… timeline: in-out sections"). A
 * note is a mark on the sound's timeline and a line of text. A mark is a
 * section, with a start and an end in seconds, or a point at one moment.
 *
 * Sending the notes posts one message on the chat. It lists each change in
 * words for the chat's model and ends with a `[notes …]` tag that carries the
 * sound's artefact id and one section per note, in seconds; `generate_audio`
 * passes those sections through as `change_only`, and the tool keeps the
 * original sound outside them. No code in this module draws anything.
 * @module @idealize/ui-gallery/client/sound-notes
 */

import { NOTES_TAG } from './notes.ts'

/** A stretch of the sound, in seconds from its start. */
export interface SoundSection {
  readonly start: number
  readonly end: number
}

/** One note: when it applies, and what should change there. Exactly one of `at` and `section` is set. */
export interface SoundNote {
  readonly id: number
  readonly text: string
  /** A point note's moment, in seconds. */
  readonly at?: number
  readonly section?: SoundSection
}

/** A mark with no text yet: what the editor at the mark is writing. */
export type SoundMark = { readonly at: number } | { readonly section: SoundSection }

/**
 * How far a point note reaches to each side, in seconds. A point names a
 * moment and the tool needs a section, so a point stands for this much sound
 * around it; the view draws that stretch.
 */
export const POINT_REACH = 1

/** The shortest drag, in seconds, that marks a section; a shorter one is a click. */
export const MIN_SECTION = 0.25

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))
const rounded = (value: number): number => Math.round(value * 100) / 100

/**
 * A moment as a clock reading: `0:04`, `1:12`.
 * @param seconds - the moment, in seconds.
 * @returns minutes and two-digit seconds.
 */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds))
  return `${String(Math.floor(whole / 60))}:${String(whole % 60).padStart(2, '0')}`
}

/**
 * The section the tool changes for one note: the marked section as it is, or
 * the stretch a point stands for, cut to the sound's length and rounded to
 * hundredths of a second. The end is always after the start.
 * @param note - the note or the mark.
 * @param duration - the sound's length in seconds.
 * @returns the section.
 */
export function sectionOf(note: Pick<SoundNote, 'at' | 'section'>, duration: number): SoundSection {
  const at = note.at ?? 0
  const raw = note.section ?? { start: at - POINT_REACH, end: at + POINT_REACH }
  const end = rounded(clamp(raw.end, 0, duration))
  const start = Math.min(rounded(clamp(raw.start, 0, duration)), end)
  // A section rounded away to nothing still names a hundredth of a second.
  return start < end ? { start, end } : { start: Math.max(0, rounded(end - 0.01)), end: Math.max(end, 0.01) }
}

/**
 * The mark a press and release on the timeline makes: a section when the
 * pointer travelled, nothing otherwise (a plain click moves the playhead).
 * @param from - the moment the pointer went down at.
 * @param to - the moment it came up at.
 * @returns the section, or undefined for a click.
 */
export function sectionBetween(from: number, to: number): SoundSection | undefined {
  const section = { start: Math.min(from, to), end: Math.max(from, to) }
  return section.end - section.start >= MIN_SECTION ? section : undefined
}

/** Which part of a mark a drag holds: all of it, or one edge of a section. */
export type SoundGrip = 'whole' | 'start' | 'end'

/**
 * A note changed by a drag, kept inside the sound. Dragging the whole mark
 * moves it; dragging an edge of a section moves that edge, never past the
 * other one.
 * @param note - the note being dragged.
 * @param grip - what the drag holds.
 * @param by - how far the pointer moved, in seconds.
 * @param duration - the sound's length in seconds.
 * @returns the note at its new place.
 */
export function draggedBy(note: SoundNote, grip: SoundGrip, by: number, duration: number): SoundNote {
  if (note.section === undefined) return { ...note, at: clamp((note.at ?? 0) + by, 0, duration) }
  const { start, end } = note.section
  if (grip === 'start') return { ...note, section: { start: clamp(start + by, 0, end - MIN_SECTION), end } }
  if (grip === 'end') return { ...note, section: { start, end: clamp(end + by, start + MIN_SECTION, duration) } }
  const moved = clamp(start + by, 0, Math.max(0, duration - (end - start)))
  return { ...note, section: { start: moved, end: moved + (end - start) } }
}

/**
 * When a note applies, as the message and the list state it: `0:04 to 0:09`
 * for a section, `at 0:12` for a point, each to the nearest second.
 * @param note - the note or the mark.
 * @returns the reading.
 */
export function whenOf(note: Pick<SoundNote, 'at' | 'section'>): string {
  const nearest = (seconds: number): string => clock(Math.round(seconds))
  return note.section === undefined ? `at ${nearest(note.at ?? 0)}` : `${nearest(note.section.start)} to ${nearest(note.section.end)}`
}

/**
 * The moment the playhead moves to when a note is picked: a section's start, or a point's moment.
 * @param note - the note.
 * @returns the moment, in seconds.
 */
export function startOf(note: Pick<SoundNote, 'at' | 'section'>): number {
  return note.section?.start ?? note.at ?? 0
}

/** The sound a set of notes sits on, as the message names it. */
export interface NotedSound {
  /** What `generate_audio` takes as `reference_audio`: an artefact id. */
  readonly reference: string
  /** How the message names the sound to the model. */
  readonly label: string
}

/**
 * The message the notes become. The model reads it in English whatever the
 * person's language, as it reads the tool's own description.
 * @param sound - the sound the notes sit on.
 * @param notes - the notes, in their numbered order; never empty.
 * @param duration - the sound's length in seconds.
 * @returns the message text.
 */
export function soundNotesMessage(sound: NotedSound, notes: readonly SoundNote[], duration: number): string {
  const sections = notes.map(note => sectionOf(note, duration))
  const lines = notes.map((note, index) => {
    const { start, end } = sectionOf(note, duration)
    return `${String(index + 1)}. ${whenOf(note)} (${String(start)} to ${String(end)} seconds): ${note.text}`
  })
  const tag = `${NOTES_TAG}reference_audio ${sound.reference}, change_only ${sections.map(section => `${String(section.start)} ${String(section.end)}`).join('; ')}]`
  return [
    `Make a new version of this sound: ${sound.label}.`,
    `Change only what the ${notes.length === 1 ? 'note marks' : `${String(notes.length)} notes mark`} and leave the rest exactly as it is.`,
    ...lines,
    tag,
  ].join('\n')
}

/**
 * Reduce a sound's samples to the heights a waveform is drawn from: the
 * loudest sample of each equal stretch, scaled so the loudest stretch is 1.
 * @param samples - one channel of samples, each from -1 to 1.
 * @param count - how many heights to return.
 * @returns the heights, each from 0 to 1; all 0 for silence or no samples.
 */
export function peaksOf(samples: ArrayLike<number>, count: number): number[] {
  const peaks = Array.from({ length: count }, () => 0)
  const span = samples.length / count
  for (let index = 0; index < samples.length; index += 1) {
    const bucket = Math.min(count - 1, Math.floor(index / span))
    peaks[bucket] = Math.max(peaks[bucket] as number, Math.abs(samples[index] as number))
  }
  const loudest = Math.max(0, ...peaks)
  return loudest === 0 ? peaks : peaks.map(peak => peak / loudest)
}
