/**
 * The Files pane's Cloud Sync view: "Get the last 10 files from Google Docs",
 * with the number and the place to choose, and the files that brings. Each
 * opens in the viewer or can be added to a project (JJ, 9 and 14 Dec 2026). The host lists and downloads through the Drive
 * connector on the person's Claude account. A file comes down when it is
 * opened or added; the copy is temporary, so a file worth keeping is added to
 * a project.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { BarKey } from './locales.ts'
import css from './CloudSyncPanel.module.css'

/** One listed Drive file as `GET /idealize/bar/cloudsync` reports it. */
export interface CloudFileRow {
  id: string
  title: string
  size?: number
  modified?: string
  /** The fetched copy, once the file has come down. */
  name?: string
  path?: string
  added: { project: string; path: string }[]
}

/** How many files the sentence offers. The host accepts these and no others. */
const COUNTS = [5, 10, 25, 50]
/** The places the sentence offers, by the names the host knows. */
const PLACES = ['drive', 'docs', 'sheets', 'slides'] as const
/** What a pull asks for. */
export interface CloudAsk { count: number; from: typeof PLACES[number] }

/** One cloud source as the host reports it. */
export interface CloudSource {
  id: string
  running: boolean
  /** The Drive id of the file coming down, while one is. */
  fetching?: string
  /** What the last pull asked for, or what the first one will. */
  ask: CloudAsk
  pulledAt?: string
  error?: string
  files: CloudFileRow[]
}

/** How often the pane reads the host while a list or a download runs. */
export const CLOUD_POLL_MS = 2000

const AUTH = { 'x-idealize-auth': '1', 'content-type': 'application/json' }

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function dateLabel(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
}

type Reply = { sources?: CloudSource[]; error?: string; path?: string }

/**
 * Render the view.
 * @param props - the projects, the viewer and the locale seat.
 * @param props.projects - the projects a file can be added to.
 * @param props.onOpenFile - open a fetched file in the viewer.
 * @param props.onAdded - a file landed in a project folder: lists there need reading again.
 * @param props.fetchImpl - the fetch to call the host with; tests replace it.
 * @param props.t - the bar's translator.
 * @returns the Google Drive section with the files the last pull brought.
 */
export function CloudSyncPanel({ projects, onOpenFile, onAdded, fetchImpl = fetch, t }: {
  projects: readonly { name: string; path: string }[]
  onOpenFile: (path: string) => void
  onAdded?: () => void
  fetchImpl?: typeof fetch
  t: (key: BarKey, vars?: Record<string, string | number>) => string
}) {
  const [source, setSource] = useState<CloudSource | undefined>(undefined)
  /** The sentence's choices, once the person has changed one. */
  const [chosen, setChosen] = useState<CloudAsk | undefined>(undefined)
  /** The file this pane is waiting on, or 'pull'. */
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const take = useCallback((body: Reply | null): void => {
    const next = body?.sources?.[0]
    if (next !== undefined) setSource(next)
  }, [])

  const load = useCallback(async (): Promise<void> => {
    const response = await fetchImpl('/idealize/bar/cloudsync')
    if (response.ok) take(await response.json().catch(() => null) as Reply | null)
  }, [fetchImpl, take])

  useEffect(() => { void load().catch(() => undefined) }, [load])

  // A list runs on the host for a few seconds: read its state until it clears.
  const running = source?.running === true
  useEffect(() => {
    if (!running) return undefined
    const timer = setInterval(() => { void load().catch(() => undefined) }, CLOUD_POLL_MS)
    return () => { clearInterval(timer) }
  }, [running, load])

  const post = async (path: string, body: unknown, key: string): Promise<Reply | null> => {
    setBusy(key)
    setError(null)
    try {
      const response = await fetchImpl(path, { method: 'POST', headers: AUTH, body: JSON.stringify(body) })
      const parsed = await response.json().catch(() => null) as Reply | null
      take(parsed)
      if (!response.ok) {
        setError(parsed?.error ?? t('cloud.failed'))
        return null
      }
      return parsed ?? {}
    } catch {
      setError(t('cloud.failed'))
      return null
    } finally {
      setBusy(null)
    }
  }

  if (source === undefined) return <div className={css.panel} data-cloud-sync="" />
  const nameOf = (path: string): string => projects.find(project => project.path === path)?.name ?? path.split('/').pop() ?? path
  const shownError = error ?? (running ? null : source.error ?? null)
  const listing = running && source.fetching === undefined
  const ask = chosen ?? source.ask
  const held = running || busy !== null

  const choices: Record<string, ReactNode> = {
    count: (
      <select
        key="count"
        className={css.choice}
        aria-label={t('cloud.ask.count')}
        value={ask.count}
        disabled={held}
        onChange={(event) => { setChosen({ ...ask, count: Number(event.target.value) }) }}
        data-cloud-count=""
      >
        {COUNTS.map(count => <option key={count} value={count}>{count}</option>)}
      </select>
    ),
    from: (
      <select
        key="from"
        className={css.choice}
        aria-label={t('cloud.ask.from')}
        value={ask.from}
        disabled={held}
        onChange={(event) => { setChosen({ ...ask, from: event.target.value as CloudAsk['from'] }) }}
        data-cloud-from=""
      >
        {PLACES.map(place => <option key={place} value={place}>{t(`cloud.from.${place}`)}</option>)}
      </select>
    ),
  }

  const open = async (file: CloudFileRow): Promise<void> => {
    if (file.path !== undefined) {
      onOpenFile(file.path)
      return
    }
    const reply = await post('/idealize/bar/cloudsync/fetch', { id: file.id }, file.id)
    if (reply?.path !== undefined) onOpenFile(reply.path)
  }

  return (
    <div className={css.panel} data-cloud-sync="">
      <div className={css.heading}>{t('cloud.drive.title')}</div>
      <div className={css.hint}>{t('cloud.drive.hint')}</div>
      {/* The translation places the two menus, so each language keeps its own word order. */}
      <div className={css.ask} data-cloud-ask="">
        {t('cloud.ask', { count: '|count|', from: '|from|' }).split('|').map(part => choices[part] ?? (part.trim() === '' ? null : <span key={part}>{part.trim()}</span>))}
      </div>
      <div className={css.form}>
        <button
          type="button"
          className={css.pull}
          disabled={held}
          onClick={() => { void post('/idealize/bar/cloudsync/pull', ask, 'pull') }}
          data-cloud-pull=""
        >
          {t(listing ? 'cloud.drive.pulling' : 'cloud.drive.pull')}
        </button>
        {source.pulledAt !== undefined && (
          <span className={css.pulled}>
            {t('cloud.drive.pulled', {
              when: new Date(source.pulledAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
            })}
          </span>
        )}
      </div>
      {shownError !== null && <div className={css.error} role="alert" data-cloud-error="">{shownError}</div>}
      {source.files.length === 0 && source.pulledAt === undefined && shownError === null && !running && (
        <div className={css.empty} data-cloud-empty="">{t('cloud.empty')}</div>
      )}
      {source.files.map((file) => {
        const waiting = busy === file.id || source.fetching === file.id
        const meta = waiting
          ? t('cloud.fetching')
          : [
            file.modified === undefined ? '' : dateLabel(file.modified),
            file.size === undefined ? '' : sizeLabel(file.size),
            file.added.length === 0 ? '' : t('cloud.added', { project: [...new Set(file.added.map(entry => nameOf(entry.project)))].join(', ') }),
          ].filter(part => part !== '').join(' · ')
        return (
          <div className={css.row} key={file.id} data-cloud-file={file.title} data-cloud-fetched={file.path === undefined ? undefined : ''}>
            <button type="button" className={css.text} title={file.title} disabled={busy !== null && !waiting} onClick={() => { void open(file) }}>
              <span className={css.title}>{file.title}</span>
              {meta !== '' && <span className={css.meta}>{meta}</span>}
            </button>
            <select
              className={css.project}
              aria-label={t('cloud.add')}
              value=""
              disabled={busy !== null || running || projects.length === 0}
              onChange={(event) => {
                const project = event.target.value
                if (project === '') return
                void post('/idealize/bar/cloudsync/add', { id: file.id, project }, file.id).then((reply) => { if (reply !== null) onAdded?.() })
              }}
              data-cloud-add=""
            >
              <option value="">{t(projects.length === 0 ? 'cloud.noProjects' : 'cloud.add')}</option>
              {projects.map(project => <option key={project.path} value={project.path}>{project.name}</option>)}
            </select>
            <button
              type="button"
              className={css.action}
              disabled={busy !== null || waiting}
              onClick={() => { void post('/idealize/bar/cloudsync/remove', { id: file.id }, `remove:${file.id}`) }}
              data-cloud-remove=""
            >
              {t('cloud.remove')}
            </button>
          </div>
        )
      })}
    </div>
  )
}
