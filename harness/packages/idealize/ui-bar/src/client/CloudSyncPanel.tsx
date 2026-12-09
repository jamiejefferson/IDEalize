/**
 * The Files pane's Cloud Sync view: files pulled from a cloud source wait
 * here, and each can be added to a project (JJ, 9 Dec 2026). Google Drive is
 * the first source; the host pulls through the Drive connector on the
 * person's Claude account. The files are temporary: the next pull replaces
 * them, so a file worth keeping is added to a project.
 */
import { useCallback, useEffect, useState } from 'react'
import type { BarKey } from './locales.ts'
import css from './CloudSyncPanel.module.css'

/** One pulled file as `GET /idealize/bar/cloudsync` reports it. */
export interface CloudFileRow {
  name: string
  path: string
  title: string
  size: number
  modified?: string
  added: { project: string; path: string }[]
}

/** One cloud source as the host reports it. */
export interface CloudSource {
  id: string
  folder: string
  running: boolean
  pulledAt?: string
  error?: string
  files: CloudFileRow[]
}

/** How often the pane reads the host while a pull runs. */
export const CLOUD_POLL_MS = 2000

const AUTH = { 'x-idealize-auth': '1', 'content-type': 'application/json' }

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Render the view.
 * @param props - the projects, the viewer and the locale seat.
 * @param props.projects - the projects a file can be added to.
 * @param props.onOpenFile - open a pulled file in the viewer.
 * @param props.onAdded - a file landed in a project folder: lists there need reading again.
 * @param props.fetchImpl - the fetch to call the host with; tests replace it.
 * @param props.t - the bar's translator.
 * @returns the Google Drive section with its pulled files.
 */
export function CloudSyncPanel({ projects, onOpenFile, onAdded, fetchImpl = fetch, t }: {
  projects: readonly { name: string; path: string }[]
  onOpenFile: (path: string) => void
  onAdded?: () => void
  fetchImpl?: typeof fetch
  t: (key: BarKey, vars?: Record<string, string | number>) => string
}) {
  const [source, setSource] = useState<CloudSource | undefined>(undefined)
  const [folder, setFolder] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const take = useCallback((body: { sources?: CloudSource[] } | null): void => {
    const next = body?.sources?.[0]
    if (next === undefined) return
    setSource(next)
    setFolder(current => current ?? next.folder)
  }, [])

  const load = useCallback(async (): Promise<void> => {
    const response = await fetchImpl('/idealize/bar/cloudsync')
    if (response.ok) take(await response.json().catch(() => null) as { sources?: CloudSource[] } | null)
  }, [fetchImpl, take])

  useEffect(() => { void load().catch(() => undefined) }, [load])

  // A pull runs on the host for up to a few minutes: read its state until it clears.
  const running = source?.running === true
  useEffect(() => {
    if (!running) return undefined
    const timer = setInterval(() => { void load().catch(() => undefined) }, CLOUD_POLL_MS)
    return () => { clearInterval(timer) }
  }, [running, load])

  const post = async (path: string, body: unknown, key: string): Promise<boolean> => {
    setBusy(key)
    setError(null)
    try {
      const response = await fetchImpl(path, { method: 'POST', headers: AUTH, body: JSON.stringify(body) })
      const parsed = await response.json().catch(() => null) as { sources?: CloudSource[]; error?: string } | null
      if (!response.ok) {
        setError(parsed?.error ?? t('cloud.failed'))
        return false
      }
      take(parsed)
      return true
    } catch {
      setError(t('cloud.failed'))
      return false
    } finally {
      setBusy(null)
    }
  }

  if (source === undefined) return <div className={css.panel} data-cloud-sync="" />
  const nameOf = (path: string): string => projects.find(project => project.path === path)?.name ?? path.split('/').pop() ?? path
  const typed = (folder ?? source.folder).trim()
  const shownError = error ?? (running ? null : source.error ?? null)

  return (
    <div className={css.panel} data-cloud-sync="">
      <div className={css.heading}>{t('cloud.drive.title')}</div>
      <div className={css.hint}>{t('cloud.drive.hint')}</div>
      <form
        className={css.form}
        onSubmit={(event) => {
          event.preventDefault()
          if (typed !== '' && !running) void post('/idealize/bar/cloudsync/pull', { folder: typed }, 'pull')
        }}
      >
        <input
          className={css.folder}
          aria-label={t('cloud.drive.folder')}
          value={folder ?? source.folder}
          disabled={running}
          onChange={(event) => { setFolder(event.target.value) }}
          data-cloud-folder=""
        />
        <button type="submit" className={css.pull} disabled={running || busy !== null || typed === ''} data-cloud-pull="">
          {t(running ? 'cloud.drive.pulling' : 'cloud.drive.pull')}
        </button>
      </form>
      {shownError !== null && <div className={css.error} role="alert" data-cloud-error="">{shownError}</div>}
      {source.pulledAt !== undefined && (
        <div className={css.pulled}>
          {t('cloud.drive.pulled', {
            when: new Date(source.pulledAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
          })}
        </div>
      )}
      {source.files.length === 0 && source.pulledAt === undefined && shownError === null && !running && (
        <div className={css.empty} data-cloud-empty="">{t('cloud.empty')}</div>
      )}
      {source.files.map(file => (
        <div className={css.row} key={file.name} data-cloud-file={file.name}>
          <button type="button" className={css.text} title={file.name} onClick={() => { onOpenFile(file.path) }}>
            <span className={css.title}>{file.name}</span>
            <span className={css.meta}>
              {sizeLabel(file.size)}
              {file.added.length > 0 && ` · ${t('cloud.added', { project: [...new Set(file.added.map(entry => nameOf(entry.project)))].join(', ') })}`}
            </span>
          </button>
          <select
            className={css.project}
            aria-label={t('cloud.add')}
            value=""
            disabled={busy !== null || projects.length === 0}
            onChange={(event) => {
              const project = event.target.value
              if (project === '') return
              void post('/idealize/bar/cloudsync/add', { name: file.name, project }, file.name).then((ok) => { if (ok) onAdded?.() })
            }}
            data-cloud-add=""
          >
            <option value="">{t(projects.length === 0 ? 'cloud.noProjects' : 'cloud.add')}</option>
            {projects.map(project => <option key={project.path} value={project.path}>{project.name}</option>)}
          </select>
          <button
            type="button"
            className={css.action}
            disabled={busy !== null}
            onClick={() => { void post('/idealize/bar/cloudsync/remove', { name: file.name }, file.name) }}
            data-cloud-remove=""
          >
            {t('cloud.remove')}
          </button>
        </div>
      ))}
    </div>
  )
}
