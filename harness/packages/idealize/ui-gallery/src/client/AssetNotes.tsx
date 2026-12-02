/**
 * The notes layer of an opened picture: the marks drawn over it, the box a
 * note is typed in at its mark, and the list beside the picture with the
 * button that sends them. A click on the picture drops a numbered pin, a drag
 * marks an area, and an existing mark drags to a new place. The marks and the
 * message they become are `notes.ts`'s; this module draws them and reports
 * what the person did.
 * @module @idealize/ui-gallery/client/AssetNotes
 */

import { useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { areaOf, centreOf, markBetween, placeOf } from './notes.ts'
import type { AssetNote, NoteMark, NotePoint } from './notes.ts'
import css from './GalleryView.module.css'

type Translate = PropsLocale<'idealize-gallery'>['t']

/** A mark waiting for its text, and where on the screen its editor opens. */
export interface NoteDraft {
  readonly mark: NoteMark
  readonly at: { readonly x: number; readonly y: number }
}

/**
 * Where a picture's note sits, in the person's words: "Point, top left".
 * @param note - the note or the mark.
 * @param t - the plugin's translator.
 * @returns the label.
 */
export function whereLabel(note: Pick<AssetNote, 'point' | 'area'>, t: Translate): string {
  const place = t(`notes.place.${placeOf(centreOf(note))}`)
  return note.area === undefined ? t('notes.where.point', { place }) : t('notes.where.area', { place })
}

const percent = (value: number): string => `${(value * 100).toFixed(3)}%`

/** What the pointer is doing between a press and its release. */
type Gesture =
  | { readonly kind: 'draw'; readonly from: NotePoint; readonly to: NotePoint }
  | { readonly kind: 'move'; readonly id: number; readonly last: NotePoint }

/** One mark's drawing: an area with its number in the corner, or a pin with the ring of the area it stands for. */
function Mark({ mark, number, aspect, selected, draft, id }: {
  mark: Pick<AssetNote, 'point' | 'area'>
  number: number
  aspect: number
  selected: boolean
  draft: boolean
  id?: number
}): ReactNode {
  const area = areaOf(mark, aspect)
  const state = { 'data-note-mark': id, 'data-note-selected': selected ? '' : undefined, 'data-note-draft': draft ? '' : undefined }
  const box = { left: percent(area.x), top: percent(area.y), width: percent(area.w), height: percent(area.h) }
  if (mark.area !== undefined) {
    return <div className={css.noteArea} style={box} {...state}><b className={css.noteAreaNumber}>{number}</b></div>
  }
  const centre = centreOf(mark)
  return (
    <>
      <div className={css.noteReach} style={box} data-note-reach="" />
      <div className={css.notePin} style={{ left: percent(centre.x), top: percent(centre.y) }} {...state}>{number}</div>
    </>
  )
}

/**
 * The marks over the picture, and the gestures that make and move them.
 * @param props - the notes, the open draft, and the picture's width over its height.
 * @param props.onMark - a new mark was drawn; the screen point is where its editor opens.
 * @param props.onSelect - a mark was pressed.
 * @param props.onMove - a mark was dragged by this much, as fractions of the picture.
 * @param props.onDismiss - the picture was pressed while a draft was open.
 * @returns the layer, sized to the picture it sits on.
 */
export function MarkLayer({ notes, selected, draft, aspect, onMark, onSelect, onMove, onDismiss, t }: {
  notes: readonly AssetNote[]
  selected: number | null
  draft: NoteDraft | null
  aspect: number
  onMark: (draft: NoteDraft) => void
  onSelect: (id: number) => void
  onMove: (id: number, dx: number, dy: number) => void
  onDismiss: () => void
  t: Translate
}): ReactNode {
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const pointOf = (event: ReactMouseEvent<HTMLDivElement>): NotePoint => {
    const box = event.currentTarget.getBoundingClientRect()
    const within = (value: number): number => Math.min(1, Math.max(0, value))
    return { x: within((event.clientX - box.left) / (box.width || 1)), y: within((event.clientY - box.top) / (box.height || 1)) }
  }
  const press = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    if (draft !== null) {
      onDismiss()
      return
    }
    const at = pointOf(event)
    const hit = (event.target as HTMLElement).closest('[data-note-mark]')?.getAttribute('data-note-mark')
    if (hit !== null && hit !== undefined) {
      onSelect(Number(hit))
      setGesture({ kind: 'move', id: Number(hit), last: at })
      return
    }
    setGesture({ kind: 'draw', from: at, to: at })
  }
  const travel = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (gesture === null) return
    const at = pointOf(event)
    if (gesture.kind === 'draw') {
      setGesture({ ...gesture, to: at })
      return
    }
    onMove(gesture.id, at.x - gesture.last.x, at.y - gesture.last.y)
    setGesture({ ...gesture, last: at })
  }
  const release = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (gesture?.kind === 'draw') onMark({ mark: markBetween(gesture.from, pointOf(event)), at: { x: event.clientX, y: event.clientY } })
    setGesture(null)
  }
  const drawing = gesture?.kind === 'draw' ? markBetween(gesture.from, gesture.to) : undefined
  return (
    <div
      className={css.markLayer}
      onMouseDown={press}
      onMouseMove={travel}
      onMouseUp={release}
      onMouseLeave={() => { setGesture(null) }}
      data-note-layer=""
    >
      {notes.map((note, index) => (
        <Mark key={note.id} mark={note} number={index + 1} aspect={aspect} selected={note.id === selected} draft={false} id={note.id} />
      ))}
      {draft !== null && <Mark mark={draft.mark} number={notes.length + 1} aspect={aspect} selected={false} draft />}
      {drawing !== undefined && 'area' in drawing && <Mark mark={drawing} number={notes.length + 1} aspect={aspect} selected={false} draft />}
      {notes.length === 0 && draft === null && gesture === null && <span className={css.markHint} data-note-hint="">{t('notes.hint')}</span>}
    </div>
  )
}

/**
 * The box a note is typed in, opened at its mark. Enter adds the note,
 * Escape and Cancel drop the mark, and an empty note is never added.
 * @param props - the draft and the two outcomes.
 * @param props.draft - where on the screen the mark is.
 * @param props.where - the mark's place or time, in the person's words.
 * @returns the editor, fixed over the page.
 */
export function NoteEditor({ draft, where, onAdd, onCancel, t }: {
  draft: Pick<NoteDraft, 'at'>
  where: string
  onAdd: (text: string) => void
  onCancel: () => void
  t: Translate
}): ReactNode {
  const [text, setText] = useState('')
  const ready = text.trim() !== ''
  const left = Math.max(12, Math.min(draft.at.x + 18, window.innerWidth - 302))
  const top = Math.max(12, Math.min(draft.at.y - 48, window.innerHeight - 170))
  return (
    <div className={css.noteEditor} style={{ left, top }} onClick={(event) => { event.stopPropagation() }} data-note-editor="">
      <div className={css.noteWhere}>{where}</div>
      <textarea
        className={css.noteEditorText}
        autoFocus
        value={text}
        placeholder={t('notes.placeholder')}
        aria-label={t('notes.placeholder')}
        onChange={(event) => { setText(event.target.value) }}
        onKeyDown={(event) => {
          // The enlarged view closes on Escape; here Escape only drops this mark.
          event.stopPropagation()
          if (event.key === 'Escape') onCancel()
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            if (ready) onAdd(text.trim())
          }
        }}
      />
      <div className={css.noteEditorActions}>
        <button type="button" className={css.detailVerdict} onClick={onCancel} data-note-cancel="">{t('notes.cancel')}</button>
        <button type="button" className={css.noteAdd} disabled={!ready} onClick={() => { onAdd(text.trim()) }} data-note-add="">{t('notes.add')}</button>
      </div>
    </div>
  )
}

/**
 * The notes beside a picture or a sound: each with its number, its place or
 * time and its text, which edits in place; what stays untouched; and the
 * button that sends them.
 * @param props - the notes and what the person can do with them.
 * @param props.failed - whether the last send was refused.
 * @param props.attached - whether the picture waits in the chat box, so Send posts it along with the notes.
 * @param props.where - each note's place or time, in the person's words.
 * @param props.hint - how to drop a first note; the picture's wording when left out.
 * @param props.keep - what stays untouched; the picture's wording when left out.
 * @returns the panel.
 */
export function NotesPanel<Note extends { readonly id: number; readonly text: string }>({
  notes, selected, sending, failed, attached = false, where, hint, keep, onSelect, onText, onDelete, onSend, t,
}: {
  notes: readonly Note[]
  selected: number | null
  sending: boolean
  failed: boolean
  attached?: boolean
  where: (note: Note) => string
  hint?: string
  keep?: string
  onSelect: (id: number) => void
  onText: (id: number, text: string) => void
  onDelete: (id: number) => void
  onSend: () => void
  t: Translate
}): ReactNode {
  const sendable = notes.length > 0 && notes.every(note => note.text.trim() !== '') && !sending
  const label = sending
    ? t('notes.sending')
    : notes.length === 0
      ? t('notes.send.none')
      : notes.length === 1
        ? t(attached ? 'notes.attached.send.one' : 'notes.send.one')
        : t(attached ? 'notes.attached.send.many' : 'notes.send.many', { count: notes.length })
  return (
    <section className={css.notes} data-notes="">
      <h3 className={css.notesTitle}>{t('notes.title')}</h3>
      {notes.length === 0 && <p className={css.notesEmpty}>{hint ?? t('notes.hint')}</p>}
      {notes.map((note, index) => (
        <div
          key={note.id}
          className={css.note}
          data-note={note.id}
          data-note-selected={note.id === selected ? '' : undefined}
          onClick={() => { onSelect(note.id) }}
        >
          <span className={css.noteNumber}>{index + 1}</span>
          <div className={css.noteBody}>
            <div className={css.noteWhere}>{where(note)}</div>
            <textarea
              className={css.noteText}
              rows={1}
              value={note.text}
              aria-label={t('notes.label', { number: index + 1 })}
              onFocus={() => { onSelect(note.id) }}
              onChange={(event) => { onText(note.id, event.target.value) }}
              onKeyDown={(event) => { event.stopPropagation() }}
            />
          </div>
          <button
            type="button"
            className={css.noteDelete}
            aria-label={t('notes.delete', { number: index + 1 })}
            onClick={(event) => { event.stopPropagation(); onDelete(note.id) }}
            data-note-delete={note.id}
          >
            ×
          </button>
        </div>
      ))}
      <p className={css.notesKeep}>{keep ?? t('notes.keep')}</p>
      <button type="button" className={css.notesSend} disabled={!sendable} onClick={onSend} data-notes-send="">{label}</button>
      {failed && <span className={css.retryError} role="status" data-notes-failed="">{t('notes.send.failed')}</span>}
    </section>
  )
}
