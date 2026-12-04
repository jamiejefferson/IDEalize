/**
 * The opened view of a clip: the clip with Play and a clock, a filmstrip of
 * its frames with a playhead, the sections a person marks along it, the pins
 * dropped on the picture, the box a note is typed in, and the list beside it
 * with the button that sends them. A drag along the filmstrip marks a section,
 * a click on the picture pauses the clip and drops a pin at that moment and
 * position, a click on the picture while a section is picked points that
 * section at one thing, and `N` drops a note at the playhead. The marks and
 * the message they become are `clip-notes.ts`'s; this module draws them and
 * reports what the person did.
 * @module @idealize/ui-gallery/client/ClipNotes
 */

import { useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { NoteEditor, NotesPanel } from './AssetNotes.tsx'
import { clipDraggedBy, clipNotesMessage, covers } from './clip-notes.ts'
import type { ClipMark, ClipNote } from './clip-notes.ts'
import { areaOf, placeOf } from './notes.ts'
import type { NotePoint } from './notes.ts'
import { Mark } from './SoundNotes.tsx'
import { clock, sectionBetween, startOf, whenOf } from './sound-notes.ts'
import type { SoundGrip } from './sound-notes.ts'
import css from './GalleryView.module.css'

type Translate = PropsLocale<'idealize-gallery'>['t']

/** How many frames the filmstrip shows, evenly spaced along the clip. */
export const STRIP_FRAMES = 10

/** A mark waiting for its text, and where on the screen its editor opens. */
interface ClipDraft {
  readonly mark: ClipMark
  readonly at: { readonly x: number; readonly y: number }
}

/** The notes a person has dropped on one clip, and the id its next note takes. */
export interface ClipNotesOf {
  readonly notes: readonly ClipNote[]
  readonly nextId: number
}

/** A clip nobody has marked yet. */
export const NO_CLIP_NOTES: ClipNotesOf = { notes: [], nextId: 1 }

/** What the pointer is doing on the filmstrip between a press and its release. */
type Gesture =
  | { readonly kind: 'draw'; readonly from: number; readonly to: number }
  | { readonly kind: 'move'; readonly id: number; readonly grip: SoundGrip; readonly last: number }

const percent = (value: number): string => `${String(Math.round(value * 100000) / 1000)}%`

/**
 * When a clip's note applies and where it points, in the person's words: `0:04 to 0:09, top left`.
 * @param note - the note or the mark.
 * @param t - the plugin's translator.
 * @returns the label.
 */
export function clipWhere(note: ClipMark, t: Translate): string {
  return note.point === undefined ? whenOf(note) : `${whenOf(note)}, ${t(`notes.place.${placeOf(note.point)}`)}`
}

/** One position's drawing over the picture: the pin with its number, and the ring of the area it stands for. */
function Pin({ point, number, aspect, selected, draft, id }: {
  point: NotePoint
  number: number
  aspect: number
  selected: boolean
  draft: boolean
  id?: number
}): ReactNode {
  const area = areaOf({ point }, aspect)
  return (
    <>
      <div
        className={css.noteReach}
        style={{ left: percent(area.x), top: percent(area.y), width: percent(area.w), height: percent(area.h) }}
        data-note-reach=""
      />
      <div
        className={css.notePin}
        style={{ left: percent(point.x), top: percent(point.y) }}
        data-clip-pin={id}
        data-note-selected={selected ? '' : undefined}
        data-note-draft={draft ? '' : undefined}
      >
        {number}
      </div>
    </>
  )
}

/**
 * The opened view of one clip, with its notes.
 * @param props - the clip, its held notes and what the person can do.
 * @param props.id - the clip's artefact id, which the notes message names.
 * @param props.src - the clip's address.
 * @param props.prompt - what the clip was asked for, as the dialog's name.
 * @param props.label - how the message names the clip to the model.
 * @param props.held - the notes dropped so far; the grid keeps them while the view is shut.
 * @param props.hold - replace the held notes.
 * @param props.send - post the notes message; resolves null when sent, or the reason it was refused.
 * @param props.close - shut the view.
 * @param props.details - the clip's copy and actions, shown above the notes.
 * @returns the dialog.
 */
export function ClipSheet({ id, src, prompt, label, held, hold, send, close, details, t }: {
  id: string
  src: string
  prompt: string
  label: string
  held: ClipNotesOf
  hold: (next: ClipNotesOf) => void
  send: (text: string) => Promise<string | null>
  close: () => void
  details: ReactNode
  t: Translate
}): ReactNode {
  const [duration, setDuration] = useState(0)
  // A pin stands for a square of pixels, so the clip's own proportions are read once it loads.
  const [aspect, setAspect] = useState(16 / 9)
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [selected, setSelected] = useState<number | null>(null)
  const [draft, setDraft] = useState<ClipDraft | null>(null)
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState(false)
  const video = useRef<HTMLVideoElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  const { notes } = held

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  // Read on every key press, so the listener is bound once and still sees the latest state.
  const drop = (): void => {
    if (draft !== null || duration <= 0) return
    const box = (track.current as HTMLDivElement).getBoundingClientRect()
    setDraft({ mark: { at: time }, at: { x: box.left + box.width * (time / duration), y: box.top } })
  }
  const keyed = useRef({ close, drop })
  keyed.current = { close, drop }
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') keyed.current.close()
      const typing = event.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(event.target.tagName)
      if ((event.key === 'n' || event.key === 'N') && !typing) keyed.current.drop()
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [])

  const change = (next: readonly ClipNote[]): void => { hold({ ...held, notes: next }) }
  const seek = (moment: number): void => {
    ;(video.current as HTMLVideoElement).currentTime = moment
    setTime(moment)
  }
  const pick = (note: number): void => {
    setSelected(note)
    // The list only offers notes that are held.
    seek(startOf(notes.find(one => one.id === note) as ClipNote))
  }
  const momentOf = (event: ReactMouseEvent<HTMLDivElement>): number => {
    const box = event.currentTarget.getBoundingClientRect()
    return Math.min(1, Math.max(0, (event.clientX - box.left) / Math.max(1, box.width))) * duration
  }
  const press = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    if (draft !== null) {
      setDraft(null)
      return
    }
    if (duration <= 0) return
    const at = momentOf(event)
    const target = event.target as HTMLElement
    const hit = target.closest('[data-sound-section]')?.getAttribute('data-sound-section')
    if (hit !== null && hit !== undefined) {
      setSelected(Number(hit))
      setGesture({ kind: 'move', id: Number(hit), grip: (target.getAttribute('data-sound-edge') ?? 'whole') as SoundGrip, last: at })
      return
    }
    setGesture({ kind: 'draw', from: at, to: at })
  }
  const travel = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (gesture === null) return
    const at = momentOf(event)
    if (gesture.kind === 'draw') {
      setGesture({ ...gesture, to: at })
      return
    }
    change(notes.map(note => note.id === gesture.id ? clipDraggedBy(note, gesture.grip, at - gesture.last, duration) : note))
    setGesture({ ...gesture, last: at })
  }
  const release = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (gesture?.kind === 'draw') {
      const at = momentOf(event)
      const section = sectionBetween(gesture.from, at)
      if (section === undefined) {
        // A press without travel is a click: it moves the playhead and lets go of the picked note.
        seek(at)
        setSelected(null)
      } else {
        setDraft({ mark: { section }, at: { x: event.clientX, y: event.currentTarget.getBoundingClientRect().top } })
      }
    }
    setGesture(null)
  }
  const point = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (draft !== null) {
      setDraft(null)
      return
    }
    if (duration <= 0) return
    const pressed = (event.target as HTMLElement).getAttribute('data-clip-pin')
    if (pressed !== null) {
      setSelected(Number(pressed))
      return
    }
    const box = event.currentTarget.getBoundingClientRect()
    const within = (value: number, size: number): number => Math.min(1, Math.max(0, value / Math.max(1, size)))
    const at = { x: within(event.clientX - box.left, box.width), y: within(event.clientY - box.top, box.height) }
    const chosen = notes.find(note => note.id === selected)
    if (chosen?.section !== undefined && covers(chosen, time, duration)) {
      // A picked section showing one of its own frames is pointed at one thing; it stays a section.
      change(notes.map(note => note.id === chosen.id ? { ...note, point: at } : note))
      return
    }
    ;(video.current as HTMLVideoElement).pause()
    setDraft({ mark: { at: time, point: at }, at: { x: event.clientX, y: event.clientY } })
  }
  const sendNotes = (): void => {
    setSending(true)
    setFailed(false)
    void send(clipNotesMessage({ reference: id, label }, notes, duration, aspect)).then((reason) => {
      if (reason === null) {
        hold(NO_CLIP_NOTES)
        close()
        return
      }
      if (!alive.current) return
      setSending(false)
      setFailed(true)
    })
  }
  const drawing = gesture?.kind === 'draw' ? sectionBetween(gesture.from, gesture.to) : undefined
  const hint = t('clip.notes.hint')
  return (
    <div className={css.enlarged} role="dialog" aria-modal="true" aria-label={prompt} data-gallery-enlarged={id} onClick={close}>
      <div className={css.enlargedBody} onClick={(event) => { event.stopPropagation() }}>
        <div className={`${css.largeWell} ${css.clipStage}`} data-clip-stage="">
          <div className={`${css.markStage} ${css.clipPicture}`}>
            <video
              ref={video}
              className={`${css.largeVideo} ${css.clipVideo}`}
              src={src}
              autoPlay
              playsInline
              preload="auto"
              aria-label={prompt}
              onLoadedMetadata={(event) => {
                const player = event.currentTarget
                if (Number.isFinite(player.duration)) setDuration(player.duration)
                if (player.videoWidth > 0 && player.videoHeight > 0) setAspect(player.videoWidth / player.videoHeight)
              }}
              onTimeUpdate={(event) => { setTime(event.currentTarget.currentTime) }}
              onPlay={() => { setPlaying(true) }}
              onPause={() => { setPlaying(false) }}
              data-gallery-video={id}
              data-gallery-player=""
            />
            <div className={css.markLayer} onClick={point} data-clip-layer="">
              {notes.map((note, index) => note.point !== undefined && (note.id === selected || covers(note, time, duration)) && (
                <Pin
                  key={note.id}
                  point={note.point}
                  number={index + 1}
                  aspect={aspect}
                  selected={note.id === selected}
                  draft={false}
                  id={note.id}
                />
              ))}
              {draft?.mark.point !== undefined && (
                <Pin point={draft.mark.point} number={notes.length + 1} aspect={aspect} selected={false} draft />
              )}
            </div>
          </div>
          <div
            ref={track}
            className={`${css.soundTrack} ${css.clipTrack}`}
            onMouseDown={press}
            onMouseMove={travel}
            onMouseUp={release}
            onMouseLeave={() => { setGesture(null) }}
            data-clip-track=""
          >
            <div className={css.clipFrames} aria-hidden="true" data-clip-frames="">
              {duration > 0 && Array.from({ length: STRIP_FRAMES }, (_unused, index) => {
                const moment = ((index + 0.5) * duration / STRIP_FRAMES).toFixed(2)
                return (
                  <video
                    key={moment}
                    className={css.clipFrame}
                    src={`${src}#t=${moment}`}
                    muted
                    playsInline
                    preload="metadata"
                    tabIndex={-1}
                    data-clip-frame={moment}
                  />
                )
              })}
            </div>
            {duration > 0 && notes.map((note, index) => (
              <Mark
                key={note.id}
                mark={note}
                number={index + 1}
                duration={duration}
                selected={note.id === selected}
                draft={false}
                id={note.id}
              />
            ))}
            {draft !== null && <Mark mark={draft.mark} number={notes.length + 1} duration={duration} selected={false} draft />}
            {drawing !== undefined && (
              <Mark mark={{ section: drawing }} number={notes.length + 1} duration={duration} selected={false} draft />
            )}
            {duration > 0 && <div className={`${css.soundPlayhead} ${css.clipPlayhead}`} style={{ left: percent(time / duration) }} data-clip-playhead="" />}
          </div>
          <div className={css.soundBar}>
            <button
              type="button"
              className={css.detailVerdict}
              aria-pressed={playing}
              onClick={() => {
                const player = video.current as HTMLVideoElement
                if (playing) player.pause()
                else void player.play()
              }}
              data-clip-play=""
            >
              {playing ? t('sound.pause') : t('sound.play')}
            </button>
            <span className={css.soundClock} data-clip-clock="">{`${clock(time)} / ${clock(duration)}`}</span>
            {notes.length === 0 && draft === null && gesture === null && (
              <span className={css.clipHint} data-note-hint="">{hint}</span>
            )}
          </div>
        </div>
        <aside className={css.details} data-gallery-details="">
          {details}
          <NotesPanel
            notes={notes}
            selected={selected}
            sending={sending}
            failed={failed}
            where={note => clipWhere(note, t)}
            hint={hint}
            keep={t('clip.notes.keep')}
            onSelect={pick}
            onText={(note, text) => { change(notes.map(one => one.id === note ? { ...one, text } : one)) }}
            onDelete={(note) => { change(notes.filter(one => one.id !== note)) }}
            onSend={sendNotes}
            t={t}
          />
        </aside>
      </div>
      {draft !== null && (
        <NoteEditor
          draft={draft}
          where={clipWhere(draft.mark, t)}
          onCancel={() => { setDraft(null) }}
          onAdd={(text) => {
            hold({ notes: [...notes, { id: held.nextId, text, ...draft.mark }], nextId: held.nextId + 1 })
            setSelected(held.nextId)
            setDraft(null)
          }}
          t={t}
        />
      )}
    </div>
  )
}
