/**
 * The files panel: V0's two file windows in one drawer. Two rows of tabs ride
 * on top. The first picks whose files show — this project, all projects, or
 * the skills folder — and the second picks which of their two folders:
 * project files (the project's own folder, or the projects root) or
 * documentation (the project's documentation folder, or the documentation
 * vault plus any project's documentation folder chosen outside it). All five
 * views list through the same fenced route. A project's documentation folder
 * is the one the vault resolves for it until the user chooses another, which
 * `@idealize/setup` stores per project. Each view opens on
 * its folder's contents: the toolbar names the folder and the tree lists it
 * straight away, so a lone root renders no row of its own and several roots
 * keep their rows, open until folded. The subordinate browse pane
 * (home root, home-plus-roots fence) stacks beneath it, collapsed until
 * opened. Clicking a Markdown file or an image opens it in the deck's viewer
 * panel (a separate resizable column, per V0); any other file opens in its
 * default macOS application where the host can launch one, and in the viewer
 * where it cannot or the launch is refused. The toolbar creates files and folders in the
 * selected directory (V0's header-button + name-sheet pattern); every row
 * offers Reveal in Finder and files offer Add to chat on hover; the row menu
 * adds Open, Rename, Duplicate, New here and Move to Trash, and rows drag
 * between the two trees (a move) and into the composer (Add to chat). An alias
 * whose folder has gone keeps its tab and offers Reconnect, which picks a
 * replacement folder and writes it back through @idealize/setup's alias
 * route. A reveal request (`ctx.idealizeBar.revealFile`, raised by a
 * gallery's Reveal) opens the view whose root holds the file, expands the way
 * down to it, selects its folder and lights its row until the next click. The
 * agent still does the editing — this panel keeps the project's shape
 * visible.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type React from 'react'
import {
  IconChevronDownOutline14, IconChevronRightOutline14, IconFolderClose16, IconFolderOpen16,
  IconPlusOutline16, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { BarKey } from './locales.ts'
import type { RevealRequest } from './bar-store.ts'
import { BarIconBrowse, BarIconFilePlus, BarIconFolderPlus, BarIconRefresh, BarIconReveal, BarIconSort } from './BarIcons.tsx'
import { SessionFilesToggle } from './SessionFilesToggle.tsx'
import { CloudSyncPanel } from './CloudSyncPanel.tsx'
import { fileManagerKey, isAtOrBeneath, isBeneath, joinHostPath } from './host-path.ts'
import css from './FilesPanel.module.css'

/** The bar namespace's bound translate seat, passed down as a plain prop. */
type BarTranslate = PropsLocale<'idealize-bar'>['t']

/**
 * The drag payload type a Files row sets: its absolute path. The trees accept
 * it as a move and the composer card as Add to chat; `text/plain` rides along
 * so a drop anywhere else pastes the path.
 */
export const FILE_DRAG_TYPE = 'application/x-idealize-path'

/** Whether a drag carries a Files row. */
function carriesEntry(transfer: DataTransfer): boolean {
  return Array.from(transfer.types).includes(FILE_DRAG_TYPE)
}

interface RootEntry {
  name: string
  path: string
}

interface ListEntry {
  name: string
  kind: 'dir' | 'file'
  /** Epoch milliseconds; absent from an older host, which sorts it as oldest. */
  mtime?: number
}

/** How the trees order a folder's contents; folders always come first. */
export interface FileSort {
  key: 'name' | 'modified'
  direction: 'asc' | 'desc'
}

/** Name, A to Z: the order the host lists in. */
export const DEFAULT_FILE_SORT: FileSort = { key: 'name', direction: 'asc' }

/** Per-viewer memory of the chosen order, shared by every view and both trees. */
const FILE_SORT_KEY = 'idealize.files.sort'

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * Order one folder's entries: folders first, then files, each group by the
 * chosen key. Ties on date fall back to name so the order is stable.
 * @param entries - one folder's listing.
 * @param sort - the key and direction.
 * @returns a new, sorted array.
 */
export function sortEntries(entries: readonly ListEntry[], sort: FileSort): ListEntry[] {
  const sign = sort.direction === 'asc' ? 1 : -1
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    if (sort.key === 'modified') {
      const byDate = (a.mtime ?? 0) - (b.mtime ?? 0)
      if (byDate !== 0) return sign * byDate
      return nameCollator.compare(a.name, b.name)
    }
    return sign * nameCollator.compare(a.name, b.name)
  })
}

/**
 * The remembered order, or the default when unset, unreadable or malformed.
 * @returns the sort to apply on mount.
 */
export function readFileSort(): FileSort {
  try {
    const parsed = JSON.parse(localStorage.getItem(FILE_SORT_KEY) ?? 'null') as Partial<FileSort> | null
    if ((parsed?.key === 'name' || parsed?.key === 'modified') && (parsed.direction === 'asc' || parsed.direction === 'desc')) {
      return { key: parsed.key, direction: parsed.direction }
    }
  } catch {
    // Storage access denied (private mode) or a corrupt value: the default.
  }
  return DEFAULT_FILE_SORT
}

/**
 * Remember the order the viewer chose.
 * @param sort - the order to keep.
 */
function writeFileSort(sort: FileSort): void {
  try {
    localStorage.setItem(FILE_SORT_KEY, JSON.stringify(sort))
  } catch {
    // Storage access denied (private mode): the order still applies to this mount.
  }
}

/** The locale key naming one key-and-direction pair, e.g. "Newest first". */
function sortOrderKey(sort: FileSort): 'files.sort.nameAsc' | 'files.sort.nameDesc' | 'files.sort.modifiedAsc' | 'files.sort.modifiedDesc' {
  if (sort.key === 'name') return sort.direction === 'asc' ? 'files.sort.nameAsc' : 'files.sort.nameDesc'
  return sort.direction === 'asc' ? 'files.sort.modifiedAsc' : 'files.sort.modifiedDesc'
}

/** One folder set the host reports under `tabs`. */
type TabId = 'project' | 'projectsRoot' | 'documentation' | 'skills'

/** One view of the pane: a host tab, or the current project's documentation folder. */
type ViewId = TabId | 'projectDocs'

/** Whose files show: the first row of tabs. */
type Scope = 'project' | 'all' | 'skills'

/** Which of a scope's two folders shows: the second row of tabs. */
type Kind = 'files' | 'docs'

/** The scopes in header order, each with the `data-tab` it has always carried and its label. */
const SCOPES: readonly { scope: Scope; tab: TabId; label: 'files.tab.project' | 'files.tab.projects' | 'files.tab.skills' }[] = [
  { scope: 'project', tab: 'project', label: 'files.tab.project' },
  { scope: 'all', tab: 'projectsRoot', label: 'files.tab.projects' },
  { scope: 'skills', tab: 'skills', label: 'files.tab.skills' },
]

/** The second row's labels per scope; the skills folder has one view and no second row. */
const KIND_LABELS = {
  project: { files: 'files.kind.projectFiles', docs: 'files.kind.documentation' },
  all: { files: 'files.kind.allProjectFiles', docs: 'files.kind.allDocumentation' },
} as const

/**
 * The view a scope and kind select.
 * @param scope - whose files show.
 * @param kind - which of the scope's two folders shows.
 * @returns the view's id.
 */
export function viewOf(scope: Scope, kind: Kind): ViewId {
  if (scope === 'skills') return 'skills'
  if (scope === 'project') return kind === 'files' ? 'project' : 'projectDocs'
  return kind === 'files' ? 'projectsRoot' : 'documentation'
}

/** The views a reveal searches, narrowest first: the projects root holds every project, the vault most documentation folders. */
const REVEAL_ORDER: readonly { view: ViewId; scope: Scope; kind: Kind }[] = [
  { view: 'project', scope: 'project', kind: 'files' },
  { view: 'projectDocs', scope: 'project', kind: 'docs' },
  { view: 'projectsRoot', scope: 'all', kind: 'files' },
  { view: 'documentation', scope: 'all', kind: 'docs' },
  { view: 'skills', scope: 'skills', kind: 'files' },
]

/**
 * File extensions the deck's viewer renders: Markdown, the images, video,
 * sound, PDFs and HTML pages the raw route serves, and CSV tables.
 */
const OPENS_IN_APP = new Set([
  'md', 'markdown', 'mdown', 'mkd', 'mdx', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'ico',
  'mp4', 'mov', 'webm', 'm4v', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'pdf', 'html', 'htm', 'csv',
])

/**
 * Whether a clicked file opens in IDEalize's own viewer. Markdown, images,
 * video, sound, PDFs, HTML pages and CSV tables do; every other type belongs
 * to its default application (JJ, 18 Sep 2026; widened for 1.1, 8 Dec 2026).
 * @param path - the file's path or name.
 * @returns true for an extension the viewer renders, compared without case.
 */
export function opensInApp(path: string): boolean {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 && OPENS_IN_APP.has(name.slice(dot + 1).toLowerCase())
}

/**
 * One tab as `GET /idealize/bar/aliases` reports it: its tree roots plus the
 * live access verdict of the alias behind it. `roots` is empty exactly when
 * there is nothing to browse — an uncaptured alias (`state: 'unset'`) or one
 * whose folder failed its probe, both of which render Reconnect instead.
 */
interface AliasTab {
  id: TabId
  /** The alias to rewrite on Reconnect; absent on the project tab. */
  alias?: 'projectsRoot' | 'documentation' | 'skills'
  roots: RootEntry[]
  state: 'ok' | 'unset' | 'missing' | 'not-a-directory' | 'unreadable' | 'unwritable'
  /** The host's plain-language failure sentence, shown verbatim. */
  reason?: string
}

/** One project's documentation folder as `GET /idealize/bar/aliases` reports it under `projectDocs`. */
interface ProjectDocsEntry {
  project: RootEntry
  /** Absent while `state` is `'unset'`. */
  folder?: string
  /** `chosen` by the user, or found in the vault by its `note` or its `name`. */
  source?: 'chosen' | 'note' | 'name'
  state: AliasTab['state']
  /** The host's plain-language failure sentence, shown verbatim. */
  reason?: string
}

/**
 * Narrow the documentation folders to the current project's, as the project
 * files view narrows the workspace roots.
 * @param entries - every project's documentation folder.
 * @param projects - the roots the project files view shows.
 * @returns the entries whose project is one of `projects`.
 */
export function currentProjectDocs(entries: ProjectDocsEntry[], projects: RootEntry[]): ProjectDocsEntry[] {
  return entries.filter(entry => projects.some(project => project.path === entry.project.path))
}

/**
 * The tree roots of the documentation view: one project's folder under its
 * own name, several under their projects' names so the rows tell them apart.
 * @param entries - the current project's documentation folders.
 * @returns a root per folder that answers.
 */
export function projectDocsRoots(entries: ProjectDocsEntry[]): RootEntry[] {
  const reachable = entries.flatMap(entry =>
    entry.folder !== undefined && entry.state === 'ok' ? [{ ...entry, folder: entry.folder }] : [])
  return reachable.map(entry => ({
    name: reachable.length === 1 ? baseName(entry.folder) : entry.project.name,
    path: entry.folder,
  }))
}

/**
 * One re-list request; a bumped nonce re-fetches every folder in `paths`. A
 * move names both folders in one signal: two signals set in the same tick
 * render once, and the first folder would never be re-listed (JJ, 9 Nov 2026:
 * a moved file seemed not to exist until the whole pane was refreshed).
 */
interface RefreshSignal {
  paths: readonly string[]
  nonce: number
}

/**
 * How often an open tree re-lists the folders it has loaded, so a file a chat
 * or Finder moved, made or deleted shows without a press of Refresh.
 */
export const FILES_POLL_MS = 3000

/** Whether two listings name the same entries in the same order with the same details. */
function sameListing(a: ListEntry[] | 'error' | undefined, b: ListEntry[]): boolean {
  return Array.isArray(a) && a.length === b.length && JSON.stringify(a) === JSON.stringify(b)
}

/** How long a revealed row stays lit when nothing is clicked. */
const REVEAL_HIGHLIGHT_MS = 4000

/** Index of a path's last separator. The host names its paths, and a Windows host uses backslashes. */
function lastSeparator(path: string): number {
  return Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
}

/** A path's last segment. */
function baseName(path: string): string {
  return path.slice(lastSeparator(path) + 1)
}

/** A path without its last segment. */
function dirName(path: string): string {
  return path.slice(0, lastSeparator(path))
}

/**
 * The folders a reveal has to open between a tree root and a file: every
 * directory strictly below the root on the way to the file's own folder,
 * outermost first. A file directly under the root needs none.
 * @param root - the tree root holding the file.
 * @param path - the file's absolute path, under `root`.
 * @returns the ancestor directories, outermost first.
 */
export function revealAncestors(root: string, path: string): string[] {
  const segments = path.slice(root.length).split(/[\\/]/).filter(segment => segment !== '')
  segments.pop()
  const ancestors: string[] = []
  let current = root
  for (const segment of segments) {
    current = joinHostPath(current, segment)
    ancestors.push(current)
  }
  return ancestors
}

/**
 * Client half of the host route's single-component name rule: creation
 * refuses empty names and anything that could climb out of the parent.
 * @param raw - candidate name as typed.
 * @returns whether the trimmed name is a safe single path component.
 */
export function isValidEntryName(raw: string): boolean {
  const name = raw.trim()
  return name !== '' && name !== '.' && name !== '..'
    && !name.includes('/') && !name.includes('\\')
}

/**
 * One lazy tree over a listing endpoint. Roots list themselves and render
 * open — explicit user folds are the recorded state, per the sidebar's
 * collapsedGroups precedent — and a lone root renders its contents directly,
 * since the pane's header already names it. Deeper expansion and every
 * listing are local state; both the project tree and the browse pane are
 * instances of this.
 */
function LazyTree({
  endpoint, roots, canReveal, selectedDir, refresh, reloadNonce, reveal, onRevealed,
  onOpenFile, onReveal, onAddToChat, onRowMenu, onDropEntry, onSelectDir, sort, t,
}: {
  endpoint: string
  /** The viewer's chosen order, applied to every listed folder. */
  sort: FileSort
  roots: RootEntry[]
  /** Show the reveal action on rows (macOS only). */
  canReveal: boolean
  /** Highlighted creation target (path). */
  selectedDir: string | undefined
  /** Re-list request from the panel (after a create). */
  refresh: RefreshSignal | undefined
  /** Toolbar Refresh: a bump re-lists every directory this tree has loaded. */
  reloadNonce: number
  /** A file to open the way down to and light; the panel hands it to the tab tree alone. */
  reveal: RevealRequest | null
  /** The revealed file's folder has been listed and its row marked. */
  onRevealed: () => void
  onOpenFile: (path: string) => void
  onReveal: (path: string) => void
  onAddToChat: (path: string) => void
  /** Right-click on a row: open the panel's context menu at the pointer. */
  onRowMenu: (path: string, kind: 'dir' | 'file', x: number, y: number) => void
  /** A row dropped on a folder: move the entry into it. */
  onDropEntry: (path: string, parent: string) => void
  onSelectDir: (dir: RootEntry) => void
  t: BarTranslate
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  /** Root folders a user explicitly folded; a root is open unless it is here. */
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  const [listings, setListings] = useState<Readonly<Record<string, ListEntry[] | 'error'>>>({})

  /** Fetch one directory's listing into state; settles once the listing (or its error) is recorded. */
  const list = useCallback((path: string): Promise<void> => fetch(`${endpoint}?path=${encodeURIComponent(path)}`)
    .then(response => response.ok
      ? response.json() as Promise<{ entries: ListEntry[] }>
      : Promise.reject(new Error('listing failed')))
    // An unchanged listing keeps its state, so the poll below re-renders nothing.
    .then((body) => { setListings(current => sameListing(current[path], body.entries) ? current : { ...current, [path]: body.entries }) })
    .catch(() => { setListings(current => ({ ...current, [path]: 'error' })) }), [endpoint])

  const toggleDir = useCallback((path: string) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) {
        next.delete(path)
        return next
      }
      next.add(path)
      return next
    })
    setListings((previous) => {
      if (previous[path] === undefined) void list(path)
      return previous
    })
  }, [list])

  const toggleRoot = useCallback((path: string) => {
    setFolded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  // Roots list themselves so their contents show without a click.
  useEffect(() => {
    setListings((previous) => {
      for (const root of roots) if (previous[root.path] === undefined) void list(root.path)
      return previous
    })
  }, [roots, list])

  // The toolbar's Refresh: re-list every directory this tree has loaded.
  useEffect(() => {
    if (reloadNonce === 0) return
    setListings((previous) => {
      for (const path of Object.keys(previous)) void list(path)
      return previous
    })
  }, [reloadNonce, list])

  // An operation landed in `refresh.paths`: re-list each folder that belongs
  // to this tree (both trees receive every signal) and keep it open.
  useEffect(() => {
    if (refresh === undefined) return
    const mine = refresh.paths.filter(path => roots.some(root => isAtOrBeneath(root.path, path)))
    if (mine.length === 0) return
    setExpanded(previous => mine.every(path => previous.has(path)) ? previous : new Set([...previous, ...mine]))
    for (const path of mine) void list(path)
  }, [refresh, roots, list])

  // Changes made outside the pane (a chat's shell, Finder) send no signal, so
  // the loaded folders are re-listed when the window comes back and on a
  // short poll while the page is visible. Unchanged listings render nothing.
  useEffect(() => {
    const relist = (): void => {
      if (document.visibilityState === 'hidden') return
      setListings((previous) => {
        for (const path of Object.keys(previous)) void list(path)
        return previous
      })
    }
    const timer = setInterval(relist, FILES_POLL_MS)
    window.addEventListener('focus', relist)
    document.addEventListener('visibilitychange', relist)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', relist)
      document.removeEventListener('visibilitychange', relist)
    }
  }, [list])

  // A reveal: unfold the root, open every folder down to the file, re-list
  // the file's folder (a fresh artefact postdates any earlier listing) and
  // light the row once that listing lands. One request is served once,
  // however often the panel re-renders around it.
  const [revealed, setRevealed] = useState<string | null>(null)
  const handledReveal = useRef(0)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (reveal === null || handledReveal.current === reveal.nonce) return
    const root = roots.find(candidate => isBeneath(candidate.path, reveal.path))
    if (root === undefined) return
    handledReveal.current = reveal.nonce
    const ancestors = revealAncestors(root.path, reveal.path)
    const parent = ancestors.at(-1) ?? root.path
    setFolded(previous => new Set([...previous].filter(path => path !== root.path)))
    setExpanded(previous => new Set([...previous, ...ancestors]))
    setListings((previous) => {
      for (const dir of ancestors) if (dir !== parent && previous[dir] === undefined) void list(dir)
      return previous
    })
    void list(parent).then(() => {
      if (!alive.current) return
      // The row key the tree built, which a Windows host may spell in another case.
      setRevealed(joinHostPath(parent, baseName(reveal.path)))
      onRevealed()
    })
  }, [reveal, roots, list, onRevealed])
  // The light goes out on the next click anywhere, or on its own.
  useEffect(() => {
    if (revealed === null) return
    const clear = (): void => { setRevealed(null) }
    const timer = setTimeout(clear, REVEAL_HIGHLIGHT_MS)
    document.addEventListener('pointerdown', clear)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('pointerdown', clear)
    }
  }, [revealed])
  /** Bring the lit row into view when it mounts or takes the light; React hands null as the light leaves it. */
  const scrollToRow = useCallback((element: HTMLDivElement | null) => {
    element?.scrollIntoView({ block: 'center' })
  }, [])

  const [dropTarget, setDropTarget] = useState<string | null>(null)
  /** Every row drags its path; folders (and roots) also take a dropped row as a move. */
  const dragSource = (path: string) => ({
    draggable: true,
    onDragStart: (event: React.DragEvent) => {
      event.dataTransfer.setData(FILE_DRAG_TYPE, path)
      event.dataTransfer.setData('text/plain', path)
      event.dataTransfer.effectAllowed = 'copyMove'
    },
  })
  const dropZone = (dir: string) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!carriesEntry(event.dataTransfer)) return
      event.preventDefault()
      // A lone root's zone wraps the row zones: the innermost claims the drag.
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'move'
      if (dropTarget !== dir) setDropTarget(dir)
    },
    onDragLeave: (event: React.DragEvent) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
      setDropTarget(current => (current === dir ? null : current))
    },
    onDrop: (event: React.DragEvent) => {
      if (!carriesEntry(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      setDropTarget(null)
      const source = event.dataTransfer.getData(FILE_DRAG_TYPE)
      // A row dropped on its own folder, or a folder on itself, moves nothing.
      if (source === '' || source === dir || dirName(source) === dir) return
      onDropEntry(source, dir)
    },
  })

  const rowActions = (path: string, kind: 'dir' | 'file') => (
    <span className={css.rowActions}>
      {kind === 'file' && (
        <Tooltip label={t('files.addToChat')} delayMs={400}>
          <button
            type="button"
            className={css.rowAction}
            aria-label={t('files.addToChat')}
            onClick={(event) => { event.stopPropagation(); onAddToChat(path) }}
          >
            <IconPlusOutline16 size={12} />
          </button>
        </Tooltip>
      )}
      {canReveal && (
        <Tooltip label={t(fileManagerKey('files.reveal'))} delayMs={400}>
          <button
            type="button"
            className={css.rowAction}
            aria-label={t(fileManagerKey('files.reveal'))}
            onClick={(event) => { event.stopPropagation(); onReveal(path) }}
          >
            <BarIconReveal size={12} />
          </button>
        </Tooltip>
      )}
    </span>
  )

  const renderDir = (path: string, depth: number): React.ReactNode => {
    const listing = listings[path]
    if (listing === undefined) return null
    if (listing === 'error') {
      return <div className={css.error} style={{ paddingLeft: `${12 + depth * 14}px` }}>{t('files.error')}</div>
    }
    return renderEntries(path, sortEntries(listing, sort), depth)
  }

  const renderEntries = (parent: string, entries: ListEntry[], depth: number) => (
    <div>
      {entries.map((entry) => {
        const path = joinHostPath(parent, entry.name)
        if (entry.kind === 'file') {
          return (
            <div
              key={path}
              ref={revealed === path ? scrollToRow : undefined}
              className={css.row}
              data-path={path}
              data-revealed={revealed === path ? '' : undefined}
              {...dragSource(path)}
              onContextMenu={(event) => { event.preventDefault(); onRowMenu(path, 'file', event.clientX, event.clientY) }}
            >
              <button
                type="button"
                className={css.file}
                style={{ paddingLeft: `${28 + depth * 14}px` }}
                onClick={() => { onOpenFile(path) }}
              >
                {entry.name}
              </button>
              {rowActions(path, 'file')}
            </div>
          )
        }
        const open = expanded.has(path)
        return (
          <div key={path}>
            <div
              className={css.row}
              data-path={path}
              data-drop-target={dropTarget === path ? '' : undefined}
              {...dragSource(path)}
              {...dropZone(path)}
              onContextMenu={(event) => { event.preventDefault(); onRowMenu(path, 'dir', event.clientX, event.clientY) }}
            >
              <button
                type="button"
                className={css.dir}
                style={{ paddingLeft: `${12 + depth * 14}px` }}
                aria-expanded={open}
                data-selected={selectedDir === path ? '' : undefined}
                onClick={() => { toggleDir(path); onSelectDir({ name: entry.name, path }) }}
              >
                {open ? <IconChevronDownOutline14 size={12} /> : <IconChevronRightOutline14 size={12} />}
                {open ? <IconFolderOpen16 size={14} /> : <IconFolderClose16 size={14} />}
                <span className={css.name}>{entry.name}</span>
              </button>
              {rowActions(path, 'dir')}
            </div>
            {open && renderDir(path, depth + 1)}
          </div>
        )
      })}
    </div>
  )

  // A lone root would only repeat the name the pane's header already shows,
  // so its contents render directly; the container inherits the root's drop
  // zone and, on background right-clicks, its folder menu.
  const loneRoot = roots.length === 1 ? roots[0] : undefined
  if (loneRoot !== undefined) {
    const root = loneRoot
    return (
      <div
        className={css.flatRoot}
        data-path={root.path}
        data-drop-target={dropTarget === root.path ? '' : undefined}
        {...dropZone(root.path)}
        onContextMenu={(event) => {
          // Row menus bubble up through here; only a background click is the root's.
          if ((event.target as Element).closest('[data-path]') !== event.currentTarget) return
          event.preventDefault()
          onRowMenu(root.path, 'dir', event.clientX, event.clientY)
        }}
      >
        {renderDir(root.path, 0)}
      </div>
    )
  }

  return (
    <div>
      {roots.map((root) => {
        const open = !folded.has(root.path)
        return (
          <div key={root.path}>
            <div
              className={css.row}
              data-path={root.path}
              data-drop-target={dropTarget === root.path ? '' : undefined}
              {...dropZone(root.path)}
              onContextMenu={(event) => { event.preventDefault(); onRowMenu(root.path, 'dir', event.clientX, event.clientY) }}
            >
              <button
                type="button"
                className={css.dir}
                aria-expanded={open}
                data-selected={selectedDir === root.path ? '' : undefined}
                onClick={() => { toggleRoot(root.path); onSelectDir(root) }}
              >
                {open ? <IconChevronDownOutline14 size={12} /> : <IconChevronRightOutline14 size={12} />}
                {open ? <IconFolderOpen16 size={14} /> : <IconFolderClose16 size={14} />}
                <span className={css.rootName}>{root.name}</span>
              </button>
              {rowActions(root.path, 'dir')}
            </div>
            {open && renderDir(root.path, 1)}
          </div>
        )
      })}
    </div>
  )
}

/**
 * Narrow the workspace roots to the one holding the active chat, so the
 * project tab shows the current project rather than every registered one.
 * With no chat open, or a cwd under none of them, every root stands.
 * @param roots - the registered workspace roots.
 * @param cwd - the active chat's working directory, when there is one.
 * @returns the roots the project tab shows.
 */
export function currentProjectRoots(roots: RootEntry[], cwd: string | undefined): RootEntry[] {
  if (cwd === undefined) return roots
  const owning = roots.filter(root => isAtOrBeneath(root.path, cwd))
  return owning.length === 0 ? roots : owning
}

export function FilesPanel({
  canReveal, canTrash, canOpenExternal, currentCwd, pickDirectory, onOpenFile, onAddToChat, onIdealize,
  reveal, onRevealDone, externalReload, archived, t,
}: {
  canReveal: boolean
  /** Offer Move to Trash on rows (macOS only: the Finder does the moving). */
  canTrash: boolean
  /** Hand files the viewer does not render to their default application (macOS only). */
  canOpenExternal: boolean
  /** The active chat's working directory; picks the current project out of the roots. */
  currentCwd: string | undefined
  /** Raise the host's folder picker for Reconnect; rejects where the shell has none. */
  pickDirectory: () => Promise<string | null>
  /** Open a file in the deck's viewer panel. */
  onOpenFile: (path: string) => void
  /** Hand a file's path to the active chat's composer; false = no active chat. */
  onAddToChat: (path: string) => boolean
  /** Register a folder as a project and open a chat in it (the row menu's "Idealize this"). */
  onIdealize: (path: string) => void
  /** The bar's pending reveal (`ctx.idealizeBar.revealFile`); null while none is outstanding. */
  reveal: RevealRequest | null
  /** The reveal has been shown, or refused for a path under no tab: the bar clears it. */
  onRevealDone: () => void
  /** Bumped by the bar when an artefact lands; every loaded folder is listed again. */
  externalReload: number
  /**
   * The archived chats of the current project, or of every folder: a third
   * view beside Project files and Documentation. Absent, the view is not offered.
   */
  archived?: ((scope: 'project' | 'all') => React.ReactNode) | undefined
  t: BarTranslate
}) {
  const [tabs, setTabs] = useState<AliasTab[] | 'error' | undefined>(undefined)
  const [projectDocs, setProjectDocs] = useState<ProjectDocsEntry[]>([])
  const [scope, setScope] = useState<Scope>('project')
  const [kind, setKind] = useState<Kind>('files')
  /** Archived chats stand in for the folder tree while this is set. */
  const [archivedShown, setArchivedShown] = useState(false)
  /** Cloud Sync stands in for the folder tree while this is set. */
  const [cloudShown, setCloudShown] = useState(false)
  const cloudTab = useRef<HTMLButtonElement>(null)
  // The last tab can sit past the edge of a narrow pane, and a reload redraws the strip from its start:
  // after every draw of the view, bring the tab's whole name back into sight.
  useEffect(() => {
    if (cloudShown) cloudTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
  const [reconnecting, setReconnecting] = useState(false)
  const [browseRoot, setBrowseRoot] = useState<RootEntry | undefined>(undefined)
  const [browseOpen, setBrowseOpen] = useState(false)
  const [target, setTarget] = useState<RootEntry | undefined>(undefined)
  const [sheet, setSheet] = useState<'file' | 'dir' | 'rename' | null>(null)
  /** The entry the rename sheet is for; set with `sheet === 'rename'`. */
  const [renaming, setRenaming] = useState<{ path: string; name: string } | null>(null)
  /** The entry whose Move to Trash awaits its second click. */
  const [trashArmed, setTrashArmed] = useState<string | null>(null)
  const [draftName, setDraftName] = useState('')
  const [sheetError, setSheetError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [status, setStatus] = useState<{ level: 'info' | 'error'; text: string } | null>(null)
  const [refresh, setRefresh] = useState<RefreshSignal | undefined>(undefined)
  const [reloadNonce, setReloadNonce] = useState(0)
  /** The viewer's file order, remembered across launches. */
  const [sort, setSort] = useState<FileSort>(readFileSort)
  const [sortMenu, setSortMenu] = useState<{ x: number; y: number } | null>(null)
  const chooseSort = (next: FileSort): void => {
    setSort(next)
    writeFileSort(next)
    setSortMenu(null)
  }
  const [menu, setMenu] = useState<{ path: string; kind: 'dir' | 'file'; x: number; y: number } | null>(null)

  const loadTabs = useCallback(async (): Promise<AliasTab[] | undefined> => {
    const response = await fetch('/idealize/bar/aliases')
    if (!response.ok) throw new Error('aliases failed')
    const body = await response.json() as { tabs: AliasTab[]; projectDocs?: ProjectDocsEntry[] }
    setTabs(body.tabs)
    setProjectDocs(body.projectDocs ?? [])
    return body.tabs
  }, [])

  useEffect(() => {
    let cancelled = false
    void loadTabs()
      .then((loaded) => {
        if (cancelled || loaded === undefined) return
        const project = loaded.find(tab => tab.id === 'project')
        setTarget(current => current ?? currentProjectRoots(project?.roots ?? [], currentCwd)[0])
      })
      .catch(() => { if (!cancelled) setTabs('error') })
    return () => { cancelled = true }
  }, [loadTabs, currentCwd])

  useEffect(() => {
    let cancelled = false
    void fetch('/idealize/bar/browse')
      .then(response => response.ok
        ? response.json() as Promise<{ root: RootEntry }>
        : Promise.reject(new Error('browse failed')))
      .then((body) => { if (!cancelled) setBrowseRoot(body.root) })
      .catch(() => {
        // Browse is a subordinate window: without its root the panel simply
        // shows the project tree alone.
      })
    return () => { cancelled = true }
  }, [])

  // Confirmations fade; errors stay until the next action replaces them.
  useEffect(() => {
    if (status === null || status.level === 'error') return
    const timer = setTimeout(() => { setStatus(null) }, 2500)
    return () => { clearTimeout(timer) }
  }, [status])

  /** The roots one tab shows: the project tab narrowed to the current project, the alias tabs whole. */
  const rootsOf = useCallback((tab: AliasTab): RootEntry[] =>
    tab.id === 'project' ? currentProjectRoots(tab.roots, currentCwd) : tab.roots, [currentCwd])

  /** The roots one view shows; the documentation view follows the project files view's narrowing. */
  const rootsOfView = useCallback((view: ViewId): RootEntry[] => {
    if (!Array.isArray(tabs)) return []
    if (view === 'projectDocs') {
      const project = tabs.find(tab => tab.id === 'project')
      return projectDocsRoots(currentProjectDocs(projectDocs, project === undefined ? [] : rootsOf(project)))
    }
    const tab = tabs.find(candidate => candidate.id === view)
    return tab === undefined ? [] : rootsOf(tab)
  }, [tabs, projectDocs, rootsOf])

  // A reveal: the view whose root holds the file, narrowest first, its
  // folder as the creation target, and the view's tree opens the way down.
  // A path under no view is said so.
  const handledReveal = useRef(0)
  useEffect(() => {
    if (reveal === null || !Array.isArray(tabs) || handledReveal.current === reveal.nonce) return
    handledReveal.current = reveal.nonce
    const owner = REVEAL_ORDER.find(({ view }) => rootsOfView(view).some(root => isBeneath(root.path, reveal.path)))
    if (owner === undefined) {
      setStatus({ level: 'error', text: t('files.revealMissing') })
      onRevealDone()
      return
    }
    setArchivedShown(false)
    setScope(owner.scope)
    setKind(owner.kind)
    const dir = dirName(reveal.path)
    setTarget({ name: baseName(dir), path: dir })
  }, [reveal, tabs, rootsOfView, onRevealDone, t])

  // A file the viewer renders opens in the deck; any other goes to its
  // default application, and comes back to the viewer when the host refuses
  // it (a script, a type no application claims) or cannot be reached.
  const openEntry = useCallback((path: string) => {
    if (!canOpenExternal || opensInApp(path)) {
      onOpenFile(path)
      return
    }
    void fetch('/idealize/bar/open', {
      method: 'POST',
      headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ path }),
    })
      .then((response) => {
        if (response.ok) setStatus({ level: 'info', text: t('files.openedExternally') })
        else onOpenFile(path)
      })
      .catch(() => { onOpenFile(path) })
  }, [canOpenExternal, onOpenFile, t])

  const revealInFinder = useCallback((path: string) => {
    void fetch('/idealize/bar/reveal', {
      method: 'POST',
      headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ path }),
    })
      .then((response) => {
        if (!response.ok) setStatus({ level: 'error', text: t(fileManagerKey('files.revealFailed')) })
      })
      .catch(() => { setStatus({ level: 'error', text: t(fileManagerKey('files.revealFailed')) }) })
  }, [t])

  const addToChat = useCallback((path: string) => {
    setStatus(onAddToChat(path)
      ? { level: 'info', text: t('files.addedToChat') }
      : { level: 'error', text: t('files.noSession') })
  }, [onAddToChat, t])

  const copyPath = useCallback((path: string) => {
    // jsdom and insecure contexts surface no clipboard; the DOM types declare
    // it unconditionally, so the absence probe needs the partial view.
    const clipboard = (navigator as Partial<Navigator>).clipboard
    if (clipboard === undefined) {
      setStatus({ level: 'error', text: t('files.copyFailed') })
      return
    }
    clipboard.writeText(path)
      .then(() => { setStatus({ level: 'info', text: t('files.copiedPath') }) })
      .catch(() => { setStatus({ level: 'error', text: t('files.copyFailed') }) })
  }, [t])

  /** POST one entry operation; the status line reports the outcome by its own pair of sentences. */
  const operate = useCallback(async (
    route: string, body: Record<string, string>, done: BarKey, failed: BarKey, refreshPaths: readonly string[],
  ): Promise<{ path?: string } | undefined> => {
    try {
      const response = await fetch(`/idealize/bar/${route}`, {
        method: 'POST',
        headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        setStatus({ level: 'error', text: t(response.status === 409 ? 'files.exists' : failed) })
        return undefined
      }
      const result = await response.json() as { path?: string }
      setStatus({ level: 'info', text: t(done) })
      setRefresh(previous => ({ paths: refreshPaths, nonce: (previous?.nonce ?? 0) + 1 }))
      return result
    } catch {
      setStatus({ level: 'error', text: t(failed) })
      return undefined
    }
  }, [t])
  const parentOf = (path: string): string => dirName(path)
  const duplicateEntry = useCallback((path: string) => {
    void operate('duplicate', { path }, 'files.duplicated', 'files.duplicateFailed', [parentOf(path)])
  }, [operate])
  // Mark as checked: the host adds the user to the note's `verified` list.
  // Offered on a Markdown file inside a documentation folder only.
  const isDocumentationNote = useCallback((path: string): boolean => /\.md$/i.test(path)
    && [...rootsOfView('documentation'), ...rootsOfView('projectDocs')].some(root => isBeneath(root.path, path)), [rootsOfView])
  const markChecked = useCallback((path: string) => {
    void operate('mark-checked', { path }, 'files.markedChecked', 'files.markCheckedFailed', [])
  }, [operate])
  // Move session log: `@idealize/vault` moves a project index's old
  // `## Session log` section into the project's `log.md`. Offered on a
  // project's `_index.md` only, and it runs only on this click.
  const isProjectIndex = useCallback(
    (path: string): boolean => /(^|\/)_index\.md$/.test(path) && isDocumentationNote(path),
    [isDocumentationNote],
  )
  const moveSessionLog = useCallback(async (path: string): Promise<void> => {
    try {
      const response = await fetch('/idealize/vault/migrate-log', {
        method: 'POST',
        headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ note: path }),
      })
      if (!response.ok) {
        setStatus({ level: 'error', text: t('files.moveLogFailed') })
        return
      }
      const { moved } = await response.json() as { moved: number }
      setStatus({ level: 'info', text: t(moved > 0 ? 'files.movedLog' : 'files.noLogToMove') })
      setRefresh(previous => ({ paths: [parentOf(path)], nonce: (previous?.nonce ?? 0) + 1 }))
    } catch {
      setStatus({ level: 'error', text: t('files.moveLogFailed') })
    }
  }, [t])
  const moveEntry = useCallback((path: string, parent: string) => {
    // Both folders in one signal: the file leaves one and joins the other.
    void operate('move', { path, parent }, 'files.moved', 'files.moveFailed', [parent, parentOf(path)])
  }, [operate])
  // Move to Trash arms on the first click and goes on the second: the menu
  // stays open in between, so the confirmation is the same item reworded.
  const trashEntry = useCallback((path: string) => {
    if (trashArmed !== path) {
      setTrashArmed(path)
      return
    }
    setTrashArmed(null)
    setMenu(null)
    void operate('trash', { path }, fileManagerKey('files.trashed'), fileManagerKey('files.trashFailed'), [parentOf(path)])
  }, [operate, trashArmed])
  const renameEntry = useCallback(async (): Promise<void> => {
    if (renaming === null || creating || !isValidEntryName(draftName)) return
    setCreating(true)
    setSheetError(null)
    try {
      const response = await fetch('/idealize/bar/rename', {
        method: 'POST',
        headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ path: renaming.path, name: draftName.trim() }),
      })
      if (!response.ok) {
        setSheetError(t(response.status === 409 ? 'files.exists' : 'files.renameFailed'))
        return
      }
      setSheet(null)
      setRenaming(null)
      setDraftName('')
      setStatus({ level: 'info', text: t('files.renamed') })
      setRefresh(previous => ({ paths: [parentOf(renaming.path)], nonce: (previous?.nonce ?? 0) + 1 }))
    } catch {
      setSheetError(t('files.renameFailed'))
    } finally {
      setCreating(false)
    }
  }, [renaming, creating, draftName, t])

  // FIL-07: a dead alias keeps its tab, and Reconnect points it at a new
  // folder through @idealize/setup's alias route, which re-probes and
  // re-seeds before it stores anything. A refused folder answers with the
  // host's own plain sentence, which the status line shows verbatim.
  const reconnect = useCallback((alias: 'projectsRoot' | 'documentation' | 'skills') => {
    setReconnecting(true)
    pickDirectory()
      .then(async (path) => {
        if (path === null) return
        const response = await fetch('/idealize/setup/alias', {
          method: 'POST',
          headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
          body: JSON.stringify({ name: alias, path }),
        })
        const body = await response.json() as { ok?: boolean; failure?: { reason?: string } }
        if (response.ok && body.ok === true) {
          await loadTabs()
          setStatus({ level: 'info', text: t('files.reconnected') })
          return
        }
        setStatus({ level: 'error', text: body.failure?.reason ?? t('files.reconnectFailed') })
      })
      .catch(() => { setStatus({ level: 'error', text: t('files.reconnectFailed') }) })
      .finally(() => { setReconnecting(false) })
  }, [pickDirectory, loadTabs, t])

  // A view that gains its first root (a documentation folder just chosen)
  // becomes the creation target while nothing else is.
  useEffect(() => {
    setTarget(current => current ?? rootsOfView(viewOf(scope, kind))[0])
  }, [rootsOfView, scope, kind, target])

  // The pane turned to another project (another chat opened, or a project
  // picked in the sidebar): the creation target follows it, so a new file
  // never lands in the project the pane has just left.
  const projectTabNow = Array.isArray(tabs) ? tabs.find(tab => tab.id === 'project') : undefined
  const shownProject = projectTabNow === undefined ? undefined : rootsOf(projectTabNow).map(root => root.path).join('\n')
  const lastShownProject = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (shownProject === undefined) return
    const before = lastShownProject.current
    lastShownProject.current = shownProject
    if (before !== undefined && before !== shownProject) setTarget(rootsOfView(viewOf(scope, kind))[0])
  }, [shownProject, rootsOfView, scope, kind])

  // A project's documentation folder is the user's to decide: the picker
  // writes the choice through @idealize/setup, and an empty path returns the
  // project to the folder the vault resolves for it.
  const chooseProjectDocs = useCallback((project: string, pick: boolean) => {
    setReconnecting(true)
    ;(pick ? pickDirectory() : Promise.resolve(''))
      .then(async (path) => {
        if (path === null) return
        const response = await fetch('/idealize/setup/project-docs', {
          method: 'POST',
          headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
          body: JSON.stringify({ project, path }),
        })
        const body = await response.json() as { ok?: boolean; failure?: { reason?: string } }
        if (response.ok && body.ok === true) {
          await loadTabs()
          setTarget(undefined)
          setStatus({ level: 'info', text: t(pick ? 'files.docsChosen' : 'files.docsReset') })
          return
        }
        setStatus({ level: 'error', text: body.failure?.reason ?? t('files.docsChooseFailed') })
      })
      .catch(() => { setStatus({ level: 'error', text: t('files.docsChooseFailed') }) })
      .finally(() => { setReconnecting(false) })
  }, [pickDirectory, loadTabs, t])

  const openRowMenu = useCallback((path: string, kind: 'dir' | 'file', x: number, y: number) => {
    setTrashArmed(null)
    setMenu({ path, kind, x, y })
  }, [])
  const closeMenu = useCallback(() => {
    setTrashArmed(null)
    setMenu(null)
  }, [])
  /** Open the name sheet on an entry's current name; the target row is the entry's parent. */
  const openRename = (path: string): void => {
    setSheet('rename')
    setRenaming({ path, name: baseName(path) })
    setDraftName(baseName(path))
    setSheetError(null)
  }

  // The context menu closes on Escape; click-away is the overlay's own click.
  useEffect(() => {
    if (menu === null) return
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') closeMenu() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [menu, closeMenu])

  const openSheet = (kind: 'file' | 'dir'): void => {
    setSheet(kind)
    setDraftName('')
    setSheetError(null)
  }

  const closeSheet = (): void => {
    setSheet(null)
    setRenaming(null)
    setDraftName('')
    setSheetError(null)
  }
  /** New file / New folder from a folder's menu: the folder becomes the target, then the sheet opens. */
  const openSheetIn = (kind: 'file' | 'dir', dir: string): void => {
    setTarget({ name: baseName(dir), path: dir })
    openSheet(kind)
  }

  const create = async (): Promise<void> => {
    if (sheet === 'rename') {
      await renameEntry()
      return
    }
    if (sheet === null || target === undefined || creating || !isValidEntryName(draftName)) return
    setCreating(true)
    setSheetError(null)
    try {
      const response = await fetch('/idealize/bar/create', {
        method: 'POST',
        headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ parent: target.path, name: draftName.trim(), kind: sheet }),
      })
      if (!response.ok) {
        setSheetError(t(response.status === 409 ? 'files.exists' : 'files.createFailed'))
        return
      }
      const body = await response.json() as { path: string }
      closeSheet()
      setRefresh(previous => ({ paths: [target.path], nonce: (previous?.nonce ?? 0) + 1 }))
      if (sheet === 'file') onOpenFile(body.path)
    } catch {
      setSheetError(t('files.createFailed'))
    } finally {
      setCreating(false)
    }
  }

  if (tabs === undefined) return <div className={css.empty}>{t('files.loading')}</div>
  if (tabs === 'error') return <div className={css.empty}>{t('files.rootsError')}</div>

  const nameValid = isValidEntryName(draftName)
  const activeView = viewOf(scope, kind)
  const active = tabs.find(tab => tab.id === activeView)
  const activeRoots = rootsOfView(activeView)
  const deadAlias = activeRoots.length === 0 ? active?.alias : undefined
  /** Whether the alias behind one view has stopped answering. */
  const viewDead = (view: ViewId): boolean => tabs.some(tab => tab.id === view && tab.alias !== undefined && tab.state !== 'ok')
  const projectTab = tabs.find(tab => tab.id === 'project')
  const docsEntries = currentProjectDocs(projectDocs, projectTab === undefined ? [] : rootsOf(projectTab))
  // The folder is one project's to choose: with several projects in view
  // (no chat open) the documentation view lists what they have and offers no choice.
  const docsEntry = activeView === 'projectDocs' && docsEntries.length === 1 ? docsEntries[0] : undefined
  const selectView = (nextScope: Scope, nextKind: Kind, keepArchived = false): void => {
    if (!keepArchived) setArchivedShown(false)
    setCloudShown(false)
    setScope(nextScope)
    setKind(nextKind)
    setTarget(rootsOfView(viewOf(nextScope, nextKind))[0])
  }

  let treeBody: React.ReactNode
  if (deadAlias !== undefined) {
    treeBody = (
      <div className={css.reconnect} data-alias={deadAlias}>
        <p className={css.reconnectReason}>{active?.reason ?? t('files.aliasUnset')}</p>
        <button
          type="button"
          className={css.reconnectButton}
          disabled={reconnecting}
          onClick={() => { reconnect(deadAlias) }}
        >
          {t('files.reconnect')}
        </button>
      </div>
    )
  } else if (docsEntry !== undefined && activeRoots.length === 0) {
    treeBody = (
      <div className={css.reconnect} data-project-docs={docsEntry.state}>
        <p className={css.reconnectReason}>{docsEntry.reason ?? t('files.docsUnset')}</p>
        <button
          type="button"
          className={css.reconnectButton}
          disabled={reconnecting}
          onClick={() => { chooseProjectDocs(docsEntry.project.path, true) }}
        >
          {t('files.docsChoose')}
        </button>
        {docsEntry.source === 'chosen' && (
          <button
            type="button"
            className={css.reconnectButton}
            disabled={reconnecting}
            onClick={() => { chooseProjectDocs(docsEntry.project.path, false) }}
          >
            {t('files.docsUseDefault')}
          </button>
        )}
      </div>
    )
  } else if (activeRoots.length === 0) {
    treeBody = <div className={css.empty}>{t(activeView === 'projectDocs' ? 'files.docsNone' : 'files.empty')}</div>
  } else {
    treeBody = (
      <LazyTree
        key={activeView}
        endpoint="/idealize/bar/files"
        roots={activeRoots}
        canReveal={canReveal}
        selectedDir={target?.path}
        refresh={refresh}
        reloadNonce={reloadNonce + externalReload}
        reveal={reveal}
        onRevealed={onRevealDone}
        onOpenFile={openEntry}
        onReveal={revealInFinder}
        onAddToChat={addToChat}
        onRowMenu={openRowMenu}
        onDropEntry={moveEntry}
        onSelectDir={setTarget}
        sort={sort}
        t={t}
      />
    )
  }

  // The two tab rows head both bodies: the folder tree, and the archived chats that stand in for it.
  const header = (
    <>
      <div className={css.tabs} role="tablist" aria-label={t('files.tabs')}>
        {SCOPES.filter(entry => tabs.some(tab => tab.id === entry.tab)).map(entry => (
          <button
            key={entry.scope}
            type="button"
            role="tab"
            className={css.tab}
            data-tab={entry.tab}
            aria-selected={!cloudShown && entry.scope === scope}
            onClick={() => { selectView(entry.scope, kind, entry.scope !== 'skills') }}
          >
            {t(entry.label)}
            {(entry.scope === 'skills' ? viewDead('skills') : viewDead(viewOf(entry.scope, 'files')) || viewDead(viewOf(entry.scope, 'docs'))) && (
              <span className={css.tabDead} aria-label={t('files.needsReconnect')} title={t('files.needsReconnect')} role="img" />
            )}
          </button>
        ))}
        <button
          type="button"
          role="tab"
          className={css.tab}
          data-tab="cloudSync"
          aria-selected={cloudShown}
          ref={cloudTab}
          onClick={() => { setCloudShown(true) }}
        >
          {t('files.tab.cloudSync')}
        </button>
      </div>
      {scope !== 'skills' && !cloudShown && (
        <div className={css.kinds} role="tablist" aria-label={t('files.kinds')}>
          {(['files', 'docs'] as const).map(option => (
            <button
              key={option}
              type="button"
              role="tab"
              className={css.kind}
              data-kind={option}
              aria-selected={!archivedShown && option === kind}
              onClick={() => { selectView(scope, option) }}
            >
              {t(KIND_LABELS[scope][option])}
              {viewDead(viewOf(scope, option)) && (
                <span className={css.tabDead} aria-label={t('files.needsReconnect')} title={t('files.needsReconnect')} role="img" />
              )}
            </button>
          ))}
          {archived !== undefined && (
            <button
              type="button"
              role="tab"
              className={css.kind}
              data-kind="archived"
              aria-selected={archivedShown}
              onClick={() => { setArchivedShown(true) }}
            >
              {t(scope === 'project' ? 'files.kind.archivedChats' : 'files.kind.allArchivedChats')}
            </button>
          )}
        </div>
      )}
    </>
  )
  if (cloudShown) {
    return (
      <div className={css.split}>
        {header}
        <CloudSyncPanel
          projects={projectDocs.map(entry => entry.project)}
          onOpenFile={openEntry}
          onAdded={() => { setReloadNonce(nonce => nonce + 1) }}
          t={t}
        />
      </div>
    )
  }
  if (archivedShown && archived !== undefined && scope !== 'skills') {
    return (
      <div className={css.split}>
        {header}
        <div className={css.tree}>{archived(scope)}</div>
      </div>
    )
  }

  return (
    <div className={css.split}>
      {header}
      <div className={css.toolbar}>
        <span className={css.toolbarTarget}>{target?.name ?? ''}</span>
        <Tooltip label={t('files.newFile')} delayMs={400}>
          <button
            type="button"
            className={css.toolButton}
            aria-label={t('files.newFile')}
            disabled={target === undefined}
            onClick={() => { openSheet('file') }}
          >
            <BarIconFilePlus size={15} />
          </button>
        </Tooltip>
        <Tooltip label={t('files.newFolder')} delayMs={400}>
          <button
            type="button"
            className={css.toolButton}
            aria-label={t('files.newFolder')}
            disabled={target === undefined}
            onClick={() => { openSheet('dir') }}
          >
            <BarIconFolderPlus size={15} />
          </button>
        </Tooltip>
        <Tooltip label={t('files.refresh')} delayMs={400}>
          <button
            type="button"
            className={css.toolButton}
            aria-label={t('files.refresh')}
            onClick={() => { setReloadNonce(nonce => nonce + 1) }}
          >
            <BarIconRefresh size={15} />
          </button>
        </Tooltip>
        <Tooltip label={t('files.sortBy', { order: `${t(sort.key === 'name' ? 'files.sort.name' : 'files.sort.modified')}, ${t(sortOrderKey(sort))}` })} delayMs={400}>
          <button
            type="button"
            className={css.toolButton}
            aria-label={t('files.sort')}
            aria-haspopup="menu"
            aria-expanded={sortMenu !== null}
            data-active={sortMenu !== null ? '' : undefined}
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect()
              setSortMenu(open => open === null ? { x: box.right, y: box.bottom + 4 } : null)
            }}
          >
            <BarIconSort size={15} />
          </button>
        </Tooltip>
        <Tooltip label={t('files.browse')} delayMs={400}>
          <button
            type="button"
            className={css.toolButton}
            aria-label={t('files.browse')}
            data-active={browseOpen ? '' : undefined}
            disabled={browseRoot === undefined}
            onClick={() => { setBrowseOpen(open => !open) }}
          >
            <BarIconBrowse size={15} />
          </button>
        </Tooltip>
      </div>
      {sheet !== null && (sheet === 'rename' ? renaming !== null : target !== undefined) && (
        <form
          className={css.sheet}
          data-sheet={sheet}
          onSubmit={(event) => { event.preventDefault(); void create() }}
        >
          <div className={css.sheetTitle}>
            {t(sheet === 'file' ? 'files.newFile' : sheet === 'dir' ? 'files.newFolder' : 'files.rename')}
            <span className={css.sheetTarget}> · {sheet === 'rename' ? renaming?.name : target?.name}</span>
          </div>
          <input
            className={css.nameInput}
            placeholder={t(sheet === 'dir' ? 'files.name.folder' : 'files.name.file')}
            value={draftName}
            autoFocus
            onChange={(event) => { setDraftName(event.target.value); setSheetError(null) }}
            onKeyDown={(event) => { if (event.key === 'Escape') closeSheet() }}
          />
          {!nameValid && draftName !== '' && <div className={css.sheetError}>{t('files.invalidName')}</div>}
          {sheetError !== null && <div className={css.sheetError}>{sheetError}</div>}
          <div className={css.sheetActions}>
            <button type="button" className={css.sheetButton} onClick={closeSheet}>{t('files.cancel')}</button>
            <button type="submit" className={css.sheetPrimary} disabled={!nameValid || creating}>
              {t(sheet === 'rename' ? 'files.rename' : 'files.create')}
            </button>
          </div>
        </form>
      )}
      {docsEntry !== undefined && activeRoots.length > 0 && (
        <div className={css.docsSource} data-docs-source={docsEntry.source}>
          <span className={css.docsSourcePath} title={docsEntry.folder}>{docsEntry.folder}</span>
          <button
            type="button"
            className={css.docsSourceAction}
            disabled={reconnecting}
            onClick={() => { chooseProjectDocs(docsEntry.project.path, true) }}
          >
            {t('files.docsChange')}
          </button>
          {docsEntry.source === 'chosen' && (
            <button
              type="button"
              className={css.docsSourceAction}
              disabled={reconnecting}
              onClick={() => { chooseProjectDocs(docsEntry.project.path, false) }}
            >
              {t('files.docsUseDefault')}
            </button>
          )}
        </div>
      )}
      <div className={css.tree}>{treeBody}</div>
      {(activeView === 'documentation' || activeView === 'projectDocs') && <SessionFilesToggle t={t} />}
      {status !== null && (
        <div className={css.status} data-level={status.level} role="status">{status.text}</div>
      )}
      {sortMenu !== null && (
        <div
          className={css.menuOverlay}
          onClick={() => { setSortMenu(null) }}
          onContextMenu={(event) => { event.preventDefault(); setSortMenu(null) }}
        >
          <div
            className={css.menu}
            role="menu"
            aria-label={t('files.sort')}
            style={{ left: Math.max(4, sortMenu.x - 170), top: sortMenu.y }}
            onClick={(event) => { event.stopPropagation() }}
          >
            {(['name', 'modified'] as const).map(key => (
              <button
                key={key}
                type="button"
                role="menuitemradio"
                aria-checked={sort.key === key}
                className={css.menuItem}
                data-checked={sort.key === key ? '' : undefined}
                // Date opens newest first, name A to Z; a key already chosen keeps its direction.
                onClick={() => { chooseSort(sort.key === key ? sort : { key, direction: key === 'name' ? 'asc' : 'desc' }) }}
              >
                {t(key === 'name' ? 'files.sort.name' : 'files.sort.modified')}
              </button>
            ))}
            <div className={css.menuRule} role="separator" />
            {(sort.key === 'name' ? ['asc', 'desc'] as const : ['desc', 'asc'] as const).map(direction => (
              <button
                key={direction}
                type="button"
                role="menuitemradio"
                aria-checked={sort.direction === direction}
                className={css.menuItem}
                data-checked={sort.direction === direction ? '' : undefined}
                onClick={() => { chooseSort({ key: sort.key, direction }) }}
              >
                {t(sortOrderKey({ key: sort.key, direction }))}
              </button>
            ))}
          </div>
        </div>
      )}
      {menu !== null && (
        <div
          className={css.menuOverlay}
          onClick={closeMenu}
          onContextMenu={(event) => { event.preventDefault(); closeMenu() }}
        >
          <div
            className={css.menu}
            role="menu"
            aria-label={t('files.menu')}
            style={{
              left: Math.min(menu.x, window.innerWidth - 190),
              top: Math.min(menu.y, window.innerHeight - 320),
            }}
            onClick={(event) => { event.stopPropagation() }}
          >
            {menu.kind === 'file' && (
              <>
                <button type="button" role="menuitem" className={css.menuItem} onClick={() => { openEntry(menu.path); closeMenu() }}>
                  {t('files.open')}
                </button>
                {canOpenExternal && !opensInApp(menu.path) && (
                  <button type="button" role="menuitem" className={css.menuItem} onClick={() => { onOpenFile(menu.path); closeMenu() }}>
                    {t('files.openHere')}
                  </button>
                )}
                <button type="button" role="menuitem" className={css.menuItem} onClick={() => { addToChat(menu.path); closeMenu() }}>
                  {t('files.addToChat')}
                </button>
                {isDocumentationNote(menu.path) && (
                  <button type="button" role="menuitem" className={css.menuItem} onClick={() => { markChecked(menu.path); closeMenu() }}>
                    {t('files.markChecked')}
                  </button>
                )}
                {isProjectIndex(menu.path) && (
                  <button type="button" role="menuitem" className={css.menuItem} onClick={() => { void moveSessionLog(menu.path); closeMenu() }}>
                    {t('files.moveLog')}
                  </button>
                )}
              </>
            )}
            {canReveal && (
              <button type="button" role="menuitem" className={css.menuItem} onClick={() => { revealInFinder(menu.path); closeMenu() }}>
                {t(fileManagerKey('files.reveal'))}
              </button>
            )}
            <button type="button" role="menuitem" className={css.menuItem} onClick={() => { copyPath(menu.path); closeMenu() }}>
              {t('files.copyPath')}
            </button>
            {menu.kind === 'dir' && (
              <>
                <div className={css.menuRule} role="separator" />
                {/* A folder is a project waiting to be one (JJ, 13 Sep 2026). */}
                <button type="button" role="menuitem" className={css.menuItem} onClick={() => { onIdealize(menu.path); closeMenu() }}>
                  {t('files.idealize')}
                </button>
                <div className={css.menuRule} role="separator" />
                <button type="button" role="menuitem" className={css.menuItem} onClick={() => { openSheetIn('file', menu.path); closeMenu() }}>
                  {t('files.newFileHere')}
                </button>
                <button type="button" role="menuitem" className={css.menuItem} onClick={() => { openSheetIn('dir', menu.path); closeMenu() }}>
                  {t('files.newFolderHere')}
                </button>
              </>
            )}
            <div className={css.menuRule} role="separator" />
            <button type="button" role="menuitem" className={css.menuItem} onClick={() => { openRename(menu.path); closeMenu() }}>
              {t('files.rename')}
            </button>
            <button type="button" role="menuitem" className={css.menuItem} onClick={() => { duplicateEntry(menu.path); closeMenu() }}>
              {t('files.duplicate')}
            </button>
            {canTrash && (
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                data-danger=""
                data-armed={trashArmed === menu.path ? '' : undefined}
                onClick={() => { trashEntry(menu.path) }}
              >
                {t(fileManagerKey(trashArmed === menu.path ? 'files.trashConfirm' : 'files.trash'))}
              </button>
            )}
          </div>
        </div>
      )}
      {browseRoot !== undefined && (
        <div className={css.browseSection} data-open={browseOpen ? '' : undefined}>
          <button
            type="button"
            className={css.browseHeader}
            aria-expanded={browseOpen}
            onClick={() => { setBrowseOpen(open => !open) }}
          >
            {browseOpen ? <IconChevronDownOutline14 size={12} /> : <IconChevronRightOutline14 size={12} />}
            <span className={css.browseTitle}>{t('files.browse')}</span>
          </button>
          {browseOpen && (
            <div className={css.browseTree}>
              <LazyTree
                endpoint="/idealize/bar/browse"
                roots={[browseRoot]}
                canReveal={canReveal}
                selectedDir={target?.path}
                refresh={refresh}
                reloadNonce={reloadNonce + externalReload}
                reveal={null}
                onRevealed={onRevealDone}
                onOpenFile={openEntry}
                onReveal={revealInFinder}
                onAddToChat={addToChat}
                onRowMenu={openRowMenu}
                onDropEntry={moveEntry}
                onSelectDir={setTarget}
                sort={sort}
                t={t}
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
