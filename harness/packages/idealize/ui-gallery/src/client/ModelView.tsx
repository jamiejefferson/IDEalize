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
import { mountModel } from './model-stage.ts'
import type { ModelStage, StagePose } from './model-stage.ts'
import gallery from './GalleryView.module.css'
import css from './ModelView.module.css'

type ModelProps = ConvViewProps & InjectFace<{ chatId: string; stop: () => void }> & PropsLocale<'idealize-gallery'>
type Translate = ModelProps['t']

/** What one chat has open: the scene's own version, or a local file that is not in the scene. */
interface Review { version?: string; file: File; notes: readonly ModelNote[] }
/** A part the person pressed, and the note being written on it. */
interface Draft { id?: number; part: string; at: PartSpot; text: string }
/** The Blender bridge's answer to `status`. */
interface BlenderStatus { version?: string; file?: string; busy: boolean; installed?: boolean }

// Kept for the life of the window, so a chat left and returned to still has its model, its notes and its angle.
const reviews = new Map<string, Review>()
const poses = new Map<string, StagePose>()
const updates = new Map<string, number>()

/** The chat column's width and the gap round it, as the stylesheet lays them out. */
const COLUMN = 356
/** Under this width the chat becomes a sheet below the model. */
const NARROW = 760
const BAR = 64
const SURFACE = '[data-idealize-surface="chat"]'
const POLL_MS = 1500

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** Ask the Blender bridge for one thing. */
async function blender(id: string, action: string, extra: { version?: string; file?: File } = {}): Promise<Response> {
  const response = await fetch('/idealize/blender', extra.file !== undefined
    ? {
      method: 'POST',
      headers: { 'x-idealize-auth': '1', 'x-idealize-chat': id, 'content-type': 'model/gltf-binary' },
      body: extra.file,
    }
    : {
      method: 'POST',
      headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ id, action, version: extra.version }),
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
function NoteBox({ draft, t, onText, onSave, onDelete, onCancel }: {
  draft: Draft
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
      <div className={css.noteActions}>
        <button type="button" className={css.quiet} onClick={draft.id === undefined ? onCancel : onDelete}>
          {t(draft.id === undefined ? 'model.note.cancel' : 'model.note.delete')}
        </button>
        <button type="button" className={css.primary} disabled={!ready} onClick={onSave}>{t('model.note.save')}</button>
      </div>
    </>
  )
}

/** The chat's own history, in the column. */
function Messages({ turns, updated, t }: { turns: readonly GalleryTurn[]; updated: number | undefined; t: Translate }): ReactNode {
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
              <div key={seq} className={css.question} data-latest-message={seq === latestMessage ? '' : undefined}>{withoutModelTag(text)}</div>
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
                {t('model.updatedAt', { time: clock(updated) })}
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
  const [sheet, setSheet] = useState(0)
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
  const inset = useMemo((): StageInset => narrow
    ? { left: 0, right: 0, top: BAR, bottom: sheet + BAR }
    : { left: COLUMN, right: 0, top: BAR, bottom: BAR }, [narrow, sheet])
  const insetNow = useRef(inset)
  insetNow.current = inset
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
  const perform = async (action: string, extra: { file?: File } = {}): Promise<void> => {
    setBusy(true)
    setNotice('')
    try {
      await blender(chatId, action, extra)
      if (action === 'open') setInBlender(true)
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
  useEffect(() => {
    let stopped = false
    // Asked afresh after every answer, because the chat can close while Blender replies.
    const open = (): boolean => !stopped
    let timer: number | undefined
    const check = async (): Promise<void> => {
      try {
        const state = await (await blender(chatId, 'status')).json() as BlenderStatus
        if (!open()) return
        setConnection('')
        setStatus(state)
        const last = reviews.get(chatId)
        // A local file stays until the person goes back to the scene, and unsent notes hold the version they were left on.
        if (state.version !== undefined && (last === undefined || last.version !== undefined)
          && state.version !== last?.version && (last?.notes.length ?? 0) === 0) {
          const blob = await (await blender(chatId, 'preview', { version: state.version })).blob()
          if (open() && reviews.get(chatId) === last) {
            if (last !== undefined) updates.set(chatId, Date.now())
            update({ version: state.version, file: new File([blob], 'Scene.glb'), notes: [] })
          }
        }
      } catch (error) {
        if (open()) setConnection(reason(error))
      }
      if (open()) timer = window.setTimeout(() => void check(), POLL_MS)
    }
    void check()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [chatId, update])

  // ── The stage ──────────────────────────────────────────────────────────
  const file = review?.file
  const picked = useRef<(hit: { part: string; at: PartSpot } | null) => void>(() => undefined)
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
    }).then((next) => {
      if (cancelled) {
        next.dispose()
        return
      }
      // The last version stays on screen until this one can take its place.
      stage.current?.dispose()
      stage.current = next
      next.reframe(insetNow.current)
      setDraft(null)
      setPlaying(false)
      setSeconds(0)
      setDuration(next.duration)
      setReady(true)
    }, () => { if (!cancelled) setInvalid(true) })
    return () => {
      cancelled = true
      if (stage.current !== undefined) poses.set(chatId, stage.current.pose())
    }
  }, [file, chatId, follow])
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
    if (hit === null || working) return
    halt()
    stage.current?.choose(hit.part)
    setDraft({ ...hit, text: '' })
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
  const standing = review === undefined || working
    ? undefined
    : !linked
      ? { tone: 'off', text: t('model.state.local') }
      : status.version !== undefined && status.version !== review.version && held
        ? { tone: 'wait', text: t('model.state.waiting') }
        : inBlender ? { tone: 'wait', text: t('model.state.open') } : { tone: 'on', text: t('model.state.matches') }
  const choose = (why: 'open' | 'add'): void => {
    picking.current = why
    picker.current?.click()
  }
  const backToScene = (): void => {
    reviews.delete(chatId)
    setReview(undefined)
    setReady(false)
    stage.current?.dispose()
    stage.current = undefined
  }
  const idle = !busy && !working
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
      data-conversation-composer-overlay="" data-model-narrow={narrow ? '' : undefined}
    >
      <GalleryBackdrop model />
      <div ref={host} className={css.stage} data-model-stage="" data-working={working ? '' : undefined} />
      <div className={css.over}>
        {review === undefined && (
          <div className={css.start}>
            <h2>{t('model.start')}</h2>
            <p>{t(status.installed === false ? 'model.start.blender' : 'model.start.how')}</p>
            {status.installed === false
              ? <a className={css.capsule} href="https://www.blender.org/download/" target="_blank" rel="noreferrer">{t('model.action.getBlender')}</a>
              : <button type="button" className={css.capsule} disabled={!idle} onClick={() => { choose('open') }}>{t('model.action.openFile')}</button>}
          </div>
        )}
        {review !== undefined && !ready && <p className={css.loading} role="status">{t(invalid ? 'model.invalid' : 'model.loading')}</p>}
        <div ref={overlay} className={css.pins}>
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
                  draft={draft} t={t}
                  onText={(text) => { setDraft({ ...draft, text }) }}
                  onSave={putAway}
                  onDelete={() => { if (draft.id !== undefined) remove(draft.id) }}
                  onCancel={() => { setDraft(null); stage.current?.choose('') }}
                />
              </div>
            </div>
          )}
        </div>
        <div className={css.top}>
          {standing !== undefined && <span className={css.standing} data-model-state={standing.tone}><i />{standing.text}</span>}
          {working && (
            <span className={css.working} role="status">
              <i />{t('model.working')}
              {pending && <button type="button" onClick={stop}>{t('model.stop')}</button>}
            </span>
          )}
          <span className={css.gap} />
          {review !== undefined && !linked && (
            <>
              {status.version !== undefined && <button type="button" className={css.capsule} disabled={!idle} onClick={backToScene}>{t('model.action.back')}</button>}
              <button type="button" className={`${css.capsule ?? ''} ${css.strong ?? ''}`} disabled={!idle || held} onClick={() => { void perform('import', { file: review.file }) }}>
                {t('model.action.import')}
              </button>
            </>
          )}
          {linked && (
            <>
              <button type="button" className={css.capsule} disabled={!idle} onClick={() => { void perform('open') }}>{t('model.action.open')}</button>
              <Menu
                label={t('model.render')} name="render" disabled={!idle}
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
              : <span className={css.hint}>{draft === null ? t('model.hint') : t('model.hint.chosen', { part: partLabel(draft.part) })}</span>}
            <button type="button" className={css.capsule} onClick={() => { stage.current?.reset() }}>{t('model.reset')}</button>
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
        <Messages turns={turns} updated={updates.get(chatId)} t={t} />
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
