/**
 * The Director in the Studio pane: the Send it / Change it / Skip card on a
 * proposal row, and the settings sheet the header's Director button opens.
 * Both read one shared copy of `GET /idealize/director`, refreshed with the
 * Studio's own poll.
 */

import { useState, useSyncExternalStore } from 'react'
import css from './StudioView.module.css'
import type { StudioKey } from './locales.ts'
import type { StudioTranslate } from './studio-model.ts'

interface Proposal {
  id: string
  chat: string
  name: string
  project: string
  message: string
  kind: string
  rule?: string
  status: 'open' | 'sent' | 'changed' | 'skipped' | 'stale'
  eventId?: string
}

interface KindRow { kind: string; label: string; on: boolean; run: number; reviewed: number }
interface LessonRow { id: string; scope: 'chat' | 'project' | 'everywhere'; words: string; meaning: string; paused?: boolean }

/** `GET /idealize/director`. */
export interface DirectorView {
  settings: { mode: 'off' | 'learning'; quietMinutes: number; dailyLimit: number; model: string; kinds: Record<string, boolean> }
  proposals: Proposal[]
  /** Studio row id to what became of its proposal. */
  settled?: Record<string, Exclude<Proposal['status'], 'open'>>
  kinds: KindRow[]
  lessons: LessonRow[]
  alwaysYours: string[]
  sentToday: number
}

let current: DirectorView | null = null
/** Proposals this pane answered, so the row says what happened after it leaves the open list. */
const settled = new Map<string, Proposal['status']>()
const listeners = new Set<() => void>()
let inflight: Promise<void> | undefined
const publish = (next: DirectorView | null): void => {
  current = next
  for (const listener of listeners) listener()
}

/** Read the Director's state again; calls that overlap share one request. */
export function refreshDirector(): Promise<void> {
  inflight ??= (async () => {
    try {
      const response = await fetch('/idealize/director')
      // A composition without the Director answers 404: the card and button stay away.
      publish(response.ok ? await response.json() as DirectorView : null)
    } catch {
      // the host went away; the next poll reads again
    } finally {
      inflight = undefined
    }
  })()
  return inflight
}

const POST_HEADERS = { 'x-idealize-auth': '1', 'content-type': 'application/json' }

async function post(path: string, body: unknown): Promise<{ ok: boolean; error?: string }> {
  const response = await fetch(path, { method: 'POST', headers: POST_HEADERS, body: JSON.stringify(body) })
  const answer = await response.json() as Partial<DirectorView> & { ok?: boolean; error?: string }
  if (answer.settings !== undefined) publish(answer as DirectorView)
  return { ok: response.ok && answer.ok !== false, ...answer.error === undefined ? {} : { error: answer.error } }
}

function useDirector(): DirectorView | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => current,
  )
}

/**
 * The buttons under a proposal row while it is open, or what became of it.
 * @param props.eventId - the Studio event the proposal was posted as.
 */
export function DirectorCard({ eventId, t }: { eventId: string; t: StudioTranslate }) {
  const view = useDirector()
  const [changing, setChanging] = useState(false)
  const [text, setText] = useState('')
  const [scope, setScope] = useState<LessonRow['scope']>('chat')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const proposal = view?.proposals.find(p => p.eventId === eventId)
  const done = view?.settled?.[eventId] ?? settled.get(eventId)
  if (proposal === undefined) {
    if (done === undefined) return null
    return <span className={css.directorSettled} data-director-settled={done}>{t(`studio.director.settled.${done}` as StudioKey)}</span>
  }
  const act = async (body: Record<string, unknown>, outcome: Proposal['status']): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const result = await post('/idealize/director/action', { id: proposal.id, ...body })
      if (result.ok) settled.set(eventId, outcome)
      else {
        if (result.error?.includes('moved on') === true) settled.set(eventId, 'stale')
        setError(result.error ?? 'refused')
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
      void refreshDirector()
    }
  }
  return (
    <div className={css.directorCard} data-director-proposal={proposal.id}>
      <span className={css.directorLabel}>{t('studio.director.wouldSend')}</span>
      <span className={css.directorMessage}>{proposal.message}</span>
      <span className={css.directorMeta}>
        {t('studio.director.kind', { kind: view?.kinds.find(k => k.kind === proposal.kind)?.label ?? proposal.kind })}
        {proposal.rule !== undefined && ` · ${t('studio.director.rule', { rule: proposal.rule })}`}
      </span>
      {!changing && (
        <span className={css.directorActions}>
          <button type="button" className={css.directorPrimary} disabled={busy} onClick={() => { void act({ action: 'send' }, 'sent') }}>
            {t('studio.director.send')}
          </button>
          <button type="button" className={css.directorButton} disabled={busy} onClick={() => { setText(proposal.message); setChanging(true) }}>
            {t('studio.director.change')}
          </button>
          <button type="button" className={css.directorButton} disabled={busy} onClick={() => { void act({ action: 'skip' }, 'skipped') }}>
            {t('studio.director.skip')}
          </button>
        </span>
      )}
      {changing && (
        <span className={css.directorChange}>
          <textarea
            className={css.directorField}
            value={text}
            rows={3}
            autoFocus
            onChange={(event) => { setText(event.target.value) }}
          />
          <span className={css.directorScope}>
            <span className={css.directorMeta}>{t('studio.director.remember')}</span>
            {(['chat', 'project', 'everywhere'] as const).map(option => (
              <button
                key={option}
                type="button"
                className={css.directorChip}
                aria-pressed={scope === option}
                onClick={() => { setScope(option) }}
              >
                {t(`studio.director.scope.${option}`, { name: proposal.name })}
              </button>
            ))}
          </span>
          <span className={css.directorActions}>
            <button
              type="button"
              className={css.directorPrimary}
              disabled={busy || text.trim() === ''}
              onClick={() => { void act({ action: 'change', text, scope }, 'changed') }}
            >
              {t('studio.director.sendRemember')}
            </button>
            <button type="button" className={css.directorButton} disabled={busy} onClick={() => { setChanging(false) }}>
              {t('studio.director.close')}
            </button>
          </span>
        </span>
      )}
      {error !== null && <span className={css.error}>{t('studio.director.error', { cause: error })}</span>}
    </div>
  )
}

/** The header's Director button, shown while the host runs a Director. */
export function DirectorButton({ open, t }: { open: () => void; t: StudioTranslate }) {
  const view = useDirector()
  if (view === null) return null
  return (
    <button type="button" className={css.directorOpen} data-director-open="" onClick={open}>
      {t('studio.director.open')}
      <span className={css.directorMode} data-director-mode={view.settings.mode}>
        {t(`studio.director.mode.${view.settings.mode}`)}
      </span>
    </button>
  )
}

/** The Director's settings sheet. */
export function DirectorSettings({ close, t }: { close: () => void; t: StudioTranslate }) {
  const view = useDirector()
  const [error, setError] = useState<string | null>(null)
  if (view === null) return null
  const save = async (patch: Record<string, unknown>): Promise<void> => {
    setError(null)
    try {
      const result = await post('/idealize/director', patch)
      if (!result.ok) setError(result.error ?? 'refused')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }
  const forget = async (id: string): Promise<void> => {
    const result = await post('/idealize/director/action', { action: 'forget', id })
    if (!result.ok) setError(result.error ?? 'refused')
  }
  const number = (value: string, fallback: number): number => {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return (
    <section className={css.directorSheet} data-director-settings="" aria-label={t('studio.director.title')}>
      <header className={css.directorSheetHead}>
        <h3 className={css.directorSheetTitle}>{t('studio.director.title')}</h3>
        <button type="button" className={css.directorButton} onClick={close}>{t('studio.director.close')}</button>
      </header>

      <h4 className={css.directorHeading}>{t('studio.director.mode')}</h4>
      <span className={css.directorScope} role="radiogroup">
        {(['off', 'learning'] as const).map(mode => (
          <button
            key={mode}
            type="button"
            role="radio"
            className={css.directorChip}
            aria-checked={view.settings.mode === mode}
            onClick={() => { void save({ mode }) }}
          >
            {t(`studio.director.mode.${mode}`)}
          </button>
        ))}
        <button type="button" role="radio" className={css.directorChip} aria-checked={false} disabled>
          {t('studio.director.mode.auto')}
        </button>
      </span>
      <p className={css.directorMeta}>{t('studio.director.mode.autoNote')}</p>

      <h4 className={css.directorHeading}>{t('studio.director.kinds')}</h4>
      <ul className={css.directorList}>
        {view.kinds.map(kind => (
          <li key={kind.kind} className={css.directorKind} data-director-kind={kind.kind}>
            <label className={css.directorSwitch}>
              <input
                type="checkbox"
                checked={kind.on}
                onChange={(event) => { void save({ kinds: { [kind.kind]: event.target.checked } }) }}
              />
              {kind.label}
            </label>
            <span className={css.directorDots} aria-label={t('studio.director.run', { run: String(kind.run) })}>
              {[0, 1, 2, 3, 4].map(dot => <span key={dot} data-filled={dot < kind.run ? '' : undefined} />)}
            </span>
            <span className={css.directorMeta}>{t('studio.director.run', { run: String(kind.run) })}</span>
          </li>
        ))}
      </ul>

      <h4 className={css.directorHeading}>{t('studio.director.yours')}</h4>
      <ul className={css.directorLocked}>
        {view.alwaysYours.map(line => <li key={line}>{line}</li>)}
      </ul>

      <h4 className={css.directorHeading}>{t('studio.director.how')}</h4>
      <ul className={css.directorList}>
        <li className={css.directorRow}>{t('studio.director.watches')}</li>
        <li className={css.directorRow}>
          <label htmlFor="director-quiet">{t('studio.director.quiet')}</label>
          <input
            id="director-quiet"
            className={css.directorNumber}
            type="number"
            min={1}
            max={60}
            defaultValue={view.settings.quietMinutes}
            onBlur={(event) => { void save({ quietMinutes: number(event.target.value, view.settings.quietMinutes) }) }}
          />
        </li>
        <li className={css.directorRow}>
          <label htmlFor="director-limit">{t('studio.director.limit')}</label>
          <input
            id="director-limit"
            className={css.directorNumber}
            type="number"
            min={0}
            max={200}
            defaultValue={view.settings.dailyLimit}
            onBlur={(event) => { void save({ dailyLimit: number(event.target.value, view.settings.dailyLimit) }) }}
          />
          <span className={css.directorMeta}>{t('studio.director.today', { count: String(view.sentToday) })}</span>
        </li>
        <li className={css.directorRow}>
          <label htmlFor="director-model">{t('studio.director.model')}</label>
          <input
            id="director-model"
            className={css.directorText}
            defaultValue={view.settings.model}
            onBlur={(event) => { void save({ model: event.target.value.trim() }) }}
          />
        </li>
      </ul>

      <h4 className={css.directorHeading}>{t('studio.director.rules')}</h4>
      {view.lessons.length === 0
        ? <p className={css.directorMeta}>{t('studio.director.noRules')}</p>
        : (
          <ul className={css.directorList}>
            {view.lessons.map(lesson => (
              <li key={lesson.id} className={css.directorRow} data-director-rule={lesson.id}>
                <span>
                  {lesson.words}
                  {lesson.meaning !== '' && <span className={css.directorMeta}>{` · ${lesson.meaning}`}</span>}
                </span>
                <span className={css.directorMeta}>{lesson.scope}</span>
                <button type="button" className={css.directorButton} onClick={() => { void forget(lesson.id) }}>
                  {t('studio.director.forget')}
                </button>
              </li>
            ))}
          </ul>
        )}
      {error !== null && <p className={css.error}>{t('studio.director.error', { cause: error })}</p>}
    </section>
  )
}
