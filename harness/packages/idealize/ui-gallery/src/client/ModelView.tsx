/**
 * The 3D view (JJ, 14 Dec 2026): the model fills the view, the chat sits in
 * its own column beside it, and the few controls float over the stage. A
 * press on a part opens a note beside it. The notes wait in the message box
 * and leave with the next message.
 * @module @idealize/ui-gallery/client/ModelView
 */

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import type { ConvViewProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { GalleryTurn } from './contract.ts'
import { GalleryBackdrop } from './backdrop.tsx'
import { modelNotesMessage, partLabel, withoutModelTag } from './model-notes.ts'
import type { ModelNote, PartSpot } from './model-notes.ts'
import type { StageInset } from './model-frame.ts'
import { mountModel, snapshotModel, TRIAL } from './model-stage.ts'
import type { ModelStage, StageLight, StageModel, StagePose, StageSpot, StageSurface, TrialPlace } from './model-stage.ts'
import gallery from './GalleryView.module.css'
import css from './ModelView.module.css'
import bubble from './ModelBubble.module.css'

type ModelProps = ConvViewProps & InjectFace<{ chatId: string; stop: () => void }> & PropsLocale<'idealize-gallery'>
type Translate = ModelProps['t']

/** What one chat has open: the scene's own version, or a local file that is not in the scene. */
interface Review { version?: string; file: File; notes: readonly ModelNote[] }
/** A part the person pressed, and the note being written on it. */
interface Draft { id?: number; part: string; at: PartSpot; text: string }
/** The Blender bridge's answer to `status`. */
/** One version of the place: a scene in the chat's Blender file, and its newest preview. */
interface Version { name: string; version: string }
/** The stages a version is kept at, simplest first (board 03). */
type StageKind = 'simple' | 'furnished' | 'detailed'
interface BlenderStatus {
  version?: string
  file?: string
  busy: boolean
  installed?: boolean
  /** The version being worked on, and every version in the order they were started. */
  working?: string
  versions?: readonly Version[]
  /** The stage on show, and each stage the version is kept at with its newest preview. */
  stage?: StageKind
  stages?: readonly { stage: StageKind; version: string | null }[]
}
/** A surface or light setting the library offers. */
interface DetailResult { id: string; name: string }
/** The light and surfaces tray: open, and the part whose surface is being chosen, if any. */
interface Detailing { parts?: readonly string[] }
/** Parts that wear one library surface, shown as one swatch. */
interface Worn { id: string; name: string; parts: readonly string[] }
/** Light settings' pictures, kept for the life of the window. */
const lightFiles = new Map<string, Promise<ArrayBuffer>>()
function lightFile(chatId: string, id: string): Promise<ArrayBuffer> {
  let made = lightFiles.get(id)
  if (made === undefined) {
    made = blender(chatId, 'lightFile', { name: id }).then(response => response.arrayBuffer())
    made.catch(() => { lightFiles.delete(id) })
    lightFiles.set(id, made)
  }
  return made
}
/** The row of versions, under the stage. */
const TRAY = 172
/** Pictures of versions and of free models, kept for the life of the window. */
const thumbs = new Map<string, Promise<string>>()
/** A free model a search found. */
interface PropResult {
  id: string
  name: string
  source: string
  /** Width, depth and height in metres, as the library lists them. */
  size: readonly [number, number, number]
  licence: string
  credit: string | null
}
/** A search for free models, and the spot the person is filling, if any. */
interface Finding { query: string; spot?: string }
/** A free model or a sketched shape on show in the view only, and where Blender would put it. */
interface Trying { result: PropResult; place?: TrialPlace; shape?: number }

/** One finish painted on a shape. */
interface ShapeFinish {
  id: string
  style: string
  picture?: string
  modelName: string
  price?: { amount: number; currency: string }
  made: string
}
/** One shape this chat sketched, as its log records it, with its finishes, oldest first. */
interface Shape {
  id: string
  shape: number
  path: string
  prompt: string
  modelName: string
  spot?: string
  finishes?: readonly ShapeFinish[]
}
/** What is happening with sketches in this chat now. A finish names its shape. */
interface SketchLive {
  asking?: { question: string; model: string; price: string; count: number }
  making?: { prompt: string; count: number; done: number; model: string; price: string; finish?: number }
  failed?: { reason: string; prompt: string; model: string; finish?: number }
  refused?: { prompt: string }
}
/** The bridge's answer to `sketches`. */
interface Sketches {
  shapes: readonly Shape[]
  live: SketchLive
  spent: string | null
  next: { model: string; price: string | null } | null
  /** The model a finish runs on, and its price. */
  finish?: { model: string; price: string | null } | null
}
/** A shape's newest finish, the one shown and placed. */
const finishOf = (one: Shape | undefined): ShapeFinish | undefined => one?.finishes?.at(-1)
/** A price as the person reads it: "$0.30". */
const priceText = (price: { amount: number; currency: string } | undefined): string | undefined => price === undefined
  ? undefined
  : new Intl.NumberFormat('en', { style: 'currency', currency: price.currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(price.amount)
/** Words as a title: "brown leather and walnut" reads "Brown leather and walnut". */
const sentence = (words: string): string => {
  const trimmed = words.trim().replace(/[.]+$/, '')
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}

/** Pictures of shapes, kept for the life of the window. */
const shapeThumbs = new Map<string, Promise<string>>()
/** How often the shapes are read while a reply runs. */
const SKETCH_POLL_MS = 1000

// Kept for the life of the window, so a chat left and returned to still has its model, its notes and its angle.
const reviews = new Map<string, Review>()
const poses = new Map<string, StagePose>()
/** Versions this window has timed drawing, so each is timed once. */
const timed = new Set<string>()
/** How long after a version shows its drawing is timed, so the timing never holds up the first look. */
const TIME_AFTER_MS = 1500
const updates = new Map<string, number>()

/** The chat column's width and the gap round it, as the stylesheet lays them out. */
const COLUMN = 356
/** Under this width the chat becomes a sheet below the model. */
const NARROW = 760
const BAR = 64
const SURFACE = '[data-idealize-surface="chat"]'
const POLL_MS = 1500

/** The word several parts' names start with, as "Wall" for "Wall north" and "Wall south", if they share one. */
const kindOf = (parts: readonly string[]): string | undefined => {
  const words = parts.map(part => partLabel(part).split(' ')[0] ?? '')
  return words.every(word => word !== '' && word === words[0]) ? words[0] : undefined
}
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** Ask the Blender bridge for one thing. */
/** What one call to the bridge carries besides its action: a version, a GLB, the view's angle, or a version's name. */
interface Extra {
  version?: string
  file?: File
  view?: object
  name?: string
  place?: object
  at?: readonly number[]
  detail?: string
  parts?: readonly string[]
  seen?: object
}
async function blender(id: string, action: string, extra: Extra = {}): Promise<Response> {
  const response = await fetch('/idealize/blender', extra.file !== undefined
    ? {
      method: 'POST',
      headers: { 'x-idealize-auth': '1', 'x-idealize-chat': id, 'content-type': 'model/gltf-binary' },
      body: extra.file,
    }
    : {
      method: 'POST',
      headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
      body: JSON.stringify({
        id, action, version: extra.version, view: extra.view, name: extra.name, place: extra.place, at: extra.at,
        detail: extra.detail, parts: extra.parts, seen: extra.seen,
      }),
    })
  if (!response.ok) throw Error((await response.json() as { error?: string }).error ?? String(response.status))
  return response
}

/**
 * The 3D chat's view.
 * @param props - the chat, its message box and its way to stop.
 * @returns the stage with the chat beside it.
 */
export function ModelView(props: ModelProps): ReactNode {
  return <Stage key={props.chatId} {...props} />
}

/** One action of a capsule's menu. */
interface MenuRow { key: string; label: string; note?: string; disabled?: boolean; run: () => void }

/** A capsule that opens a short list of actions. */
function Menu({ label, name, rows, disabled = false, children }: {
  label: string
  name: string
  rows: readonly MenuRow[]
  disabled?: boolean
  children: ReactNode
}): ReactNode {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (event: Event): void => {
      if (!(event.target instanceof Node) || box.current?.contains(event.target) !== true) setOpen(false)
    }
    const escape = (event: KeyboardEvent): void => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  return (
    <div ref={box} className={css.menuSeat}>
      <button
        type="button" className={css.capsule} aria-label={label} aria-haspopup="menu" aria-expanded={open} disabled={disabled}
        data-model-menu={name} onClick={() => { setOpen(now => !now) }}
      >
        {children}
      </button>
      {open && (
        <div className={css.menu} role="menu" aria-label={label}>
          {rows.map(row => (
            <button
              key={row.key} type="button" role="menuitem" className={css.menuRow} disabled={row.disabled} data-model-action={row.key}
              onClick={() => { setOpen(false); row.run() }}
            >
              <span>{row.label}</span>
              {row.note !== undefined && <small>{row.note}</small>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

const Chevron = (): ReactNode => (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
)
const Dots = (): ReactNode => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden><g fill="currentColor"><circle cx="3" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="13" cy="8" r="1.4" /></g></svg>
)

/** The note being written, beside the part it is about. */
function NoteBox({ draft, detail, extra, t, onText, onSave, onDelete, onCancel }: {
  draft: Draft
  /** A line under the part's name, such as a spot's size. */
  detail?: string | undefined
  /** More things to do with the part, such as finding a free model for a spot or sketching one. */
  extra?: readonly { label: string; name: string; run: () => void }[] | undefined
  t: Translate
  onText: (text: string) => void
  onSave: () => void
  onDelete: () => void
  onCancel: () => void
}): ReactNode {
  const ready = draft.text.trim() !== ''
  return (
    <>
      <strong className={css.noteTitle}>{partLabel(draft.part)}</strong>
      {detail !== undefined && <small className={css.noteDetail}>{detail}</small>}
      <textarea
        key={`${draft.part}:${String(draft.id)}`}
        autoFocus
        rows={3}
        value={draft.text}
        placeholder={t('model.note')}
        aria-label={t('model.note')}
        onChange={(event) => { onText(event.target.value) }}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Escape') onCancel()
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            if (ready) onSave()
          }
        }}
      />
      {extra?.map(one => (
        <button key={one.name} type="button" className={css.noteExtra} {...{ [`data-model-${one.name}`]: '' }} onClick={one.run}>{one.label}</button>
      ))}
      <div className={css.noteActions}>
        <button type="button" className={css.quiet} onClick={draft.id === undefined ? onCancel : onDelete}>
          {t(draft.id === undefined ? 'model.note.cancel' : 'model.note.delete')}
        </button>
        <button type="button" className={css.primary} disabled={!ready} onClick={onSave}>{t('model.note.save')}</button>
      </div>
    </>
  )
}

/** A version's picture from Blender, or a free model's from its library. */
function Thumb({ chatId, version, model }: { chatId: string; version?: string; model?: string }): ReactNode {
  const [src, setSrc] = useState<string>()
  const key = model === undefined ? version ?? '' : 'model:' + model
  useEffect(() => {
    let live = true
    let made = thumbs.get(key)
    if (made === undefined) {
      made = (model === undefined ? blender(chatId, 'thumb', { version: version ?? '' }) : blender(chatId, 'propThumb', { name: model }))
        .then(async response => URL.createObjectURL(await response.blob()))
      made.catch(() => { thumbs.delete(key) })
      thumbs.set(key, made)
    }
    made.then((url) => { if (live) setSrc(url) }, () => undefined)
    return () => { live = false }
  }, [chatId, key, version, model])
  return src === undefined ? <span className={css.thumbEmpty} /> : <img src={src} alt="" />
}

/** A sketched shape's picture, drawn here from its file. */
function ShapeThumb({ chatId, shape }: { chatId: string; shape: number }): ReactNode {
  const [src, setSrc] = useState<string>()
  const key = `${chatId}:${String(shape)}`
  useEffect(() => {
    let live = true
    let made = shapeThumbs.get(key)
    if (made === undefined) {
      made = blender(chatId, 'sketch', { name: String(shape) }).then(async response => snapshotModel(await response.arrayBuffer()))
      made.catch(() => { shapeThumbs.delete(key) })
      shapeThumbs.set(key, made)
    }
    made.then((url) => { if (live) setSrc(url) }, () => undefined)
    return () => { live = false }
  }, [chatId, key, shape])
  return src === undefined ? <span className={css.thumbEmpty} /> : <img src={src} alt="" />
}

/** A size in metres (width, depth, height) as the person reads it, in centimetres. */
function sizeText(size: readonly number[], t: Translate): string {
  const [width, depth, height] = size.map(metres => String(Math.round(metres * 100)))
  return t('model.spot.size', { width: width ?? '', depth: depth ?? '', height: height ?? '' })
}
/** A spot's size for its note box. */
function spotSize(spot: StageSpot | undefined, t: Translate): string | undefined {
  return spot === undefined ? undefined : sizeText(spot.size, t)
}

/** The four ways into a new 3D chat. Each puts its example in the message box, to send or change. */
const STARTS = ['building', 'room', 'outdoor', 'object'] as const

/** The chat's own history, in the column. */
function Messages({ turns, updated, fact, done, t }: {
  turns: readonly GalleryTurn[]
  updated: number | undefined
  /** What the scene is made of, such as plain shapes or free models, said under the reply that changed it. */
  fact: string | undefined
  /** Work finished outside the scene, such as a finish, said under the latest reply when the scene did not change. */
  done?: string | undefined
  t: Translate
}): ReactNode {
  const latest = turns[0]
  const log = useRef<HTMLDivElement>(null)
  const latestMessage = latest?.followUps?.at(-1)?.seq ?? latest?.startSeq
  // Keep the new question in sight when a long answer arrives. Reading older replies
  // should only be interrupted by another message from the person.
  useLayoutEffect(() => {
    if (log.current === null) return
    log.current.scrollTop = log.current.querySelector<HTMLElement>('[data-latest-message]')?.offsetTop ?? log.current.scrollHeight
  }, [latestMessage, latest?.prompt])
  if (latest === undefined) return <div className={css.messages} />
  return (
    <div ref={log} className={css.messages} role="log" aria-label={t('model.chat')} tabIndex={0}>
      {[...turns].reverse().map((turn) => {
        const messages = [{ seq: turn.startSeq, text: turn.prompt }, ...turn.followUps ?? []]
        const pending = turn.phase === 'thinking' || turn.phase === 'generating'
        return (
          <Fragment key={turn.startSeq}>
            {messages.map(({ seq, text }) => text !== '' && (
              <div key={seq} className={bubble.question} data-latest-message={seq === latestMessage ? '' : undefined}>{withoutModelTag(text)}</div>
            ))}
            {turn.reply !== '' && <div>{turn.reply}</div>}
            {pending && <div className={css.thinking} role="status">{t('gallery.status.thinking')}</div>}
            {turn.error !== undefined && <div className={css.failed} role="alert">{turn.error}</div>}
            {!pending && turn.error === undefined && turn.reply === '' && (
              <div>{turn.endReason === 'aborted' ? t('gallery.turn.stopped') : t('model.noReply')}</div>
            )}
            {turn === latest && !pending && updated !== undefined && updated >= turn.startedAt && (
              <div className={css.updated} data-model-updated="">
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><path d="M2 6.5 4.8 9 10 3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
                <span>
                  {t('model.updatedAt', { time: clock(updated) })}
                  {fact !== undefined && <span data-model-fact="">{` · ${fact}`}</span>}
                </span>
              </div>
            )}
            {turn === latest && !pending && done !== undefined && (updated === undefined || updated < turn.startedAt) && (
              <div className={css.updated} data-model-done="">
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><path d="M2 6.5 4.8 9 10 3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
                <span>{done}</span>
              </div>
            )}
          </Fragment>
        )
      })}
    </div>
  )
}

function Stage({ chatId, stop, t, useSession, inputActions }: ModelProps): ReactNode {
  const turns = useSession(state => state.views.get('gallery')?.turns) ?? []
  const pending = turns[0]?.phase === 'thinking' || turns[0]?.phase === 'generating'

  const root = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const overlay = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  /** What the file the picker returns is for. */
  const picking = useRef<'open' | 'add'>('open')
  const stage = useRef<ModelStage | undefined>(undefined)

  const [review, setReview] = useState(() => reviews.get(chatId))
  const notes = review?.notes ?? []
  const [draft, setDraft] = useState<Draft | null>(null)
  /** The part the camera has moved in on; empty for the whole scene. */
  const [focused, setFocused] = useState('')
  const [ready, setReady] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<BlenderStatus>({ busy: false })
  const [connection, setConnection] = useState('')
  const [notice, setNotice] = useState('')
  const [inBlender, setInBlender] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const [duration, setDuration] = useState(0)
  const [narrow, setNarrow] = useState(false)
  /** Another version shown here without building on it; undefined shows the one being worked on. */
  const [peek, setPeek] = useState<Version>()
  const peekNow = useRef(peek)
  peekNow.current = peek
  const [spots, setSpots] = useState<readonly StageSpot[]>([])
  const [canOpen, setCanOpen] = useState(false)
  /** The person's choice of Inside or Outside; until they choose, a place with spots opens up to show them. */
  const [chosenInside, setInside] = useState<boolean>()
  const inside = canOpen && (chosenInside ?? spots.length > 0)
  const insideNow = useRef(chosenInside)
  insideNow.current = chosenInside
  const [models, setModels] = useState<readonly StageModel[]>([])
  /** The free-model tray, open while the person searches. */
  const [finding, setFinding] = useState<Finding>()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<readonly PropResult[]>()
  const [searching, setSearching] = useState(false)
  const [trying, setTrying] = useState<Trying>()
  const [sheet, setSheet] = useState(0)
  /** Light and surfaces (board 03): the tray, what the library offers, and what the place wears now. */
  const [detailing, setDetailing] = useState<Detailing>()
  const [lights, setLights] = useState<readonly DetailResult[]>([])
  const [surfaceQuery, setSurfaceQuery] = useState('')
  const [surfaceResults, setSurfaceResults] = useState<readonly DetailResult[]>()
  const [surfaces, setSurfaces] = useState<readonly StageSurface[]>([])
  const [lit, setLit] = useState<StageLight>()
  /** This chat's sketched shapes, and what is happening with them now. */
  const [sketches, setSketches] = useState<Sketches>()
  /** The shape on show alone, in place of the room. */
  const [shape, setShape] = useState<number>()
  const [shapesOpen, setShapesOpen] = useState(false)
  /** A card the person has put away: a failure or a refusal, until the next one. */
  const [dismissed, setDismissed] = useState('')
  /** A shape waiting for the room to load before it is tried in it. */
  const trialAfterLoad = useRef<{ shape: Shape; bytes: ArrayBuffer }>()
  /** A finish waiting for its sketch to load before the two are compared. */
  const compareAfterLoad = useRef<{ name: string; bytes: ArrayBuffer }>()
  /** Whether a sketch and its finish are on show together, and where the line between them stands. */
  const [comparing, setComparing] = useState(false)
  const [split, setSplit] = useState(0.5)
  const shapes = sketches?.shapes ?? []
  const sketchLive = sketches?.live ?? {}
  const update = useCallback((next: Review): void => {
    reviews.set(chatId, next)
    setReview(next)
  }, [chatId])

  // One build is several Blender calls with thinking between them. The view stays in its working state until the reply ends.
  const [building, setBuilding] = useState(false)
  useEffect(() => {
    if (status.busy) setBuilding(true)
    else if (!pending) setBuilding(false)
  }, [status.busy, pending])
  const working = status.busy || (building && pending)

  // ── The column, and what it covers of the stage ────────────────────────
  useLayoutEffect(() => {
    const surface = root.current?.closest<HTMLElement>(SURFACE) ?? root.current
    if (surface === null) return
    const measure = (): void => {
      setNarrow(surface.clientWidth > 0 && surface.clientWidth < NARROW)
      setSheet(now => now === 0 ? Math.round(surface.clientHeight * 0.48) : Math.min(now, Math.max(240, surface.clientHeight - 160)))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const sizes = new ResizeObserver(measure)
    sizes.observe(surface)
    return () => { sizes.disconnect() }
  }, [])
  useLayoutEffect(() => {
    const surface = root.current?.closest<HTMLElement>(SURFACE)
    if (surface === null || surface === undefined) return
    surface.style.setProperty('--model-sheet', `${String(sheet)}px`)
    return () => { surface.style.removeProperty('--model-sheet') }
  }, [sheet])
  const versions = status.versions ?? []
  const shapesTray = shapesOpen && shapes.length > 0
  const tray = ready && (finding !== undefined || detailing !== undefined || shapesTray || versions.length > 1)
  const inset = useMemo((): StageInset => narrow
    ? { left: 0, right: 0, top: BAR, bottom: sheet + BAR + (tray ? TRAY : 0) }
    : { left: COLUMN, right: 0, top: BAR, bottom: BAR + (tray ? TRAY : 0) }, [narrow, sheet, tray])
  const insetNow = useRef(inset)
  insetNow.current = inset
  const versionNow = useRef(review?.version)
  versionNow.current = review?.version
  useEffect(() => { stage.current?.reframe(inset) }, [inset])

  // ── Pins and the note box follow their parts ───────────────────────────
  const follow = useCallback((): void => {
    const layer = overlay.current
    const live = stage.current
    if (layer === null || live === undefined) return
    for (const element of layer.querySelectorAll<HTMLElement>('[data-model-at]')) {
      const { part, at } = JSON.parse(element.dataset.modelAt ?? '{}') as { part: string; at: PartSpot }
      const spot = live.place(part, at)
      element.hidden = spot === undefined
      if (spot === undefined) continue
      element.style.setProperty('--x', String(spot.x))
      element.style.setProperty('--y', String(spot.y))
      element.toggleAttribute('data-behind', spot.behind)
    }
  }, [])
  useLayoutEffect(follow)

  // ── Blender ────────────────────────────────────────────────────────────
  const perform = async (action: string, extra: Omit<Extra, 'version' | 'view'> = {}): Promise<void> => {
    setBusy(true)
    setNotice('')
    try {
      // A still of the scene on screen is taken from the angle on screen, and that angle stays as the scene's camera.
      const view = action === 'still' && review?.version !== undefined ? stage.current?.view() : undefined
      await blender(chatId, action, { ...extra, ...view === undefined ? {} : { view } })
      if (action === 'open') setInBlender(true)
      if (action === 'choose') setPeek(undefined)
      if (action === 'keep' || action === 'placeSketch') {
        stage.current?.clearTrial()
        setTrying(undefined)
        setFinding(undefined)
      }
      kick.current()
      if (action === 'sync' || action === 'import') {
        setInBlender(false)
        reviews.delete(chatId)
      }
      if (action === 'still' || action === 'movie') await blender(chatId, 'reveal')
    } catch (error) {
      setNotice(reason(error))
    } finally {
      setBusy(false)
    }
  }
  const kick = useRef<() => void>(() => undefined)
  useEffect(() => {
    let stopped = false
    // Asked afresh after every answer, because the chat can close while Blender replies.
    const open = (): boolean => !stopped
    let timer: number | undefined
    /** One check at a time: a kick during a check runs another straight after it. */
    let checking = false
    let again = false
    /** The first answer shows what was there already; any later new version is an update. */
    let first = true
    const check = async (): Promise<void> => {
      if (checking) {
        again = true
        return
      }
      checking = true
      try {
        const state = await (await blender(chatId, 'status')).json() as BlenderStatus
        if (!open()) return
        setConnection('')
        setStatus(state)
        const last = reviews.get(chatId)
        // A version pressed in the row stays on screen until the person builds on it or goes back.
        const want = peekNow.current?.version ?? state.version
        // A local file stays until the person goes back to the scene, and unsent notes hold the version they were left on.
        if (want !== undefined && (last === undefined || last.version !== undefined)
          && want !== last?.version && (last?.notes.length ?? 0) === 0) {
          const blob = await (await blender(chatId, 'preview', { version: want })).blob()
          if (open() && reviews.get(chatId) === last) {
            if ((last !== undefined || !first) && want === state.version) updates.set(chatId, Date.now())
            update({ version: want, file: new File([blob], 'Scene.glb'), notes: [] })
          }
        }
      } catch (error) {
        if (open()) setConnection(reason(error))
      }
      checking = false
      first = false
      if (open()) timer = window.setTimeout(() => void check(), again ? 0 : POLL_MS)
      again = false
    }
    void check()
    kick.current = () => {
      window.clearTimeout(timer)
      void check()
    }
    return () => {
      stopped = true
      window.clearTimeout(timer)
      kick.current = () => undefined
    }
  }, [chatId, update])
  // A version pressed in the row shows at once.
  useEffect(() => { kick.current() }, [peek])

  useEffect(() => { setPeek(undefined) }, [status.working])
  // Each version shown starts from its own default: opened up when it has spots to show.
  useEffect(() => { setInside(undefined) }, [peek, status.working])

  // ── The stage ──────────────────────────────────────────────────────────
  const file = review?.file
  const picked = useRef<(hit: { part: string; at: PartSpot } | null) => void>(() => undefined)
  /** Whether a spot may be dragged now, and what a drag does; read when it happens. */
  const moving = useRef<{ can: () => boolean; moved: (part: string, at: readonly number[]) => void }>({
    can: () => false,
    moved: () => undefined,
  })
  useEffect(() => {
    if (host.current === null || file === undefined) return
    let cancelled = false
    setInvalid(false)
    void mountModel(host.current, file, {
      ground: document.documentElement.dataset.idealizeBackdrop === undefined,
      inset: insetNow.current,
      pose: poses.get(chatId),
      onPick: (hit) => { picked.current(hit) },
      onDraw: follow,
      canMove: () => moving.current.can(),
      onMove: (part, at) => { moving.current.moved(part, at) },
    }).then(async (next) => {
      // A place lit by a light setting shows lit by it from the start, as Blender shows it.
      if (next.light !== undefined) {
        try {
          await next.setLight(await lightFile(chatId, next.light.id))
        } catch {
          // The studio light stays; the light's name still shows in the tray.
        }
      }
      if (cancelled) {
        next.dispose()
        return
      }
      // The last version stays on screen until this one can take its place.
      stage.current?.dispose()
      stage.current = next
      next.reframe(insetNow.current)
      next.inside(next.canOpen && (insideNow.current ?? next.spots.length > 0))
      setSpots(next.spots)
      setModels(next.models)
      setSurfaces(next.surfaces)
      setLit(next.light)
      setTrying(undefined)
      setCanOpen(next.canOpen)
      setDraft(null)
      setFocused('')
      setPlaying(false)
      setSeconds(0)
      setDuration(next.duration)
      setReady(true)
      // Each version's drawing is timed once and added to its record, so places can be compared later.
      const timing = versionNow.current
      if (timing !== undefined && file.name === 'Scene.glb' && !timed.has(timing)) {
        window.setTimeout(() => {
          if (cancelled || stage.current !== next || timed.has(timing)) return
          timed.add(timing)
          void blender(chatId, 'measured', { version: timing, seen: next.measure() }).catch(() => undefined)
        }, TIME_AFTER_MS)
      }
      const pair = compareAfterLoad.current
      compareAfterLoad.current = undefined
      setComparing(false)
      if (pair !== undefined && pair.name === file.name) {
        void next.compare(pair.bytes).then(() => {
          if (cancelled) return
          setSplit(next.split())
          setComparing(true)
        }, () => undefined)
      }
      const waiting = trialAfterLoad.current
      if (waiting !== undefined && file.name === 'Scene.glb') {
        trialAfterLoad.current = undefined
        void trialOf.current(waiting.shape, waiting.bytes)
      }
    }, () => { if (!cancelled) setInvalid(true) })
    return () => {
      cancelled = true
      if (stage.current !== undefined) poses.set(chatId, stage.current.pose())
    }
  }, [file, chatId, follow])
  useEffect(() => { stage.current?.inside(inside) }, [inside])
  useEffect(() => () => {
    stage.current?.dispose()
    stage.current = undefined
  }, [])
  const halt = (): void => {
    stage.current?.pause()
    setPlaying(false)
  }

  // ── Notes ──────────────────────────────────────────────────────────────
  /** The notes with the open draft put away: typed text is kept, an empty one leaves nothing. */
  const settled = (open: Draft | null): readonly ModelNote[] => {
    const text = open?.text.trim() ?? ''
    if (open === null || text === '') return notes
    if (open.id !== undefined) return notes.map(note => note.id === open.id ? { ...note, text } : note)
    return [...notes, {
      id: (notes.at(-1)?.id ?? 0) + 1, part: open.part, at: open.at, text, seconds, camera: stage.current?.camera() ?? [],
    }]
  }
  const putAway = (): void => {
    const next = settled(draft)
    if (review !== undefined && next !== notes) update({ ...review, notes: next })
    setDraft(null)
    stage.current?.choose('')
  }
  const remove = (id: number): void => {
    if (review !== undefined) update({ ...review, notes: notes.filter(note => note.id !== id) })
    if (draft?.id === id) {
      setDraft(null)
      stage.current?.choose('')
    }
  }
  const openNote = (note: ModelNote): void => {
    putAway()
    halt()
    setSeconds(note.seconds)
    stage.current?.seek(note.seconds)
    stage.current?.look(note.camera)
    stage.current?.choose(note.part)
    setDraft({ id: note.id, part: note.part, at: note.at, text: note.text })
  }
  picked.current = (hit) => {
    putAway()
    // With light and surfaces open, pressing a part chooses its surface.
    if (detailing !== undefined && hit !== null && !working && peek === undefined && trying === undefined) {
      if (spots.some(spot => spot.part === hit.part)) setNotice(t('model.detail.spot', { part: partLabel(hit.part) }))
      else if (models.some(one => one.part === hit.part)) setNotice(t('model.detail.model', { part: partLabel(hit.part) }))
      else choosePart([hit.part])
      return
    }
    // Notes belong to the version being worked on, and a model on trial waits for Keep it or Remove.
    // A shape on its own is not in the scene yet, so there is nothing for a note to change.
    if (hit === null || working || peek !== undefined || trying !== undefined || (shape !== undefined && !linked)) return
    halt()
    stage.current?.choose(hit.part)
    setDraft({ ...hit, text: '' })
  }

  // ── Free models ────────────────────────────────────────────────────────
  const search = async (words: string): Promise<void> => {
    setQuery(words)
    if (words.trim() === '') {
      setResults(undefined)
      return
    }
    setSearching(true)
    try {
      const found = await (await blender(chatId, 'props', { name: words })).json() as { results: PropResult[] }
      setResults(found.results)
    } catch (error) {
      setNotice(reason(error))
    } finally {
      setSearching(false)
    }
  }
  const find = (next: Finding): void => {
    putAway()
    setFinding(next)
    void search(next.query)
  }
  const closeFind = (): void => {
    stage.current?.clearTrial()
    setTrying(undefined)
    setFinding(undefined)
    setResults(undefined)
  }
  /** Show a model in the view only. Blender hears of it only when the person keeps it. */
  const tryResult = async (result: PropResult): Promise<void> => {
    setTrying({ result })
    setNotice('')
    try {
      const bytes = await (await blender(chatId, 'prop', { name: result.id })).arrayBuffer()
      const place = await stage.current?.tryModel(bytes, result.size, finding?.spot)
      setTrying(now => now?.result.id === result.id ? { result, ...place === undefined ? {} : { place } } : now)
    } catch (error) {
      setTrying(undefined)
      setNotice(reason(error))
    }
  }
  const removeTrial = (): void => {
    stage.current?.clearTrial()
    setTrying(undefined)
  }

  // ── Light and surfaces ─────────────────────────────────────────────────
  const searchSurfaces = async (words: string): Promise<void> => {
    setSurfaceQuery(words)
    if (words.trim() === '') {
      setSurfaceResults(undefined)
      return
    }
    try {
      const found = await (await blender(chatId, 'surfaces', { name: words })).json() as { results: DetailResult[] }
      setSurfaceResults(found.results)
    } catch (error) {
      setNotice(reason(error))
    }
  }
  /** Choose the parts whose surface changes, and look for surfaces by what they are. */
  const choosePart = (parts: readonly string[]): void => {
    setDetailing({ parts })
    stage.current?.choose(parts)
    void searchSurfaces(parts.length === 1 ? partLabel(parts[0] ?? '') : kindOf(parts) ?? partLabel(parts[0] ?? ''))
  }
  const openDetail = (part?: string): void => {
    putAway()
    closeFind()
    setShapesOpen(false)
    if (part === undefined) setDetailing({})
    else choosePart([part])
    if (lights.length === 0) {
      void blender(chatId, 'lights', { name: '' })
        .then(async response => (await response.json() as { results: DetailResult[] }).results)
        .then(setLights, (error: unknown) => { setNotice(reason(error)) })
    }
  }
  const closeDetail = (): void => {
    setDetailing(undefined)
    setSurfaceResults(undefined)
    stage.current?.choose('')
  }

  // ── Sketches ───────────────────────────────────────────────────────────
  const sketchKick = useRef<() => void>(() => undefined)
  const shapeCount = useRef<number>()
  const finishCount = useRef<number>()
  /** A finish that arrives for the shape on show replaces the plain view with the compare view. */
  const finished = useRef((_one: Shape): void => undefined)
  useEffect(() => {
    let stopped = false
    let timer: number | undefined
    const read = async (): Promise<void> => {
      window.clearTimeout(timer)
      try {
        const next = await (await blender(chatId, 'sketches')).json() as Sketches
        if (stopped) return
        // New shapes open the row of shapes; the ones already there leave it as the person left it.
        if (shapeCount.current !== undefined && next.shapes.length > shapeCount.current) setShapesOpen(true)
        shapeCount.current = next.shapes.length
        const finishes = next.shapes.reduce((sum, one) => sum + (one.finishes?.length ?? 0), 0)
        if (finishCount.current !== undefined && finishes > finishCount.current) {
          setShapesOpen(true)
          const newest = [...next.shapes].sort((a, b) => (finishOf(b)?.made ?? '').localeCompare(finishOf(a)?.made ?? ''))[0]
          if (newest !== undefined) finished.current(newest)
        }
        finishCount.current = finishes
        setSketches(next)
        const live = next.live
        if (pending || live.asking !== undefined || live.making !== undefined) timer = window.setTimeout(() => void read(), SKETCH_POLL_MS)
      } catch {
        // The bridge is between chats or restarting; the next reply reads again.
      }
    }
    void read()
    sketchKick.current = () => { void read() }
    return () => {
      stopped = true
      window.clearTimeout(timer)
      sketchKick.current = () => undefined
    }
  }, [chatId, pending])
  const answerSketch = async (yes: boolean): Promise<void> => {
    try {
      await blender(chatId, 'answer', { name: yes ? 'allow' : 'deny' })
    } catch (error) {
      setNotice(reason(error))
    }
    sketchKick.current()
  }
  const dismissSketch = (key: string): void => {
    setDismissed(key)
    void blender(chatId, 'clearSketch').catch(() => undefined)
  }
  /** Show one shape alone, in place of the room. */
  const showShape = async (one: Shape): Promise<void> => {
    putAway()
    stage.current?.clearTrial()
    setTrying(undefined)
    try {
      const blob = await (await blender(chatId, 'sketch', { name: String(one.shape) })).blob()
      const name = `Shape ${String(one.shape)}.glb`
      // A finished shape shows its finish beside the sketch, through the same camera.
      compareAfterLoad.current = finishOf(one) === undefined
        ? undefined
        : { name, bytes: await (await blender(chatId, 'finished', { name: String(one.shape) })).arrayBuffer() }
      setShape(one.shape)
      update({ file: new File([blob], name), notes: [] })
    } catch (error) {
      setNotice(reason(error))
    }
  }
  finished.current = (one: Shape): void => {
    if (one.shape === shape || shape === undefined) void showShape(one)
  }
  /** Stand a shape in the room, in its spot when it was made for one. Blender hears of it only when the person keeps it. */
  const trialOf = useRef(async (_one: Shape, _bytes: ArrayBuffer): Promise<void> => undefined)
  trialOf.current = async (one: Shape, bytes: ArrayBuffer): Promise<void> => {
    const finish = finishOf(one)
    const result: PropResult = {
      id: `shape:${String(one.shape)}`, name: t('model.shape.name', { number: one.shape }),
      source: finish === undefined ? one.modelName : t('model.finish.source', { finish: finish.modelName, sketch: one.modelName }),
      size: [0, 0, 0], licence: '', credit: null,
    }
    setTrying({ result, shape: one.shape })
    try {
      // Read from the stage, which may have loaded since this render.
      const fits = one.spot !== undefined && stage.current?.spots.some(candidate => candidate.part === one.spot) === true
      const spot = fits ? one.spot : undefined
      const place = await stage.current?.tryModel(bytes, [], spot)
      setTrying(now => now?.shape === one.shape ? { result, shape: one.shape, ...place === undefined ? {} : { place } } : now)
    } catch (error) {
      setTrying(undefined)
      setNotice(reason(error))
    }
  }
  const tryShape = async (one: Shape): Promise<void> => {
    try {
      // A finished shape goes into the room with its newest finish.
      const bytes = await (await blender(chatId, finishOf(one) === undefined ? 'sketch' : 'finished', { name: String(one.shape) })).arrayBuffer()
      if (shape === undefined) {
        await trialOf.current(one, bytes)
        return
      }
      // The room comes back first; the shape is stood in it once it has loaded.
      trialAfterLoad.current = { shape: one, bytes }
      backToScene()
      kick.current()
    } catch (error) {
      setNotice(reason(error))
    }
  }
  moving.current = {
    can: () => !busy && !working && peek === undefined && trying === undefined,
    moved: (part, at) => {
      setDraft(null)
      stage.current?.choose('')
      void perform('move', { name: part, at })
    },
  }

  // The notes wait in the message box and leave with the next message.
  const hash = stage.current?.hash ?? ''
  const actions = useRef({ remove, openNote })
  actions.current = { remove, openNote }
  useEffect(() => {
    const placeholder = notes.length > 0 ? t('model.ask.more') : review === undefined ? t('model.ask.new') : t('model.ask.change')
    const ids = new Set(notes.map(note => note.id))
    inputActions.enclose({
      placeholder,
      sends: notes.length > 0,
      view: notes.length === 0 ? undefined : (
        <div className={css.cards} data-model-notes="">
          {notes.map((note, index) => (
            <div key={note.id} className={css.card} data-note={note.id}>
              <button type="button" className={css.cardOpen} onClick={() => { actions.current.openNote(note) }}>
                <b className={css.number}>{index + 1}</b>
                <span>
                  <strong>{partLabel(note.part)}{note.seconds > 0 && ` · ${t('model.atSecond', { seconds: note.seconds.toFixed(1) })}`}</strong>
                  {note.text}
                </span>
              </button>
              <button type="button" className={css.cardRemove} aria-label={t('notes.delete', { number: index + 1 })} onClick={() => { actions.current.remove(note.id) }}>×</button>
            </div>
          ))}
        </div>
      ),
      wrap: text => review === undefined
        ? text
        : modelNotesMessage({ version: review.version, file: review.file.name, sha256: hash }, notes, text),
      sent: () => {
        const now = reviews.get(chatId)
        if (now === undefined) return
        update({ ...now, notes: now.notes.filter(note => !ids.has(note.id)) })
        setDraft(null)
        stage.current?.choose('')
      },
    })
  }, [notes.length === 0 ? null : notes, review, hash, inputActions, t, chatId, update])
  useEffect(() => () => { inputActions.enclose(null) }, [inputActions])

  // ── What the stage says about itself ───────────────────────────────────
  const linked = review?.version !== undefined
  const held = notes.length > 0
  const stageList = status.stages ?? []
  const detailParts = detailing?.parts
  /** The surfaces the place wears, one swatch for every part that wears the same one: the four walls are one. */
  const worn = surfaces.reduce<Worn[]>((all, one) => {
    const same = all.find(group => group.id === one.id)
    return same === undefined ? [...all, { id: one.id, name: one.name, parts: [one.part] }]
      : all.map(group => group === same ? { ...group, parts: [...group.parts, one.part] } : group)
  }, [])
  const partsLabel = (parts: readonly string[]): string => parts.length === 1
    ? partLabel(parts[0] ?? '')
    : t('model.detail.group', { part: kindOf(parts) ?? partLabel(parts[0] ?? ''), count: parts.length })
  /** Whether the parts being changed all wear this surface. */
  const wears = (id: string): boolean => detailParts !== undefined
    && detailParts.every(part => surfaces.some(one => one.part === part && one.id === id))
  const standing = review === undefined || working
    ? undefined
    : trying !== undefined
      ? { tone: 'wait', text: t('model.trial.state', { name: trying.result.name }) }
      : shape !== undefined && !linked
        ? { tone: 'wait', text: t(comparing ? 'model.finish.state' : 'model.shape.state', { number: shape }) }
        : peek !== undefined
          ? { tone: 'wait', text: t('model.state.peek', { name: peek.name }) }
          : !linked
            ? { tone: 'off', text: t('model.state.local') }
            : status.version !== undefined && status.version !== review.version && held
              ? { tone: 'wait', text: t('model.state.waiting') }
              : inBlender
                ? { tone: 'wait', text: t('model.state.open') }
                : status.stage !== undefined && stageList.length > 1 && status.stage !== stageList.at(-1)?.stage
                  ? { tone: 'on', text: t('model.state.stage', { stage: t(`model.stage.${status.stage}`) }) }
                  : { tone: 'on', text: versions.length > 1 && status.working !== undefined ? t('model.state.matchesVersion', { name: status.working }) : t('model.state.matches') }
  const choose = (why: 'open' | 'add'): void => {
    picking.current = why
    picker.current?.click()
  }
  const backToScene = (): void => {
    setShape(undefined)
    setComparing(false)
    compareAfterLoad.current = undefined
    reviews.delete(chatId)
    setReview(undefined)
    setReady(false)
    stage.current?.dispose()
    stage.current = undefined
  }
  const idle = !busy && !working
  const shownName = peek?.name ?? status.working
  const credits = models.flatMap(one => one.receipt.credit === null ? [] : [one.receipt.credit])
  // What the scene is made of, said under the reply that changed it.
  const shownShape = shapes.find(one => one.shape === shape)
  const shownFinish = comparing ? finishOf(shownShape) : undefined
  const finishPrice = sketches?.finish?.price ?? undefined
  // The finished card carries the way into the room, so the tray drops its own.
  const finishCard = ready && shownShape !== undefined && shownFinish !== undefined && trying === undefined
  // A finish changes no scene, so it is said on its own line under the reply.
  const done = shownFinish === undefined || linked
    ? undefined
    : priceText(shownFinish.price) === undefined
      ? t('model.fact.finished.unpriced', { time: clock(Date.parse(shownFinish.made)) })
      : t('model.fact.finished', { time: clock(Date.parse(shownFinish.made)), price: priceText(shownFinish.price) ?? '' })
  const fact = review?.version === undefined || peek !== undefined
    ? undefined
    : sketches?.spent !== null && sketches?.spent !== undefined
      ? sketches.spent
      : credits.length > 0
        ? credits.length === 1 ? t('model.fact.credits.one') : t('model.fact.credits.many', { count: credits.length })
        : status.stage === 'detailed' && peek === undefined
          ? t('model.fact.detail')
          : spots.length > 0
            ? spots.length === 1 ? t('model.fact.spots.one') : t('model.fact.spots.many', { count: spots.length })
            : t(models.length > 0 ? 'model.fact.free' : 'model.fact.plain')
  const listed = models.length > 0 ? models.length : spots.length
  const listLabel = models.length > 0
    ? listed === 1 ? t('model.objects.one') : t('model.objects.many', { count: listed })
    : listed === 1 ? t('model.spots.one') : t('model.spots.many', { count: listed })
  const lookAt = (part: string): void => {
    setFocused(part)
    stage.current?.focus(part)
  }
  const dragSheet = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const surface = root.current?.closest<HTMLElement>(SURFACE)
    if (!event.currentTarget.hasPointerCapture(event.pointerId) || surface === null || surface === undefined) return
    const area = surface.getBoundingClientRect()
    const zoom = area.height / Math.max(1, surface.clientHeight)
    setSheet(Math.round(Math.min(surface.clientHeight - 160, Math.max(240, (area.bottom - event.clientY) / zoom))))
  }
  return (
    <div
      ref={root} className={`${gallery.root ?? ''} ${css.view ?? ''}`} data-gallery-root="" data-gallery-kind="3d"
      data-conversation-composer-overlay="" data-model-narrow={narrow ? '' : undefined} data-model-tray={tray ? '' : undefined}
    >
      <GalleryBackdrop model />
      <div ref={host} className={css.stage} data-model-stage="" data-working={working ? '' : undefined} />
      <div className={css.over}>
        {review === undefined && (
          <div className={css.start}>
            <h2>{t('model.start')}</h2>
            <p>{t(status.installed === false ? 'model.start.blender' : 'model.start.how')}</p>
            {status.installed !== false && (
              <>
                <div className={css.starts} role="group" aria-label={t('model.start.ways')} data-model-starts="">
                  {STARTS.map(kind => (
                    <button key={kind} type="button" className={css.startCard} disabled={!idle} onClick={() => { inputActions.setDraft(t(`model.start.${kind}.example`)) }}>
                      <strong>{t(`model.start.${kind}`)}</strong>
                      <span>{t(`model.start.${kind}.example`)}</span>
                    </button>
                  ))}
                </div>
                <p className={css.startNote}>{t('model.start.attach')}</p>
              </>
            )}
            {status.installed === false
              ? <a className={css.capsule} href="https://www.blender.org/download/" target="_blank" rel="noreferrer">{t('model.action.getBlender')}</a>
              : <button type="button" className={css.capsule} disabled={!idle} onClick={() => { choose('open') }}>{t('model.action.openFile')}</button>}
          </div>
        )}
        {review !== undefined && !ready && <p className={css.loading} role="status">{t(invalid ? 'model.invalid' : 'model.loading')}</p>}
        <div ref={overlay} className={css.pins}>
          {ready && !working && (inside || !canOpen) && spots.map(spot => (
            <button
              key={spot.part} type="button" className={css.spotLabel} data-model-at={JSON.stringify({ part: spot.part, at: spot.at })} data-model-spot={spot.part}
              aria-pressed={draft?.part === spot.part} disabled={peek !== undefined}
              onClick={() => { picked.current({ part: spot.part, at: spot.at }) }}
            >
              {partLabel(spot.part)}
            </button>
          ))}
          {ready && !working && notes.map((note, index) => note.id !== draft?.id && (
            <button
              key={note.id} type="button" className={css.pin} data-model-at={JSON.stringify({ part: note.part, at: note.at })}
              aria-label={t('model.pin', { number: index + 1, part: partLabel(note.part) })} onClick={() => { openNote(note) }}
            >
              {index + 1}
            </button>
          ))}
          {ready && draft !== null && (
            <div className={css.draft} data-model-at={JSON.stringify({ part: draft.part, at: draft.at })} data-model-draft="">
              <b className={css.pin}>{(draft.id === undefined ? notes.length : notes.findIndex(note => note.id === draft.id)) + 1}</b>
              <div className={css.note}>
                <NoteBox
                  draft={draft} t={t} detail={spotSize(spots.find(spot => spot.part === draft.part), t)}
                  extra={spots.some(spot => spot.part === draft.part)
                    ? [
                      { label: t('model.find.spot'), name: 'find-spot', run: () => { find({ query: partLabel(draft.part), spot: draft.part }) } },
                      {
                        label: sketches?.next?.price === null || sketches?.next?.price === undefined
                          ? t('model.shape.forSpot.free')
                          : t('model.shape.forSpot', { price: sketches.next.price }),
                        name: 'sketch-spot',
                        run: () => {
                          const part = partLabel(draft.part)
                          setDraft(null)
                          stage.current?.choose('')
                          inputActions.setDraft(t('model.shape.forSpot.draft', { part }))
                        },
                      },
                    ]
                    : models.some(one => one.part === draft.part)
                      ? undefined
                      : [{ label: t('model.detail.part'), name: 'detail-part', run: () => { const part = draft.part; setDraft(null); openDetail(part) } }]}
                  onText={(text) => { setDraft({ ...draft, text }) }}
                  onSave={putAway}
                  onDelete={() => { if (draft.id !== undefined) remove(draft.id) }}
                  onCancel={() => { setDraft(null); stage.current?.choose('') }}
                />
              </div>
            </div>
          )}
          {ready && comparing && shownFinish !== undefined && trying === undefined && (
            <div className={css.split} style={{ left: `${String(split * 100)}%`, top: inset.top, bottom: inset.bottom }} data-model-split="">
              <span className={css.splitTag} data-side="sketch">{t('model.finish.sketch')}</span>
              <span className={css.splitTag} data-side="finish">{t('model.finish.finish')}</span>
              <button
                type="button" className={css.splitHandle} aria-label={t('model.finish.line')}
                onPointerDown={(event) => {
                  event.stopPropagation()
                  event.currentTarget.setPointerCapture(event.pointerId)
                }}
                onPointerMove={(event) => {
                  if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
                  const area = host.current?.getBoundingClientRect()
                  if (area === undefined || area.width === 0) return
                  const share = Math.min(1, Math.max(0, (event.clientX - area.left) / area.width))
                  stage.current?.setSplit(share)
                  setSplit(share)
                }}
                onKeyDown={(event) => {
                  const step = event.key === 'ArrowLeft' ? -0.05 : event.key === 'ArrowRight' ? 0.05 : 0
                  if (step === 0) return
                  const share = Math.min(1, Math.max(0, split + step))
                  stage.current?.setSplit(share)
                  setSplit(share)
                }}
              >
                <span aria-hidden>‹›</span>
              </button>
            </div>
          )}
          {ready && trying?.place !== undefined && (
            <div className={css.draft} data-model-at={JSON.stringify({ part: TRIAL, at: { point: [0, 0, 0], normal: [0, 1, 0] } })} data-model-trial="">
              <div className={`${css.note ?? ''} ${css.trialCard ?? ''}`}>
                <strong className={css.noteTitle}>{trying.result.name}</strong>
                {trying.shape === undefined
                  ? (
                    <>
                      <small className={css.noteDetail}>{sizeText(trying.result.size, t)}</small>
                      <small className={css.noteDetail}>
                        {t(trying.result.credit === null ? 'model.trial.source' : 'model.trial.credit', { source: trying.result.source })}
                      </small>
                    </>
                  )
                  : (
                    <small className={css.noteDetail}>
                      {t(finishOf(shapes.find(one => one.shape === trying.shape)) === undefined ? 'model.shape.trial' : 'model.finish.trial', { model: trying.result.source })}
                    </small>
                  )}
                <div className={css.noteActions}>
                  <button type="button" className={css.quiet} onClick={removeTrial}>{t('model.trial.remove')}</button>
                  <button
                    type="button" className={css.primary} disabled={!idle}
                    onClick={() => {
                      if (trying.place === undefined) return
                      if (trying.shape === undefined) void perform('keep', { name: trying.result.id, place: trying.place })
                      else void perform('placeSketch', { name: String(trying.shape), place: trying.place })
                    }}
                  >
                    {t('model.trial.keep')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
        {finishCard && (
          <div className={`${css.note ?? ''} ${css.finishCard ?? ''}`} data-model-finish="">
            <strong className={css.noteTitle}>{shownFinish.style === '' ? t('model.finish.fromPicture') : sentence(shownFinish.style)}</strong>
            <small className={css.noteDetail}>{t('model.finish.kept')}</small>
            <div className={css.noteActions}>
              <button type="button" className={css.build} disabled={!idle} data-model-finish-room="" onClick={() => { void tryShape(shownShape) }}>
                {t('model.finish.room')}
              </button>
              <button
                type="button" className={css.lookInside} disabled={!idle} data-model-finish-again=""
                onClick={() => { inputActions.setDraft(t('model.finish.draft', { number: shownShape.shape })) }}
              >
                {finishPrice === undefined || finishPrice === null ? t('model.finish.again.free') : t('model.finish.again', { price: finishPrice })}
              </button>
            </div>
          </div>
        )}
        <div className={css.top}>
          {standing !== undefined && <span className={css.standing} data-model-state={standing.tone}><i />{standing.text}</span>}
          {working && (
            <span className={css.working} role="status">
              <i />{t('model.working')}
              {pending && <button type="button" onClick={stop}>{t('model.stop')}</button>}
            </span>
          )}
          <span className={css.gap} />
          {review !== undefined && !linked && shape !== undefined && status.version !== undefined && (
            <button type="button" className={css.capsule} onClick={backToScene} data-model-room="">{t('model.shape.room')}</button>
          )}
          {review !== undefined && !linked && shape === undefined && (
            <>
              {status.version !== undefined && <button type="button" className={css.capsule} disabled={!idle} onClick={backToScene}>{t('model.action.back')}</button>}
              <button type="button" className={`${css.capsule ?? ''} ${css.strong ?? ''}`} disabled={!idle || held} onClick={() => { void perform('import', { file: review.file }) }}>
                {t('model.action.import')}
              </button>
            </>
          )}
          {linked && (
            <>
              {ready && listed > 0 && (
                <Menu
                  label={t('model.objects')} name="objects"
                  rows={[
                    ...models.map(one => ({
                      key: 'model:' + one.part, label: partLabel(one.part),
                      note: one.receipt.paid !== undefined
                        ? t(one.receipt.paid === '' ? 'model.object.sketch.unpriced' : 'model.object.sketch', { source: one.receipt.source, price: one.receipt.paid })
                        : t(one.receipt.credit === null ? 'model.object.free' : 'model.object.credit', { source: one.receipt.source }),
                      run: () => { lookAt(one.part) },
                    })),
                    ...spots.map(one => ({ key: 'spot:' + one.part, label: partLabel(one.part), note: t('model.object.spot'), run: () => { lookAt(one.part) } })),
                    ...credits.length === 0 ? [] : [{
                      key: 'credits', label: t('model.credits.copy'), note: credits.join(' · '),
                      run: () => { void navigator.clipboard.writeText(credits.join('\n')) },
                    }],
                  ]}
                >
                  {listLabel}<Chevron />
                </Menu>
              )}
              <button type="button" className={css.capsule} disabled={!idle || peek !== undefined} onClick={() => { void perform('open') }}>{t('model.action.open')}</button>
              <Menu
                label={t('model.render')} name="render" disabled={!idle || peek !== undefined}
                rows={[
                  { key: 'still', label: t('model.action.still'), note: t('model.action.still.note'), run: () => { void perform('still') } },
                  { key: 'movie', label: t('model.action.movie'), note: t(duration > 0 ? 'model.action.movie.note' : 'model.action.movie.none'), disabled: duration === 0, run: () => { void perform('movie') } },
                  ...status.file === undefined ? [] : [{ key: 'reveal', label: t('model.action.reveal'), run: () => { void perform('reveal') } }],
                ]}
              >
                {t('model.render')}<Chevron />
              </Menu>
              <Menu
                label={t('model.more')} name="more" disabled={!idle}
                rows={[
                  { key: 'find', label: t('model.find'), note: t('model.find.note'), disabled: peek !== undefined, run: () => { closeDetail(); find({ query: '' }) } },
                  { key: 'detail', label: t('model.detail.open'), note: t('model.detail.open.note'), disabled: peek !== undefined, run: () => { openDetail() } },
                  ...shapes.length === 0 ? [] : [{
                    key: 'shapes', label: t('model.shapes.open'),
                    note: shapes.length === 1 ? t('model.shapes.one') : t('model.shapes.many', { count: shapes.length }),
                    run: () => { setFinding(undefined); closeDetail(); setShapesOpen(true) },
                  }],
                  { key: 'import', label: t('model.action.add'), ...held ? { note: t('model.held') } : {}, disabled: held, run: () => { choose('add') } },
                  { key: 'openFile', label: t('model.action.openOther'), ...held ? { note: t('model.held') } : {}, disabled: held, run: () => { choose('open') } },
                  { key: 'sync', label: t('model.action.sync'), ...held ? { note: t('model.held') } : {}, disabled: held, run: () => { void perform('sync') } },
                  { key: 'source', label: t('model.action.source'), run: () => { void perform('source') } },
                ]}
              >
                <Dots />
              </Menu>
            </>
          )}
        </div>
        {(notice !== '' || connection !== '') && (
          <div className={css.notice} role="alert">
            {notice || connection}
            {notice !== '' && <button type="button" aria-label={t('gallery.close')} onClick={() => { setNotice('') }}>×</button>}
          </div>
        )}
        {ready && (
          <div className={css.foot}>
            {duration > 0
              ? (
                <div className={css.timeline} data-model-timeline="">
                  <button
                    type="button" aria-label={t(playing ? 'model.pause' : 'model.play')}
                    onClick={() => {
                      if (playing) stage.current?.pause()
                      else {
                        putAway()
                        stage.current?.play(seconds, setSeconds)
                      }
                      setPlaying(!playing)
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden fill="currentColor">{playing ? <path d="M2 1h3v10H2zM7 1h3v10H7z" /> : <path d="M2.5 1v10L11 6z" />}</svg>
                  </button>
                  <input
                    type="range" min={0} max={duration} step={0.001} value={seconds} aria-label={t('model.time')}
                    onChange={(event) => {
                      const value = Number(event.target.value)
                      halt()
                      setSeconds(value)
                      stage.current?.seek(value)
                    }}
                  />
                  <span>{t('model.seconds', { now: seconds.toFixed(1), all: duration.toFixed(1).replace(/\.0$/, '') })}</span>
                </div>
              )
              : (
                <span className={css.hint}>
                  {draft !== null
                    ? t('model.hint.chosen', { part: partLabel(draft.part) })
                    : (detailing !== undefined || (status.stage === 'detailed' && linked && duration === 0)) && trying === undefined && peek === undefined
                      ? detailing?.parts === undefined ? t('model.hint.detail') : t('model.hint.detail.part', { part: partsLabel(detailing.parts) })
                      : t(trying !== undefined
                        ? 'model.hint.trial'
                        : peek !== undefined ? 'model.hint.peek' : comparing && !linked ? 'model.hint.finish' : shape !== undefined && !linked ? 'model.hint.shape' : spots.length > 0 && (inside || !canOpen) ? 'model.hint.spots' : 'model.hint')}
                </span>
              )}
            {linked && peek === undefined && stageList.length > 1 && (
              <div className={css.segmented} role="group" aria-label={t('model.stages')} data-model-stages="">
                {stageList.map(one => (
                  <button
                    key={one.stage} type="button" className={css.segment} aria-pressed={status.stage === one.stage} disabled={!idle}
                    data-model-stage-pick={one.stage}
                    onClick={() => { if (status.stage !== one.stage) void perform('stage', { name: one.stage }) }}
                  >
                    {t(`model.stage.${one.stage}`)}
                  </button>
                ))}
              </div>
            )}
            {canOpen && (
              <div className={css.segmented} role="group" aria-label={t('model.openUp')} data-model-open="">
                {[{ on: true, label: t('model.inside') }, { on: false, label: t('model.outside') }].map(({ on, label }) => (
                  <button key={label} type="button" className={css.segment} aria-pressed={inside === on} onClick={() => { setInside(on) }}>{label}</button>
                ))}
              </div>
            )}
            {(draft !== null || focused !== '') && (
              <div className={css.segmented} role="group" aria-label={t('model.look')} data-model-look="">
                {[{ part: '', label: t('model.look.whole') }, { part: draft?.part ?? focused, label: partLabel(draft?.part ?? focused) }].map(({ part, label }) => (
                  <button
                    key={part === '' ? 'whole' : 'part'} type="button" className={css.segment} aria-pressed={focused === part}
                    onClick={() => {
                      setFocused(part)
                      stage.current?.focus(part)
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button" className={css.capsule}
              onClick={() => {
                setFocused('')
                stage.current?.reset()
              }}
            >
              {t('model.reset')}
            </button>
          </div>
        )}
        {tray && finding !== undefined && (
          <div className={`${css.tray ?? ''} ${css.find ?? ''}`} data-model-find="">
            <div className={css.findHead}>
              <form
                className={css.findSearch} role="search"
                onSubmit={(event) => {
                  event.preventDefault()
                  void search(query)
                }}
              >
                <input type="search" value={query} placeholder={t('model.find.search')} aria-label={t('model.find.search')} onChange={(event) => { setQuery(event.target.value) }} />
              </form>
              <span className={css.findCount} role="status">
                {searching
                  ? t('model.find.searching')
                  : results === undefined
                    ? ''
                    : results.length === 0
                      ? t('model.find.none')
                      : results.length === 1 ? t('model.find.count.one', { source: 'Poly Haven' }) : t('model.find.count.many', { count: results.length, source: 'Poly Haven' })}
              </span>
              {finding.spot !== undefined && <span className={css.findFor}>{t('model.find.forSpot', { part: partLabel(finding.spot) })}</span>}
              <button type="button" className={css.findClose} aria-label={t('model.find.close')} onClick={closeFind}>×</button>
            </div>
            <div className={css.results} role="group" aria-label={t('model.find.search')}>
              {results?.length === 0 && query.trim() !== '' && (
                <div className={css.noMatch} data-model-no-match="">
                  <span>{t('model.find.sketch', { query: query.trim() })}</span>
                  <button
                    type="button" className={css.primary} disabled={!idle}
                    onClick={() => {
                      inputActions.setDraft(finding.spot === undefined
                        ? t('model.find.sketch.draft', { query: query.trim() })
                        : t('model.shape.forSpot.draft', { part: partLabel(finding.spot) }))
                      closeFind()
                    }}
                  >
                    {sketches?.next?.price === null || sketches?.next?.price === undefined
                      ? t('model.find.sketch.free')
                      : t('model.find.sketch.button', { price: sketches.next.price })}
                  </button>
                </div>
              )}
              {(results ?? []).map(one => (
                <button
                  key={one.id} type="button" className={css.result} aria-pressed={trying?.result.id === one.id} data-model-result={one.id}
                  title={one.name} disabled={!idle || peek !== undefined}
                  onClick={() => { void tryResult(one) }}
                >
                  <Thumb chatId={chatId} model={one.id} />
                  <span>{sizeText(one.size, t).replace(/, .*$/, '')}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {tray && finding === undefined && detailing !== undefined && (
          <div className={`${css.tray ?? ''} ${css.detail ?? ''}`} data-model-detail="">
            <section className={css.detailGroup} aria-label={t('model.detail.light')} data-model-lights="">
              <strong className={css.detailHead}>{t('model.detail.light')}</strong>
              <div className={css.swatches}>
                <button
                  type="button" className={`${css.swatch ?? ''} ${css.lightSwatch ?? ''}`} aria-pressed={lit === undefined} disabled={!idle || peek !== undefined}
                  data-model-light="" onClick={() => { if (lit !== undefined) void perform('light', { name: '' }) }}
                >
                  <span className={css.studio} aria-hidden />
                  <span>{t('model.detail.studio')}</span>
                </button>
                {lights.map(one => (
                  <button
                    key={one.id} type="button" className={`${css.swatch ?? ''} ${css.lightSwatch ?? ''}`} aria-pressed={lit?.id === one.id} disabled={!idle || peek !== undefined}
                    data-model-light={one.id} title={one.name}
                    onClick={() => { if (lit?.id !== one.id) void perform('light', { name: one.id }) }}
                  >
                    <Thumb chatId={chatId} model={one.id} />
                    <span>{one.name}</span>
                  </button>
                ))}
              </div>
            </section>
            <section className={`${css.detailGroup ?? ''} ${css.detailSurfaces ?? ''}`} aria-label={t('model.detail.surfaces')} data-model-surfaces="">
              <div className={css.detailHead}>
                {detailing.parts === undefined
                  ? (
                    <>
                      <strong>{t('model.detail.surfaces')}</strong>
                      <span className={css.detailNote}>{t(surfaces.length === 0 ? 'model.detail.none' : 'model.detail.note')}</span>
                    </>
                  )
                  : (
                    <>
                      <button type="button" className={css.detailBack} onClick={() => { setDetailing({}); setSurfaceResults(undefined); stage.current?.choose('') }}>
                        {t('model.detail.surfaces')}
                      </button>
                      <strong data-model-detail-part="">{partsLabel(detailing.parts)}</strong>
                      <form
                        className={css.findSearch} role="search"
                        onSubmit={(event) => {
                          event.preventDefault()
                          void searchSurfaces(surfaceQuery)
                        }}
                      >
                        <input
                          type="search" value={surfaceQuery} placeholder={t('model.detail.search')} aria-label={t('model.detail.search')}
                          onChange={(event) => { setSurfaceQuery(event.target.value) }}
                        />
                      </form>
                    </>
                  )}
                <button type="button" className={css.findClose} aria-label={t('model.detail.close')} onClick={closeDetail}>×</button>
              </div>
              <div className={css.swatches}>
                {detailParts === undefined
                  ? (
                    <>
                      {worn.map(one => (
                        <button
                          key={one.id} type="button" className={css.swatch} title={one.name} disabled={!idle || peek !== undefined}
                          data-model-surface-part={one.parts.join(', ')} onClick={() => { choosePart(one.parts) }}
                        >
                          <Thumb chatId={chatId} model={one.id} />
                          <span>{partsLabel(one.parts)}</span>
                        </button>
                      ))}
                    </>
                  )
                  : (
                    <>
                      {surfaces.some(one => detailParts.includes(one.part)) && (
                        <button
                          type="button" className={css.swatch} disabled={!idle || peek !== undefined} data-model-surface=""
                          onClick={() => { void perform('surface', { parts: detailParts, detail: '' }) }}
                        >
                          <span className={css.studio} aria-hidden />
                          <span>{t('model.detail.plain')}</span>
                        </button>
                      )}
                      {(surfaceResults ?? []).map(one => (
                        <button
                          key={one.id} type="button" className={css.swatch} title={one.name} disabled={!idle || peek !== undefined}
                          aria-pressed={wears(one.id)} data-model-surface={one.id}
                          onClick={() => { void perform('surface', { parts: detailParts, detail: one.id }) }}
                        >
                          <Thumb chatId={chatId} model={one.id} />
                          <span>{one.name}</span>
                        </button>
                      ))}
                      {surfaceResults?.length === 0 && <p className={css.detailNote}>{t('model.detail.noMatch')}</p>}
                    </>
                  )}
              </div>
            </section>
          </div>
        )}
        {tray && finding === undefined && detailing === undefined && shapesTray && (
          <div className={css.tray} data-model-shapes="">
            <div className={css.versions} role="group" aria-label={t('model.shapes')}>
              {shapes.map(one => (
                <button
                  key={one.id} type="button" className={css.version} aria-pressed={one.shape === shape} data-model-shape={one.shape}
                  title={one.prompt} disabled={busy}
                  onClick={() => { void showShape(one) }}
                >
                  <ShapeThumb chatId={chatId} shape={one.shape} />
                  <span>{t('model.shape.name', { number: one.shape })}</span>
                </button>
              ))}
              {Array.from({ length: Math.max(0, (sketchLive.making?.count ?? 0) - (sketchLive.making?.done ?? 0)) }, (_, index) => (
                <span key={`making-${String(index)}`} className={`${css.version ?? ''} ${css.makingShape ?? ''}`} data-model-shape-making="">
                  <span className={css.thumbEmpty} />
                  <span>{t('model.shape.name', { number: shapes.length + index + 1 })}</span>
                </span>
              ))}
              <button
                type="button" className={`${css.version ?? ''} ${css.another ?? ''}`} disabled={!idle} data-model-shape-another=""
                onClick={() => { inputActions.setDraft(t('model.shape.another.draft')) }}
              >
                <span className={css.plus} aria-hidden>+</span>
                <span>{sketches?.next?.price === null || sketches?.next?.price === undefined ? t('model.version.another') : t('model.shape.another', { price: sketches.next.price })}</span>
              </button>
            </div>
            <div className={css.trayActions}>
              {shape !== undefined && finishOf(shownShape) === undefined && sketches?.finish !== null && sketches?.finish !== undefined && (
                <button
                  type="button" className={css.lookInside} disabled={!idle} data-model-shape-finish=""
                  onClick={() => { inputActions.setDraft(t('model.finish.draft', { number: shape })) }}
                >
                  {sketches.finish.price === null
                    ? t('model.shape.finish.free', { number: shape })
                    : t('model.shape.finish', { number: shape, price: sketches.finish.price })}
                </button>
              )}
              {!finishCard && <button
                type="button" className={css.build} disabled={!idle || shape === undefined || trying !== undefined}
                onClick={() => {
                  const one = shapes.find(candidate => candidate.shape === shape)
                  if (one !== undefined) void tryShape(one)
                }}
              >
                {t('model.shape.try')}
              </button>}
              <button
                type="button" className={css.lookInside} data-model-shapes-close=""
                onClick={() => {
                  setShapesOpen(false)
                  if (shape !== undefined) backToScene()
                }}
              >
                {t('model.shapes.close')}
              </button>
            </div>
          </div>
        )}
        {tray && finding === undefined && detailing === undefined && !shapesTray && (
          <div className={css.tray} data-model-versions="">
            <div className={css.versions} role="group" aria-label={t('model.versions')}>
              {versions.map(one => (
                <button
                  key={one.name} type="button" className={css.version} aria-pressed={one.name === shownName} data-model-version={one.name}
                  disabled={!idle}
                  onClick={() => {
                    putAway()
                    setPeek(one.name === status.working ? undefined : one)
                  }}
                >
                  <Thumb chatId={chatId} version={one.version} />
                  <span>{one.name}</span>
                </button>
              ))}
              <button type="button" className={`${css.version ?? ''} ${css.another ?? ''}`} disabled={!idle} onClick={() => { inputActions.setDraft(t('model.version.another.draft')) }}>
                <span className={css.plus} aria-hidden>+</span>
                <span>{t('model.version.another')}</span>
              </button>
            </div>
            <div className={css.trayActions}>
              <button
                type="button" className={css.build} disabled={!idle || peek === undefined}
                onClick={() => { if (peek !== undefined) void perform('choose', { name: peek.name }) }}
              >
                {t('model.version.build')}
              </button>
              {canOpen && (
                <button type="button" className={css.lookInside} onClick={() => { setInside(!inside) }}>
                  {t(inside ? 'model.version.outside' : 'model.version.inside')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      <section className={css.column} data-model-column="">
        {narrow && (
          <button
            type="button" className={css.handle} aria-label={t('model.sheet')}
            onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId) }}
            onPointerMove={dragSheet}
            onKeyDown={(event) => {
              if (event.key === 'ArrowUp') setSheet(now => now + 40)
              if (event.key === 'ArrowDown') setSheet(now => Math.max(240, now - 40))
            }}
          />
        )}
        <Messages turns={turns} updated={updates.get(chatId)} fact={fact} done={done} t={t} />
        {sketchLive.asking !== undefined && (
          <div className={css.askCard} role="group" aria-label={t('model.ask.title')} data-model-ask="">
            <p>{sketchLive.asking.question}</p>
            <div className={css.noteActions}>
              <button type="button" className={css.quiet} onClick={() => { void answerSketch(false) }}>{t('model.ask.deny')}</button>
              <button type="button" className={css.primary} onClick={() => { void answerSketch(true) }}>{t('model.ask.allow')}</button>
            </div>
          </div>
        )}
        {sketchLive.asking === undefined && sketchLive.making !== undefined && (
          <div className={css.askCard} role="status" data-model-making="">
            <p>
              {sketchLive.making.finish !== undefined
                ? t('model.finish.making', { model: sketchLive.making.model, number: sketchLive.making.finish, price: sketchLive.making.price })
                : sketchLive.making.count - sketchLive.making.done <= 1
                  ? t('model.shape.making.one', { model: sketchLive.making.model, number: shapes.length + 1, price: sketchLive.making.price })
                  : t('model.shape.making.many', {
                    model: sketchLive.making.model, from: shapes.length + 1,
                    to: shapes.length + sketchLive.making.count - sketchLive.making.done, price: sketchLive.making.price,
                  })}
            </p>
            {pending && (
              <div className={css.noteActions}>
                <span />
                <button type="button" className={css.quiet} onClick={stop}>{t('model.stop')}</button>
              </div>
            )}
          </div>
        )}
        {sketchLive.failed !== undefined && dismissed !== `failed:${sketchLive.failed.reason}` && (
          <div className={css.askCard} role="alert" data-model-sketch-failed="">
            <p>
              {sketchLive.failed.finish === undefined
                ? t('model.shape.failed', { model: sketchLive.failed.model })
                : t('model.finish.failed', { model: sketchLive.failed.model, number: sketchLive.failed.finish })}
            </p>
            <small className={css.noteDetail}>{sketchLive.failed.reason}</small>
            <div className={css.noteActions}>
              <button type="button" className={css.quiet} onClick={() => { dismissSketch(`failed:${sketchLive.failed?.reason ?? ''}`) }}>{t('model.ask.later')}</button>
              <button
                type="button" className={css.primary} disabled={!idle}
                onClick={() => {
                  const failed = sketchLive.failed
                  dismissSketch(`failed:${failed?.reason ?? ''}`)
                  inputActions.setDraft(failed?.finish === undefined ? t('model.shape.again.draft') : t('model.finish.again.draft', { number: failed.finish }))
                }}
              >
                {(() => {
                  const price = sketchLive.failed.finish === undefined ? sketches?.next?.price : sketches?.finish?.price
                  return price === null || price === undefined ? t('model.shape.again.free') : t('model.shape.again', { price })
                })()}
              </button>
            </div>
          </div>
        )}
        {sketchLive.refused !== undefined && dismissed !== `refused:${sketchLive.refused.prompt}` && (
          <div className={css.askCard} role="group" aria-label={t('model.ask.title')} data-model-sketch-refused="">
            <p>{t('model.shape.refused')}</p>
            <div className={css.noteActions}>
              <button
                type="button" className={css.quiet} disabled={!idle}
                onClick={() => {
                  dismissSketch(`refused:${sketchLive.refused?.prompt ?? ''}`)
                  inputActions.setDraft(t('model.shape.build.draft'))
                }}
              >
                {t('model.shape.build')}
              </button>
              <button
                type="button" className={css.primary} disabled={!idle || !ready}
                onClick={() => {
                  const prompt = sketchLive.refused?.prompt ?? ''
                  dismissSketch(`refused:${prompt}`)
                  find({ query: prompt.split(/[,.;]/)[0]?.split(' ').slice(-3).join(' ') ?? prompt })
                }}
              >
                {t('model.shape.findFree')}
              </button>
            </div>
          </div>
        )}
      </section>
      <input
        hidden ref={picker} type="file" accept=".glb" aria-label={t('model.action.openFile')}
        onChange={(event) => {
          const next = event.target.files?.[0]
          event.target.value = ''
          if (next === undefined) return
          if (picking.current === 'add') void perform('import', { file: next })
          else update({ file: next, notes: [] })
        }}
      />
    </div>
  )
}
