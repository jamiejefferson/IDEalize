/**
 * Notes on the parts of a 3D model: what one holds, and the message they
 * leave in when the person presses Send.
 * @module @idealize/ui-gallery/client/model-notes
 */

/** A spot on a part, in the part's own axes, so the pin keeps its place while the part moves. */
export interface PartSpot {
  readonly point: readonly [number, number, number]
  readonly normal: readonly [number, number, number]
}

/** One note on one part. */
export interface ModelNote {
  readonly id: number
  /** The part as Blender knows it, with its stable id. */
  readonly part: string
  readonly at: PartSpot
  /** The moment of the animation the note was left on. */
  readonly seconds: number
  readonly camera: readonly number[]
  readonly text: string
}

/** The file the notes are about. */
export interface NotedModel {
  readonly version?: string | undefined
  readonly file: string
  readonly sha256: string
}

/** What opens the tag the message ends with. It is for the model; a person's view of the message leaves it out. */
const TAG = '[3D notes '

/**
 * A part's name as a person reads it: without its stable id, and without underscores.
 * @param part - the part.
 * @returns the name.
 */
export const partLabel = (part: string): string => (part.split(' · ')[0] ?? part).replaceAll('_', ' ')

const round = (value: number): number => Math.round(value * 1000) / 1000

/**
 * The message that carries the notes and whatever the person typed.
 * @param model - the file the notes are about.
 * @param notes - the notes, in their numbered order; never empty.
 * @param typed - the message box's text; may be empty.
 * @returns the message text.
 */
export function modelNotesMessage(model: NotedModel, notes: readonly ModelNote[], typed: string): string {
  const lines = notes.map((note, index) =>
    `${String(index + 1)}. ${partLabel(note.part)}${note.seconds > 0 ? ` (at ${note.seconds.toFixed(1)} s)` : ''}: ${note.text}`)
  const tag = TAG + JSON.stringify({
    task: model.version === undefined
      ? 'Review only. This local GLB has not been added to the scene.'
      : 'Apply these notes to the named parts in Blender.',
    ...model,
    notes: notes.map(({ part, at, seconds, camera }) => ({
      part, at: at.point.map(round), seconds: round(seconds), camera: camera.map(round),
    })),
  }) + ']'
  return [...lines, ...typed.trim() === '' ? [] : ['', typed.trim()], '', tag].join('\n')
}

/**
 * A message as the 3D chat shows it.
 * @param text - the message as sent.
 * @returns the text without the tag the notes end with.
 */
export function withoutModelTag(text: string): string {
  const start = text.lastIndexOf(TAG)
  return start === -1 || !text.trimEnd().endsWith(']') ? text : text.slice(0, start).trimEnd()
}
