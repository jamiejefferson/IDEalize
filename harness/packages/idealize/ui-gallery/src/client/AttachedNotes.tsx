/**
 * Notes on a picture the person added to the chat box (JJ, 2 Dec 2026: "i want
 * to be able to do the targetted notes on an image that i've added to the chat
 * if i click to zoom in - not just one i've generated"). The chat box announces
 * a click on one of its thumbnails as a cancellable document event; while a
 * Studio chat is on screen this module cancels it and opens the picture with
 * the notes layer in place of the plain preview. Send posts the notes with the
 * chat box's pictures in one message, and the tag names the picture by its
 * place in that message (`attached:N`), which `generate_image` reads.
 * @module @idealize/ui-gallery/client/AttachedNotes
 */

import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { MarkLayer, NoteEditor, NotesPanel, whereLabel } from './AssetNotes.tsx'
import type { NoteDraft } from './AssetNotes.tsx'
import { movedBy, notesMessage } from './notes.ts'
import type { AssetNote } from './notes.ts'
import css from './GalleryView.module.css'

type Translate = PropsLocale<'idealize-gallery'>['t']

/** The document event the chat box raises when one of its thumbnails is clicked. */
export const OPEN_PICTURE_EVENT = 'idealize:open-picture'

/** What the chat box says about the clicked picture. */
export interface OpenPictureDetail {
  /** The picture's address in the page. */
  readonly src: string
  /** Its display name. */
  readonly name: string
  /** Its place among the chat box's pictures, counted from 1. */
  readonly index: number
  /** Send this text with the chat box's pictures as one message. */
  readonly send: (text: string) => void
}

/** The opened picture with its notes; unmounting it drops them. */
function AttachedSheet({ picture, close, t }: { picture: OpenPictureDetail; close: () => void; t: Translate }): ReactNode {
  const [notes, setNotes] = useState<readonly AssetNote[]>([])
  const [nextId, setNextId] = useState(1)
  const [selected, setSelected] = useState<number | null>(null)
  const [draft, setDraft] = useState<NoteDraft | null>(null)
  const [aspect, setAspect] = useState(1)
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [close])
  const title = t('notes.attached.title', { name: picture.name })
  return (
    <div className={`${css.enlarged} ${css.attachedSheet}`} role="dialog" aria-modal="true" aria-label={title} onClick={close} data-attached-notes="">
      <div className={css.enlargedBody} onClick={(event) => { event.stopPropagation() }}>
        <div className={css.largeWell}>
          <div className={css.markStage} data-note-stage="">
            <img
              className={css.largeImage}
              src={picture.src}
              alt={picture.name}
              draggable={false}
              onLoad={(event) => { setAspect(event.currentTarget.naturalWidth / (event.currentTarget.naturalHeight || 1) || 1) }}
            />
            <MarkLayer
              notes={notes}
              selected={selected}
              draft={draft}
              aspect={aspect}
              onMark={setDraft}
              onSelect={setSelected}
              onMove={(id, dx, dy) => { setNotes(notes.map(note => note.id === id ? movedBy(note, dx, dy) : note)) }}
              onDismiss={() => { setDraft(null) }}
              t={t}
            />
          </div>
        </div>
        <aside className={css.details}>
          <div className={css.attachedHead}>
            <p className={css.attachedName}>{picture.name}</p>
            <button type="button" className={css.close} onClick={close} data-attached-close="">{t('gallery.close')}</button>
          </div>
          <NotesPanel
            notes={notes}
            selected={selected}
            sending={false}
            failed={false}
            attached
            where={note => whereLabel(note, t)}
            onSelect={setSelected}
            onText={(id, text) => { setNotes(notes.map(note => note.id === id ? { ...note, text } : note)) }}
            onDelete={(id) => { setNotes(notes.filter(note => note.id !== id)) }}
            onSend={() => {
              picture.send(notesMessage(
                { reference: `attached:${String(picture.index)}`, label: `picture ${String(picture.index)} attached to this message (${picture.name})` },
                notes, aspect,
              ))
              close()
            }}
            t={t}
          />
        </aside>
      </div>
      {draft !== null && (
        <NoteEditor
          draft={draft}
          where={whereLabel(draft.mark, t)}
          onCancel={() => { setDraft(null) }}
          onAdd={(text) => {
            setNotes([...notes, { id: nextId, text, ...draft.mark }])
            setSelected(nextId)
            setNextId(nextId + 1)
            setDraft(null)
          }}
          t={t}
        />
      )}
    </div>
  )
}

/**
 * Takes a click on a chat box thumbnail and opens the picture with the notes layer.
 * @param props - bound copy.
 * @param props.t - translate for the `idealize-gallery` namespace.
 * @returns the open sheet on the document body, or nothing while no picture is open.
 */
export function AttachedNotes({ t }: { t: Translate }): ReactNode {
  const [picture, setPicture] = useState<OpenPictureDetail | null>(null)
  useEffect(() => {
    const onOpen = (event: Event): void => {
      // Cancelling tells the chat box not to open its own preview.
      event.preventDefault()
      setPicture((event as CustomEvent<OpenPictureDetail>).detail)
    }
    document.addEventListener(OPEN_PICTURE_EVENT, onOpen)
    return () => { document.removeEventListener(OPEN_PICTURE_EVENT, onOpen) }
  }, [])
  if (picture === null) return null
  return createPortal(<AttachedSheet picture={picture} close={() => { setPicture(null) }} t={t} />, document.body)
}
