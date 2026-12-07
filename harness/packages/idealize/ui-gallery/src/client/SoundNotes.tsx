/**
 * The opened view of a sound: its waveform with a playhead, the sections and
 * points a person marks on it, the box a note is typed in, and the list beside
 * it with the button that sends them. A drag along the waveform marks a
 * section, a double-click or `N` drops a point note, a click moves the
 * playhead, and a mark drags to a new place or by an edge to a new length.
 * The marks and the message they become are `sound-notes.ts`'s; this module
 * draws them and reports what the person did.
 * @module @idealize/ui-gallery/client/SoundNotes
 */

import { useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { NoteEditor, NotesPanel } from './AssetNotes.tsx'
import { clock, draggedBy, peaksOf, sectionBetween, sectionOf, soundNotesMessage, startOf, whenOf } from './sound-notes.ts'
import type { SoundGrip, SoundMark, SoundNote } from './sound-notes.ts'
import css from './GalleryView.module.css'

type Translate = PropsLocale<'idealize-gallery'>['t']

/** What a waveform is drawn from: one height per bar, and the sound's length in seconds. */
export interface Wave {
  readonly peaks: readonly number[]
  readonly duration: number
}

/** How many bars the waveform is drawn with. */
export const WAVE_BARS = 240

/** What reading a sound needs from the browser; tests replace both. */
export interface WaveDeps {
  /** Fetch the sound's bytes. */
  read(src: string): Promise<Pick<Response, 'ok' | 'arrayBuffer'>>
  /** A decoder for them. */
  context(): Pick<AudioContext, 'decodeAudioData' | 'close'>
}

/**
 * Read a sound's waveform: fetch its bytes, decode them and keep the loudest
 * sample of each bar's stretch.
 * @param src - the sound's address, the one its player uses.
 * @param deps - how the bytes are fetched and decoded.
 * @returns the waveform.
 * @throws when the bytes cannot be fetched or decoded.
 */
export async function loadWave(
  src: string, deps: WaveDeps = { read: address => fetch(address), context: () => new AudioContext() },
): Promise<Wave> {
  const response = await deps.read(src)
  if (!response.ok) throw new Error('the sound could not be read')
  const context = deps.context()
  try {
    const buffer = await context.decodeAudioData(await response.arrayBuffer())
    return { peaks: peaksOf(buffer.getChannelData(0), WAVE_BARS), duration: buffer.duration }
  } finally {
    void context.close()
  }
}

/** A mark waiting for its text, and where on the screen its editor opens. */
interface SoundDraft {
  readonly mark: SoundMark
  readonly at: { readonly x: number; readonly y: number }
}

/** The notes a person has dropped on one sound, and the id its next note takes. */
export interface SoundNotesOf {
  readonly notes: readonly SoundNote[]
  readonly nextId: number
}

/** A sound nobody has marked yet. */
export const NO_SOUND_NOTES: SoundNotesOf = { notes: [], nextId: 1 }

/** What the pointer is doing between a press and its release. */
type Gesture =
  | { readonly kind: 'draw'; readonly from: number; readonly to: number }
  | { readonly kind: 'move'; readonly id: number; readonly grip: SoundGrip; readonly last: number }

const percent = (value: number): string => `${String(Math.round(value * 100000) / 1000)}%`

/** The waveform's bars as one path, in a box `WAVE_BARS` wide and 100 tall; a silent bar keeps a hairline. */
function barsPath(peaks: readonly number[]): string {
  return peaks.map((peak, index) => {
    const height = Math.max(2, Math.round(peak * 92))
    return `M${String(index + 0.15)} ${String(50 - height / 2)}h0.7v${String(height)}h-0.7z`
  }).join('')
}

/**
 * One timeline mark's drawing: the stretch it changes, its number, and for a section the two edges that drag.
 * @param props - the mark and how it is shown.
 * @param props.mark - the section, or the moment a point note stands at.
 * @param props.number - the note's number in the list.
 * @param props.duration - the length of the sound or clip, in seconds.
 * @param props.draft - whether the mark is still being drawn or typed.
 * @param props.id - the note's id, absent while it is a draft.
 * @returns the mark, placed along its track.
 */
export function Mark({ mark, number, duration, selected, draft, id }: {
  mark: Pick<SoundNote, 'at' | 'section'>
  number: number
  duration: number
  selected: boolean
  draft: boolean
  id?: number
}): ReactNode {
  const { start, end } = sectionOf(mark, duration)
  return (
    <div
      className={css.soundSection}
      style={{ left: percent(start / duration), width: percent((end - start) / duration) }}
      data-sound-section={id}
      data-sound-point={mark.section === undefined ? '' : undefined}
      data-note-selected={selected ? '' : undefined}
      data-note-draft={draft ? '' : undefined}
    >
      <b className={css.noteAreaNumber}>{number}</b>
      {mark.section !== undefined && !draft && (
        <>
          <span className={css.soundEdge} data-sound-edge="start" />
          <span className={`${css.soundEdge} ${css.soundEdgeEnd}`} data-sound-edge="end" />
        </>
      )}
    </div>
  )
}

/**
 * The playhead of a timeline, with a grip a person drags to move through the
 * sound or the clip (JJ, 4 Dec 2026: "the interface needs you to be able to
 * drag the playhead"). A drag anywhere else on the timeline marks a section,
 * so the grip is the one place a drag means "show me this moment".
 * @param props - the timeline and the moment shown.
 * @param props.track - the timeline the playhead sits on.
 * @param props.time - the moment shown, in seconds.
 * @param props.duration - the length in seconds.
 * @param props.seek - move to a moment.
 * @param props.label - the grip's name for a screen reader.
 * @param props.clip - true on a clip's filmstrip, which is dark.
 * @returns the playhead.
 */
export function Playhead({ track, time, duration, seek, label, clip = false }: {
  track: RefObject<HTMLDivElement | null>
  time: number
  duration: number
  seek: (moment: number) => void
  label: string
  clip?: boolean
}): ReactNode {
  const [held, setHeld] = useState(false)
  const moveTo = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const box = (track.current as HTMLDivElement).getBoundingClientRect()
    seek(Math.min(1, Math.max(0, (event.clientX - box.left) / Math.max(1, box.width))) * duration)
  }
  const step = duration / 100
  return (
    <div
      className={clip ? `${css.soundPlayhead} ${css.clipPlayhead}` : css.soundPlayhead}
      style={{ left: percent(time / duration) }}
      data-sound-playhead={clip ? undefined : ''}
      data-clip-playhead={clip ? '' : undefined}
    >
      <div
        className={css.playheadGrip}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration * 100) / 100}
        aria-valuenow={Math.round(time * 100) / 100}
        data-playhead-grip=""
        data-playhead-held={held ? '' : undefined}
        // The timeline reads a press as the start of a section; the grip keeps its own.
        onMouseDown={(event) => { event.stopPropagation() }}
        onMouseUp={(event) => { event.stopPropagation() }}
        onClick={(event) => { event.stopPropagation() }}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          setHeld(true)
        }}
        onPointerMove={(event) => { if (held) moveTo(event) }}
        onPointerUp={(event) => {
          event.currentTarget.releasePointerCapture(event.pointerId)
          setHeld(false)
        }}
        onPointerCancel={() => { setHeld(false) }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          event.stopPropagation()
          seek(Math.min(duration, Math.max(0, time + (event.key === 'ArrowLeft' ? -step : step))))
        }}
      />
    </div>
  )
}

/**
 * The opened view of one sound, with its notes.
 * @param props - the sound, its held notes and what the person can do.
 * @param props.id - the sound's artefact id, which the notes message names.
 * @param props.src - the sound's address.
 * @param props.prompt - what the sound was asked for, as the dialog's name.
 * @param props.label - how the message names the sound to the model.
 * @param props.held - the notes dropped so far; the grid keeps them while the view is shut.
 * @param props.hold - replace the held notes.
 * @param props.send - post the notes message; resolves null when sent, or the reason it was refused.
 * @param props.close - shut the view.
 * @param props.details - the sound's copy and actions, shown above the notes.
 * @param props.load - reads the waveform; the default fetches and decodes in the browser.
 * @returns the dialog.
 */
export function SoundSheet({ id, src, prompt, label, held, hold, send, close, details, load = loadWave, t }: {
  id: string
  src: string
  prompt: string
  label: string
  held: SoundNotesOf
  hold: (next: SoundNotesOf) => void
  send: (text: string) => Promise<string | null>
  close: () => void
  details: ReactNode
  load?: (src: string) => Promise<Wave>
  t: Translate
}): ReactNode {
  const [wave, setWave] = useState<Wave | null>(null)
  // The player's own length stands in when the waveform cannot be read.
  const [played, setPlayed] = useState(0)
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [selected, setSelected] = useState<number | null>(null)
  const [draft, setDraft] = useState<SoundDraft | null>(null)
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState(false)
  const audio = useRef<HTMLAudioElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  const duration = wave?.duration ?? played
  const { notes } = held

  useEffect(() => {
    alive.current = true
    // A sound that cannot be decoded keeps its flat line and is still marked by the player's length.
    void load(src).then((read) => { if (alive.current) setWave(read) }, () => undefined)
    return () => { alive.current = false }
  }, [load, src])

  const pointAt = (moment: number): SoundDraft => {
    const box = (track.current as HTMLDivElement).getBoundingClientRect()
    return { mark: { at: moment }, at: { x: box.left + box.width * (moment / duration), y: box.top } }
  }
  // Read on every key press, so the listener is bound once and still sees the latest state.
  const keyed = useRef({ close, drop: (): void => undefined })
  keyed.current = { close, drop: () => { if (draft === null && duration > 0) setDraft(pointAt(time)) } }
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') keyed.current.close()
      const typing = event.target instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(event.target.tagName)
      if ((event.key === 'n' || event.key === 'N') && !typing) keyed.current.drop()
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [])

  const change = (next: readonly SoundNote[]): void => { hold({ ...held, notes: next }) }
  const seek = (moment: number): void => {
    ;(audio.current as HTMLAudioElement).currentTime = moment
    setTime(moment)
  }
  const pick = (note: number): void => {
    setSelected(note)
    const found = notes.find(one => one.id === note)
    if (found !== undefined) seek(startOf(found))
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
    change(notes.map(note => note.id === gesture.id ? draggedBy(note, gesture.grip, at - gesture.last, duration) : note))
    setGesture({ ...gesture, last: at })
  }
  const release = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (gesture?.kind === 'draw') {
      const at = momentOf(event)
      const section = sectionBetween(gesture.from, at)
      // A press without travel is a click, and a click moves the playhead.
      if (section === undefined) seek(at)
      else setDraft({ mark: { section }, at: { x: event.clientX, y: event.currentTarget.getBoundingClientRect().top } })
    }
    setGesture(null)
  }
  const sendNotes = (): void => {
    setSending(true)
    setFailed(false)
    void send(soundNotesMessage({ reference: id, label }, notes, duration)).then((reason) => {
      if (reason === null) {
        hold(NO_SOUND_NOTES)
        close()
        return
      }
      if (!alive.current) return
      setSending(false)
      setFailed(true)
    })
  }
  const drawing = gesture?.kind === 'draw' ? sectionBetween(gesture.from, gesture.to) : undefined
  return (
    <div className={css.enlarged} role="dialog" aria-modal="true" aria-label={prompt} data-gallery-enlarged={id} onClick={close}>
      <div className={css.enlargedBody} onClick={(event) => { event.stopPropagation() }}>
        <div className={`${css.largeWell} ${css.soundStage}`} data-sound-stage="">
          <div
            ref={track}
            className={css.soundTrack}
            onMouseDown={press}
            onMouseMove={travel}
            onMouseUp={release}
            onMouseLeave={() => { setGesture(null) }}
            onDoubleClick={(event) => { if (duration > 0 && draft === null) setDraft(pointAt(momentOf(event))) }}
            data-sound-track=""
          >
            <svg
              className={css.soundWave}
              viewBox={`0 0 ${String(WAVE_BARS)} 100`}
              preserveAspectRatio="none"
              aria-hidden="true"
              data-sound-wave={wave === null ? 'flat' : 'peaks'}
            >
              <path d={barsPath(wave?.peaks ?? Array.from({ length: WAVE_BARS }, () => 0))} />
            </svg>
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
            {duration > 0 && <Playhead track={track} time={time} duration={duration} seek={seek} label={t('notes.playhead')} />}
            {notes.length === 0 && draft === null && gesture === null && (
              <span className={css.markHint} data-note-hint="">{t('sound.notes.hint')}</span>
            )}
          </div>
          <div className={css.soundBar}>
            <button
              type="button"
              className={css.detailVerdict}
              aria-pressed={playing}
              onClick={() => {
                const player = audio.current as HTMLAudioElement
                if (playing) player.pause()
                else void player.play()
              }}
              data-sound-play=""
            >
              {playing ? t('sound.pause') : t('sound.play')}
            </button>
            <span className={css.soundClock} data-sound-clock="">{`${clock(time)} / ${clock(duration)}`}</span>
          </div>
          <audio
            ref={audio}
            src={src}
            preload="metadata"
            aria-label={prompt}
            onLoadedMetadata={(event) => { if (Number.isFinite(event.currentTarget.duration)) setPlayed(event.currentTarget.duration) }}
            onTimeUpdate={(event) => { setTime(event.currentTarget.currentTime) }}
            onPlay={() => { setPlaying(true) }}
            onPause={() => { setPlaying(false) }}
            data-gallery-audio={id}
          />
        </div>
        <aside className={css.details} data-gallery-details="">
          {details}
          <NotesPanel
            notes={notes}
            selected={selected}
            sending={sending}
            failed={failed}
            where={whenOf}
            hint={t('sound.notes.hint')}
            keep={t('sound.notes.keep')}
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
          where={whenOf(draft.mark)}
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
