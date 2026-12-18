/**
 * @idealize/ui-bar — Host half of the IDEalize toggle bar.
 *
 * Serves the loopback JSON the browser half consumes:
 * - `GET  /idealize/bar/capabilities` — which optional destinations exist here
 *   (the desktop shell's terminal, macOS reveal-in-Finder).
 * - `GET  /idealize/bar/files[?path=]` — workspace file listing; without a
 *   path the workspace roots, with one the entries of a directory FENCED to
 *   the registered workspace roots PLUS the captured workspace-alias folders
 *   (realpath prefix check).
 * - `GET  /idealize/bar/aliases` — the Files pane's folders: the current
 *   project (workspace roots), the projects root, the documentation vault
 *   and the skills folder, each with its live access state so a dead alias
 *   keeps its tab and offers Reconnect, plus every project's own
 *   documentation folder (`projectDocs`).
 * - `GET  /idealize/bar/browse[?path=]` — the second file window's listing:
 *   the home root without a path, a directory's entries with one, FENCED to
 *   home plus the workspace roots plus the alias folders.
 * - `GET  /idealize/bar/file?path=` — file content for the viewer (text as a
 *   JSON envelope, size-capped; video, sound and PDFs as a kind alone), same
 *   home-plus-roots fence.
 * - `GET  /idealize/bar/raw?path=` — raw bytes for the viewer's image, video
 *   and audio tags and its PDF and page frames, those extensions only,
 *   streamed with `Range` support, same fence.
 * - `POST /idealize/bar/terminal` — open the desktop shell's terminal when
 *   its action service is composed (desktop app only).
 * - `POST /idealize/bar/reveal` — reveal a fenced path in the macOS Finder.
 * - `POST /idealize/bar/open` — open a fenced file in its default macOS
 *   application; a file the system would run instead of open is refused.
 * - `POST /idealize/bar/locate` — which of a list of paths are files behind
 *   the viewer fence, and whether the viewer or the file's own application
 *   shows each (the links in a terminal's output).
 * - `POST /idealize/bar/write` — overwrite a fenced text file (409 when its size moved).
 * - `POST /idealize/bar/notes` — the rail's Notes scratchpad: the current
 *   note's path, created on first use (`{ fresh: true }` starts a new one),
 *   in the vault's `Notes/` folder or `~/Documents/IDEalize Notes/` without one.
 * - `POST /idealize/bar/rename`, `/duplicate`, `/move`, `/trash` — the Files
 *   pane's entry operations, every path checked against the viewer fence.
 * - `POST /idealize/bar/create` — create one file or folder inside a fenced
 *   parent directory (home-plus-roots fence; the name is a single validated
 *   path component).
 *
 * Same loopback + `x-idealize-auth` fence as the other /idealize routes.
 * @module @idealize/ui-bar
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { access, cp, mkdir, readFile, realpath, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, sep } from 'node:path'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-workspace'
// Type-only: the `workspaceAliases` Context merge @idealize/setup declares.
import type {} from '@idealize/setup'
import type { ProjectDocumentation, WorkspaceAlias, WorkspaceAliasName } from '@idealize/setup'
import { SKILLS_PROVIDER_NAME, type IdealizeSkillsService } from '@idealize/skills'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { currentNote, FALLBACK_NOTES_FOLDER, NOTES_FOLDER } from './notes.ts'
import { isSecretPath } from './secret-paths.ts'
import { IMAGE_MIME, rawType, streamRawFile, viewerKind } from './raw-file.ts'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { cloudHoldingFolder, createCloudSync, driveFileId, pullAsk } from './cloud-sync.ts'
import type { FetchResult } from './cloud-sync.ts'
import { createUsageMeter } from './usage-meter.ts'

/** The desktop shell's settings section (restated; dsh-plugin-desktop owns the schema). */
const DESKTOP_NS = settingsNamespace('dsh-desktop')

/** Desktop shell presentation modes (restated from the desktop plugin; the pre-Askbar `mini` mode retired 2 Sep 2026). */
type ShellMode = 'compatibility' | 'advanced'

/** The desktop shell's narrow action face, present only under the Electron host. */
/** The one `@idealize/doc-policy` method this package probes for; no import, so a composition without it still loads. */
interface DocPolicyLike {
  markChecked?: (path: string) => Promise<{ ok: true; by: string; at: string } | { ok: false; reason: string }>
}

interface DesktopActionsLike {
  openTerminal(): void
  /** Move a path to the OS trash (Electron's `shell.trashItem`); absent on older shells. */
  trashItem?(path: string): Promise<void>
  /** Show a path selected in Finder or Explorer (Electron's `shell.showItemInFolder`); absent on older shells. */
  showItemInFolder?(path: string): void
  /** Open a path in its default application (Electron's `shell.openPath`): '' on success, else the reason; absent on older shells. */
  openPath?(path: string): Promise<string>
  /** Collapse the main window to the Askbar (the maxi→mini transform); absent on shells without the bar. */
  collapseToBar?(): Promise<void> | void
}

function refuse(req: IncomingMessage, res: ServerResponse, mutating: boolean): boolean {
  const hostname = (req.headers.host ?? '').replace(/:\d+$/, '')
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') {
    res.writeHead(403, { 'content-type': 'text/plain' }).end('loopback only')
    return true
  }
  if (mutating && req.headers['x-idealize-auth'] !== '1') {
    res.writeHead(403, { 'content-type': 'text/plain' }).end('missing x-idealize-auth header')
    return true
  }
  return false
}

/**
 * A `~/` path as a chat's prose spells it, read from home; any other path as given.
 * @param raw - The requested path.
 * @returns The path the fences resolve.
 */
function fromHome(raw: string): string {
  return raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
}

/** The host skill registry's face this package reads (structural: no dependency edge on dsh-skill). */
interface SkillRegistryLike {
  list(): Promise<readonly { name: string; description: string; provider: string; invocation: { userInvocable: boolean } }[]>
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * One listed entry: directories first, then files, both name-sorted. `mtime`
 * (epoch milliseconds, 0 where the entry cannot be read) lets the panel sort
 * by date modified.
 */
interface FileEntry {
  name: string
  kind: 'dir' | 'file'
  mtime: number
}

/** Viewer text cap: past this the envelope truncates rather than balloons. */
const TEXT_CAP_BYTES = 256 * 1024

/** Raw cap for an image or a page: refuse anything larger outright. Video, sound and PDFs stream at any size. */
const RAW_CAP_BYTES = 20 * 1024 * 1024

/**
 * The Files pane's tabs, in header order. The project tab reads the workspace
 * registry; the other three read `ctx.workspaceAliases` (restated here — the
 * `WorkspaceAliasName` annotation fails the build if @idealize/setup's alias
 * vocabulary ever drifts from these three).
 */
const ALIAS_TABS: readonly WorkspaceAliasName[] = ['projectsRoot', 'documentation', 'skills']

/** One tab's tree roots, as the panel's `LazyTree` takes them. */
interface RootEntry {
  name: string
  path: string
}

/**
 * One Files tab. `state` is the live probe verdict for an alias-backed tab
 * and `'unset'` before first run captured it; the project tab is `'ok'` with
 * the registered workspaces as its roots. A tab whose state is not `ok`
 * still renders — the panel offers Reconnect against `alias`.
 */
interface AliasTab {
  id: 'project' | WorkspaceAliasName
  /** The alias behind the tab; absent on the project tab. */
  alias?: WorkspaceAliasName
  /** The tree roots; empty while the tab has nothing reachable to show. */
  roots: RootEntry[]
  /** Live access verdict, or `'unset'` when no folder has been captured. */
  state: WorkspaceAlias['accessState'] | 'unset'
  /** Plain-language explanation; present exactly when `state` is a failure. */
  reason?: string
}

/**
 * One project's documentation folder, as `GET /idealize/bar/aliases` reports
 * it under `projectDocs`. `state` is `'unset'` while no folder is chosen and
 * the documentation vault holds none for the project; a chosen folder that
 * has died keeps its `folder` and carries the probe's `reason`.
 */
interface ProjectDocsEntry {
  /** The project: its workspace title and its own folder. */
  project: RootEntry
  /** The documentation folder; absent while `state` is `'unset'`. */
  folder?: string
  /** How the folder was decided; absent while `state` is `'unset'`. */
  source?: ProjectDocumentation['source']
  /** Live access verdict, or `'unset'` when there is no folder. */
  state: WorkspaceAlias['accessState'] | 'unset'
  /** Plain-language explanation; present exactly when `state` is a failure. */
  reason?: string
}

/**
 * Extensions macOS or Windows runs when asked to open them. The open route
 * refuses them, so a click in the Files pane never executes a program or script.
 */
const RUNS_WHEN_OPENED = new Set([
  '.command', '.tool', '.app', '.workflow', '.action', '.terminal', '.scpt', '.scptd', '.applescript', '.pkg', '.mpkg',
  '.exe', '.com', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.msi', '.msp',
  '.scr', '.pif', '.cpl', '.lnk', '.url', '.reg', '.jar', '.appref-ms', '.application', '.msc', '.inf',
])

/** Extensions that are binary and that the viewer cannot show: no preview attempted. */
const BINARY_EXT = new Set([
  '.zip', '.gz', '.tar', '.tgz', '.dmg', '.app',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.wasm', '.node', '.dylib', '.so', '.a', '.o',
  '.class', '.jar', '.exe', '.dll', '.bin', '.iso', '.sqlite', '.db', '.heic', '.psd', '.ai',
])

/** Documents that hold no text to show either, though the file itself may not say so until it is read. */
const NO_PREVIEW_EXT = new Set([
  ...BINARY_EXT, '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.key', '.pages', '.numbers', '.fig', '.sketch', '.tiff', '.tif', '.avif',
])

/** The most paths one locate request names: the candidates on one line of a terminal. */
const LOCATE_CAP = 64

/**
 * The macOS launcher behind `POST /idealize/bar/open`, held as an object so
 * the route suite replaces `open` and no test starts an application.
 */
export const defaultApplication = {
  /**
   * Hand one file to its default application through `/usr/bin/open`.
   * @param target - absolute path of a regular file.
   * @returns the launcher's exit code: non-zero when no application claims the file type.
   */
  open(target: string): Promise<number | null> {
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/open', [target], { stdio: 'ignore' })
      child.on('error', reject)
      child.on('exit', resolve)
    })
  },
}

export function apply(ctx: Context): void {
  ctx.inject(['webServer', 'workspaceRegistry', 'settings'], (webCtx) => {
    /** Whether a realpath-resolved target sits at or under one of `roots`. */
    const dshHome = resolveDshHome()
    const insideRoots = (resolved: string, roots: readonly string[]): boolean =>
      roots.some(root => resolved === root || resolved.startsWith(root + sep))

    /**
     * The captured alias folders, realpath-resolved so a symlinked alias
     * fences its real location too. An unset alias, an alias whose folder is
     * gone, and a composition without @idealize/setup all contribute nothing:
     * the fence never widens past folders the user actually chose.
     */
    const aliasRoots = async (): Promise<string[]> => {
      const aliases = webCtx.get('workspaceAliases')
      if (aliases === undefined) return []
      const resolved = await Promise.all(ALIAS_TABS.map(name => aliases.resolve(name)))
      // A project's chosen documentation folder can sit outside the vault.
      const folders = [
        ...resolved.flatMap(alias => alias === undefined ? [] : [alias.path]),
        ...Object.values(aliases.chosenProjectDocumentation()),
      ]
      const roots: string[] = []
      for (const folder of folders) {
        try {
          roots.push(await realpath(folder))
        } catch {
          // Only a vanished or unreadable alias folder lands here; it fences
          // nothing, and its tab already shows Reconnect from the probe.
        }
      }
      return roots
    }

    /**
     * The project fence: the registered workspace roots plus the captured
     * alias folders (the Files tabs browse all three). Symlinks resolve
     * before the check, so a link that escapes every root is refused.
     */
    const fencedPath = async (raw: string): Promise<string | undefined> => {
      let resolved: string
      try {
        resolved = await realpath(fromHome(raw))
      } catch {
        return undefined
      }
      if (isSecretPath(resolved, homedir(), dshHome)) return undefined
      const roots = [...webCtx.workspaceRegistry.list().map(workspace => workspace.path), ...await aliasRoots()]
      return insideRoots(resolved, roots) ? resolved : undefined
    }

    /**
     * The viewer/browse fence: home plus the workspace roots (a workspace can
     * live outside home) plus the alias folders (so a vault file opens in the
     * viewer). Symlinks resolve before the check, so a link that escapes them
     * all is refused.
     */
    const viewFencedPath = async (raw: string, roots?: readonly string[]): Promise<string | undefined> => {
      let resolved: string
      try {
        resolved = await realpath(fromHome(raw))
      } catch {
        return undefined
      }
      if (isSecretPath(resolved, homedir(), dshHome)) return undefined
      return insideRoots(resolved, roots ?? await viewRoots()) ? resolved : undefined
    }

    /** The folders the viewer fence opens on, read once for a caller with many paths. */
    const viewRoots = async (): Promise<string[]> => [
      homedir(),
      ...webCtx.workspaceRegistry.list().map(workspace => workspace.path),
      ...await aliasRoots(),
      // Files pulled by Cloud Sync open in the viewer wherever the app's data folder sits.
      ...await realpath(cloudHoldingFolder(dshHome)).then(folder => [folder], () => []),
    ]

    /**
     * The documentation fence: the documentation folder plus each project's
     * chosen documentation folder, the folders the Documentation views show.
     * Symlinks resolve before the check.
     */
    const docsFencedPath = async (raw: string): Promise<string | undefined> => {
      const aliases = webCtx.get('workspaceAliases')
      if (aliases === undefined) return undefined
      const folders = [(await aliases.resolve('documentation'))?.path, ...Object.values(aliases.chosenProjectDocumentation())]
      const roots: string[] = []
      let resolved: string
      try {
        resolved = await realpath(fromHome(raw))
        for (const folder of folders) {
          if (folder !== undefined) roots.push(await realpath(folder))
        }
      } catch {
        // A path or a documentation folder that is gone fences nothing.
        return undefined
      }
      return insideRoots(resolved, roots) ? resolved : undefined
    }

    /** Directory entries, dotfiles hidden, directories first. */
    const listEntries = async (target: string): Promise<FileEntry[]> => {
      const listed = await readdir(target, { withFileTypes: true })
      const entries = await Promise.all(listed
        .filter(entry => !entry.name.startsWith('.'))
        .map(async entry => ({
          name: entry.name,
          kind: entry.isDirectory() ? 'dir' as const : 'file' as const,
          // A dangling link or a racing delete has no date; it sorts as oldest.
          mtime: await stat(join(target, entry.name)).then(info => info.mtimeMs, () => 0),
        })))
      return entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1)
    }

    type RouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    const register = (path: string, mutating: boolean, handler: RouteHandler): void => {
      webCtx.effect(
        () => webCtx.webServer.register({
          kind: 'exact',
          path,
          handler: async (req, res) => {
            if (refuse(req, res, mutating)) return
            try {
              await handler(req, res)
            } catch (error) {
              sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
            }
          },
        }),
        `idealize-bar: ${path}`,
      )
    }

    const desktopActions = (): DesktopActionsLike | undefined => {
      // ctx.get() is the sanctioned probe for a service this plugin does not
      // inject: plain property access on an undeclared service throws.
      const maybe = (webCtx as unknown as { get(name: string): unknown }).get('desktopActions')
      return typeof (maybe as DesktopActionsLike | undefined)?.openTerminal === 'function'
        ? maybe as DesktopActionsLike
        : undefined
    }

    /** Current desktop shell mode, or undefined outside the desktop shell. */
    const shellMode = (): ShellMode | undefined => {
      if (desktopActions() === undefined) return undefined
      const section = webCtx.settings.get(DESKTOP_NS) as { mode?: ShellMode } | undefined
      return section?.mode ?? 'compatibility'
    }

    register('/idealize/bar/capabilities', false, (_req, res) => {
      sendJson(res, 200, {
        terminal: desktopActions() !== undefined,
        reveal: typeof desktopActions()?.showItemInFolder === 'function' || process.platform === 'darwin',
        openExternal: typeof desktopActions()?.openPath === 'function' || process.platform === 'darwin',
        trash: typeof desktopActions()?.trashItem === 'function' || process.platform === 'darwin',
        shellMode: shellMode() ?? null,
      })
    })

    register('/idealize/bar/minimode', true, async (_req, res) => {
      // Mini mode IS the Askbar (JJ, 2 Sep 2026): the main window collapses
      // to the bar in place, no restart, no second window. Expanding back is
      // the bar's own affordance (`POST /idealize/askbar/transform`).
      const actions = desktopActions()
      if (actions?.collapseToBar === undefined) {
        sendJson(res, 409, { error: 'desktop shell with an Askbar not present' })
        return
      }
      await actions.collapseToBar()
      sendJson(res, 200, { ok: true })
    })

    register('/idealize/bar/terminal', true, (_req, res) => {
      const actions = desktopActions()
      if (actions === undefined) {
        sendJson(res, 409, { error: 'desktop shell not present' })
        return
      }
      actions.openTerminal()
      sendJson(res, 200, { ok: true })
    })

    register('/idealize/bar/reveal', true, async (req, res) => {
      const actions = desktopActions()
      if (typeof actions?.showItemInFolder !== 'function' && process.platform !== 'darwin') {
        sendJson(res, 409, { error: 'no file manager to reveal in on this platform outside the desktop shell' })
        return
      }
      const body = JSON.parse(await readBody(req)) as { path?: string }
      // The viewer fence, not the workspace fence: the browse pane's files
      // live under home and deserve the same reveal.
      const target = typeof body.path === 'string' ? await viewFencedPath(body.path) : undefined
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      // The desktop shell reveals in Finder or Explorer; outside it, macOS still has `open -R`.
      if (typeof actions?.showItemInFolder === 'function') actions.showItemInFolder(target)
      else spawn('/usr/bin/open', ['-R', target], { stdio: 'ignore', detached: true }).unref()
      sendJson(res, 200, { ok: true })
    })

    register('/idealize/bar/open', true, async (req, res) => {
      const actions = desktopActions()
      if (typeof actions?.openPath !== 'function' && process.platform !== 'darwin') {
        sendJson(res, 409, { error: 'no default application launcher on this platform outside the desktop shell' })
        return
      }
      const body = JSON.parse(await readBody(req)) as { path?: string }
      const target = typeof body.path === 'string' ? await viewFencedPath(body.path) : undefined
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      const info = await stat(target)
      // LaunchServices runs a script bundle, and an extension-less executable
      // opens in Terminal and runs; both stay with the in-app viewer.
      const ext = extname(target).toLowerCase()
      if (!info.isFile() || RUNS_WHEN_OPENED.has(ext) || (ext === '' && (info.mode & 0o111) !== 0)) {
        sendJson(res, 422, { error: 'not a file the default application can safely open' })
        return
      }
      // `open` exits non-zero, and the shell's openPath names a reason, when no application claims the file type.
      const opened = typeof actions?.openPath === 'function'
        ? await actions.openPath(target) === ''
        : await defaultApplication.open(target) === 0
      if (!opened) {
        sendJson(res, 422, { error: 'no application opens this file' })
        return
      }
      sendJson(res, 200, { ok: true })
    })

    register('/idealize/bar/locate', true, async (req, res) => {
      const { paths } = JSON.parse(await readBody(req)) as { paths?: unknown }
      if (!Array.isArray(paths) || paths.length > LOCATE_CAP || !paths.every(path => typeof path === 'string')) {
        sendJson(res, 422, { error: `paths must be a list of at most ${String(LOCATE_CAP)} strings` })
        return
      }
      const roots = await viewRoots()
      const files = await Promise.all(paths.map(async (path: string) => {
        const target = await viewFencedPath(path, roots)
        // A file that went between the two reads is no file.
        if (target === undefined || !await stat(target).then(info => info.isFile(), () => false)) return null
        return NO_PREVIEW_EXT.has(extname(target).toLowerCase()) ? 'application' : 'viewer'
      }))
      sendJson(res, 200, { files })
    })

    /** A single path component that cannot climb out of its parent (V0's createFolder rule). */
    const validName = (name: unknown): string | undefined => {
      if (typeof name !== 'string') return undefined
      const trimmed = name.trim()
      if (trimmed === '' || trimmed === '.' || trimmed === '..'
        || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) return undefined
      return trimmed
    }

    /** `name copy`, `name copy 2`, … keeping the extension: the first that does not exist. */
    const copyName = async (source: string): Promise<string> => {
      const parent = dirname(source)
      const isDir = (await stat(source)).isDirectory()
      const ext = isDir ? '' : extname(source)
      const stem = basename(source, ext)
      for (let n = 1; n < 1000; n += 1) {
        const candidate = join(parent, `${stem} copy${n === 1 ? '' : ` ${n}`}${ext}`)
        try {
          await access(candidate)
        } catch {
          // Nothing at that name: it is the copy's.
          return candidate
        }
      }
      throw new Error('no free copy name')
    }

    /**
     * Overwrite a fenced text file. `expectedSize` is the size the editor
     * loaded; a file that changed underneath it is refused with 409 so the
     * editor can reload instead of clobbering another writer.
     */
    register('/idealize/bar/write', true, async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { path?: unknown; text?: unknown; expectedSize?: unknown }
      if (typeof body.path !== 'string' || typeof body.text !== 'string') {
        sendJson(res, 422, { error: 'expected { path, text, expectedSize? }' })
        return
      }
      const target = await viewFencedPath(body.path)
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      const before = await stat(target)
      if (!before.isFile()) {
        sendJson(res, 422, { error: 'not a file' })
        return
      }
      if (typeof body.expectedSize === 'number' && body.expectedSize !== before.size) {
        sendJson(res, 409, { error: 'the file changed on disk', size: before.size })
        return
      }
      await writeFile(target, body.text, 'utf8')
      sendJson(res, 200, { ok: true, size: Buffer.byteLength(body.text, 'utf8') })
    })

    /**
     * The Notes scratchpad's current note, outside every project: the vault's
     * `Notes/` folder while the documentation alias is reachable, the
     * Documents folder's `IDEalize Notes/` otherwise (inside home, so the
     * viewer's fence admits it either way).
     */
    register('/idealize/bar/notes', true, async (req, res) => {
      const body = JSON.parse(await readBody(req) || '{}') as { fresh?: unknown }
      const vault = await webCtx.get('workspaceAliases')?.resolve('documentation')
      const folder = vault?.accessState === 'ok'
        ? join(vault.path, NOTES_FOLDER)
        : join(homedir(), 'Documents', FALLBACK_NOTES_FOLDER)
      sendJson(res, 200, { path: await currentNote(folder, body.fresh === true) })
    })

    /** Rename a fenced entry in place; the new name is one component. */
    register('/idealize/bar/rename', true, async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { path?: unknown; name?: unknown }
      const name = validName(body.name)
      if (typeof body.path !== 'string' || name === undefined) {
        sendJson(res, 422, { error: 'expected { path, name }' })
        return
      }
      const target = await viewFencedPath(body.path)
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      const renamed = join(dirname(target), name)
      if (renamed === target) {
        sendJson(res, 200, { ok: true, path: target })
        return
      }
      try {
        await access(renamed)
        sendJson(res, 409, { error: 'already exists' })
        return
      } catch {
        // Nothing at the new name: the rename may proceed.
      }
      await rename(target, renamed)
      sendJson(res, 200, { ok: true, path: renamed })
    })

    /** Duplicate a fenced file or folder beside itself as `name copy`. */
    register('/idealize/bar/duplicate', true, async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { path?: unknown }
      const target = typeof body.path === 'string' ? await viewFencedPath(body.path) : undefined
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      const copied = await copyName(target)
      await cp(target, copied, { recursive: true, errorOnExist: true, force: false })
      sendJson(res, 200, { ok: true, path: copied })
    })

    /**
     * Mark as checked: add the user to a documentation note's `verified`
     * list. `@idealize/doc-policy` owns the field and writes it; this route
     * confines the path to the folders the Documentation views show.
     */
    register('/idealize/bar/mark-checked', true, async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { path?: unknown }
      const target = typeof body.path === 'string' ? await docsFencedPath(body.path) : undefined
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside the documentation folders' })
        return
      }
      const policy = (webCtx as unknown as { get(name: string): unknown }).get('docPolicy') as DocPolicyLike | undefined
      if (typeof policy?.markChecked !== 'function') {
        sendJson(res, 501, { error: 'documentation policy is not composed' })
        return
      }
      const result = await policy.markChecked(target)
      if (result.ok) sendJson(res, 200, { ok: true, by: result.by, at: result.at })
      else sendJson(res, 422, { error: result.reason })
    })

    /** Move a fenced entry into a fenced folder (a drag between the trees). */
    register('/idealize/bar/move', true, async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { path?: unknown; parent?: unknown }
      const source = typeof body.path === 'string' ? await viewFencedPath(body.path) : undefined
      const parent = typeof body.parent === 'string' ? await viewFencedPath(body.parent) : undefined
      if (source === undefined || parent === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      if (!(await stat(parent)).isDirectory()) {
        sendJson(res, 422, { error: 'parent is not a directory' })
        return
      }
      if (parent === source || parent.startsWith(`${source}${sep}`)) {
        sendJson(res, 422, { error: 'cannot move a folder into itself' })
        return
      }
      const moved = join(parent, basename(source))
      if (moved === source) {
        sendJson(res, 200, { ok: true, path: source })
        return
      }
      try {
        await access(moved)
        sendJson(res, 409, { error: 'already exists' })
        return
      } catch {
        // Nothing at the destination: the move may proceed.
      }
      await rename(source, moved)
      sendJson(res, 200, { ok: true, path: moved })
    })

    /**
     * Move a fenced entry to the OS trash, so it can be put back: through the
     * desktop shell's `trashItem` where the app runs in it, else by asking
     * the Finder (macOS only; the first call raises the automation prompt).
     */
    register('/idealize/bar/trash', true, async (req, res) => {
      const actions = desktopActions()
      if (typeof actions?.trashItem !== 'function' && process.platform !== 'darwin') {
        sendJson(res, 409, { error: 'no trash on this platform outside the desktop shell' })
        return
      }
      const body = JSON.parse(await readBody(req)) as { path?: unknown }
      const target = typeof body.path === 'string' ? await viewFencedPath(body.path) : undefined
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      if (typeof actions?.trashItem === 'function') {
        await actions.trashItem(target)
        sendJson(res, 200, { ok: true })
        return
      }
      const script = `tell application "Finder" to delete POSIX file ${JSON.stringify(target)}`
      await new Promise<void>((resolve, reject) => {
        const child = spawn('/usr/bin/osascript', ['-e', script], { stdio: ['ignore', 'ignore', 'pipe'] })
        let stderr = ''
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
        child.on('error', reject)
        child.on('exit', (code) => {
          if (code === 0) resolve()
          else reject(new Error(stderr.trim() || `osascript exited ${String(code)}`))
        })
      })
      sendJson(res, 200, { ok: true })
    })

    register('/idealize/bar/create', true, async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { parent?: string; name?: string; kind?: string }
      const { parent, name, kind } = body
      if (typeof parent !== 'string' || typeof name !== 'string' || (kind !== 'file' && kind !== 'dir')) {
        sendJson(res, 422, { error: 'expected { parent, name, kind: "file" | "dir" }' })
        return
      }
      // The name becomes a single path component — reject anything that
      // could climb out of the fenced parent (V0's createFolder rule).
      const trimmed = name.trim()
      if (trimmed === '' || trimmed === '.' || trimmed === '..'
        || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
        sendJson(res, 422, { error: 'invalid name' })
        return
      }
      const target = await viewFencedPath(parent)
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      if (!(await stat(target)).isDirectory()) {
        sendJson(res, 422, { error: 'parent is not a directory' })
        return
      }
      const created = `${target}${sep}${trimmed}`
      try {
        if (kind === 'dir') await mkdir(created)
        // 'wx' fails on an existing file instead of truncating it.
        else await writeFile(created, '', { flag: 'wx' })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST') {
          sendJson(res, 409, { error: 'already exists' })
          return
        }
        throw error
      }
      sendJson(res, 200, { ok: true, path: created })
    })

    // The catalogue comes from the folder (every package, grouped by
    // subfolder, JJ 15 Sep 2026: "i need subdirectories for the models to
    // use"); the registry says which names a chat can actually run, since it
    // keeps one skill per name and drops a manifest it cannot read.
    register('/idealize/bar/skills', false, async (_req, res) => {
      const host = webCtx as unknown as { get(name: string): unknown }
      const catalogue = host.get('idealizeSkills') as IdealizeSkillsService | undefined
      if (catalogue === undefined) {
        sendJson(res, 200, { groups: [] })
        return
      }
      const registry = host.get('skills') as SkillRegistryLike | undefined
      const invocable = new Set((registry === undefined ? [] : await registry.list())
        .filter(skill => skill.provider === SKILLS_PROVIDER_NAME && skill.invocation.userInvocable)
        .map(skill => skill.name))
      const groups = (await catalogue.catalogue()).map(group => ({
        folder: group.folder,
        skills: group.skills.map(skill => ({ name: skill.name, description: skill.description, invocable: invocable.has(skill.name) })),
      }))
      sendJson(res, 200, { groups })
    })

    // Usage meter (1.1 Stage B): each subscription's limit at the sidebar foot, one notification at 80% and one at the limit.
    const usageMeter = createUsageMeter(dshHome, (notice) => {
      ;(webCtx.get('idealizeBridge') as { buffer: { push(event: { kind: 'notify'; title: string; body: string }): void } } | undefined)
        ?.buffer.push({ kind: 'notify', title: notice.title, body: notice.body })
    })
    webCtx.effect(() => () => { usageMeter.dispose() }, 'idealize-bar: usage meter')

    register('/idealize/bar/usage', false, async (req, res) => {
      const url = new URL(req.url ?? '', 'http://localhost')
      sendJson(res, 200, url.searchParams.get('refresh') === '1' ? await usageMeter.refresh() : usageMeter.state())
    })

    // Cloud Sync: files pulled from a cloud source wait in a holding folder until the person adds them to a project.
    const cloudSync = createCloudSync(dshHome)
    webCtx.effect(() => () => { cloudSync.dispose() }, 'idealize-bar: cloud sync')

    register('/idealize/bar/cloudsync', false, async (_req, res) => {
      sendJson(res, 200, { sources: [await cloudSync.state()] })
    })

    register('/idealize/bar/cloudsync/pull', true, async (req, res) => {
      const ask = pullAsk(JSON.parse(await readBody(req)))
      if ((await cloudSync.state()).running) {
        sendJson(res, 409, { error: 'Google Drive is busy with the last request. Try again in a moment.' })
        return
      }
      // A list takes longer than a request should wait: the pane reads the state until `running` clears.
      void cloudSync.pull(ask).catch(() => undefined)
      sendJson(res, 202, { sources: [await cloudSync.state()] })
    })

    /** A fetch's answer: the copy's path, or the line the person reads. */
    const sendFetched = async (res: ServerResponse, result: FetchResult, extra: Record<string, unknown> = {}): Promise<void> => {
      if (result === undefined) sendJson(res, 404, { error: 'That file is no longer in the list. Refresh it.', sources: [await cloudSync.state()] })
      else if (result === 'busy') sendJson(res, 409, { error: 'Google Drive is busy with the last request. Try again in a moment.' })
      else if ('error' in result) sendJson(res, 502, { error: result.error, sources: [await cloudSync.state()] })
      else sendJson(res, 200, { path: result.path, ...extra, sources: [await cloudSync.state()] })
    }

    // Opening a listed file downloads it first; the request waits for the download.
    register('/idealize/bar/cloudsync/fetch', true, async (req, res) => {
      const id = driveFileId((JSON.parse(await readBody(req)) as { id?: unknown }).id)
      if (id === undefined) {
        sendJson(res, 400, { error: 'Pick a file from the list.' })
        return
      }
      await sendFetched(res, await cloudSync.fetch(id))
    })

    register('/idealize/bar/cloudsync/add', true, async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { id?: unknown; project?: unknown }
      const id = typeof body.id === 'string' && body.id.startsWith('held:') ? body.id : driveFileId(body.id)
      const project = webCtx.workspaceRegistry.list().find(workspace => workspace.path === body.project)
      if (id === undefined || project === undefined) {
        sendJson(res, 400, { error: 'Pick a file and one of your projects.' })
        return
      }
      // A project's documentation folder takes the file when it has one that answers; the project folder otherwise.
      const docs = await webCtx.get('workspaceAliases')?.projectDocumentation(project.path)
      const folder = docs?.accessState === 'ok' ? docs.path : project.path
      await sendFetched(res, await cloudSync.add(id, project.path, folder), { documentation: docs?.accessState === 'ok' })
    })

    register('/idealize/bar/cloudsync/remove', true, async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { id?: unknown }
      if (typeof body.id !== 'string' || !await cloudSync.remove(body.id)) {
        sendJson(res, 404, { error: 'That file is no longer in the list.' })
        return
      }
      sendJson(res, 200, { sources: [await cloudSync.state()] })
    })

    register('/idealize/bar/aliases', false, async (_req, res) => {
      const workspaceRoots = webCtx.workspaceRegistry.list().map(workspace => ({
        name: workspace.title,
        path: workspace.path,
      }))
      const aliases = webCtx.get('workspaceAliases')
      const resolved = aliases === undefined
        ? ALIAS_TABS.map(() => undefined)
        : await Promise.all(ALIAS_TABS.map(name => aliases.resolve(name)))
      const documentation = resolved[ALIAS_TABS.indexOf('documentation')]
      const projectDocs = await Promise.all(workspaceRoots.map(async (project): Promise<ProjectDocsEntry> => {
        const found = await aliases?.projectDocumentation(project.path)
        if (found === undefined) return { project, state: 'unset' }
        return {
          project,
          folder: found.path,
          source: found.source,
          state: found.accessState,
          ...found.reason === undefined ? {} : { reason: found.reason },
        }
      }))
      // "All documentation" is the vault plus every chosen folder outside it.
      const outsideVault = projectDocs.flatMap((entry): RootEntry[] => {
        if (entry.folder === undefined || entry.state !== 'ok' || entry.source !== 'chosen') return []
        if (documentation !== undefined && insideRoots(entry.folder, [documentation.path])) return []
        return [{ name: `${entry.project.name} · ${basename(entry.folder)}`, path: entry.folder }]
      })
      const tabs: AliasTab[] = [
        {
          id: 'project',
          roots: workspaceRoots,
          state: workspaceRoots.length === 0 ? 'unset' : 'ok',
        },
        ...ALIAS_TABS.map((name, index): AliasTab => {
          const alias = resolved[index]
          if (alias === undefined) return { id: name, alias: name, roots: [], state: 'unset' }
          return {
            id: name,
            alias: name,
            // A failed alias keeps its path out of the tree: the tab shows
            // Reconnect instead of a root that cannot be listed.
            roots: alias.accessState === 'ok'
              ? [{ name: basename(alias.path), path: alias.path }, ...name === 'documentation' ? outsideVault : []]
              : [],
            state: alias.accessState,
            ...alias.reason === undefined ? {} : { reason: alias.reason },
          }
        }),
      ]
      sendJson(res, 200, { tabs, projectDocs })
    })

    register('/idealize/bar/files', false, async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const raw = url.searchParams.get('path')
      if (raw === null || raw === '') {
        const roots = webCtx.workspaceRegistry.list().map(workspace => ({
          name: workspace.title,
          path: workspace.path,
        }))
        sendJson(res, 200, { roots })
        return
      }
      const target = await fencedPath(raw)
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside workspace roots' })
        return
      }
      sendJson(res, 200, { path: target, entries: await listEntries(target) })
    })

    register('/idealize/bar/browse', false, async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const raw = url.searchParams.get('path')
      if (raw === null || raw === '') {
        const home = homedir()
        sendJson(res, 200, { root: { name: basename(home), path: home } })
        return
      }
      const target = await viewFencedPath(raw)
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      sendJson(res, 200, { path: target, entries: await listEntries(target) })
    })

    register('/idealize/bar/file', false, async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const raw = url.searchParams.get('path')
      const target = raw === null || raw === '' ? undefined : await viewFencedPath(raw)
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      const info = await stat(target)
      if (!info.isFile()) {
        sendJson(res, 422, { error: 'not a file' })
        return
      }
      const ext = extname(target).toLowerCase()
      const name = basename(target)
      if (IMAGE_MIME[ext] !== undefined) {
        sendJson(res, 200, { name, kind: 'image', size: info.size })
        return
      }
      // Video, sound and PDFs come from the raw route: the envelope only names the kind.
      const viewer = viewerKind(ext)
      if (viewer !== undefined && viewer !== 'page') {
        sendJson(res, 200, { name, kind: viewer, size: info.size })
        return
      }
      if (BINARY_EXT.has(ext) || info.size > 8 * 1024 * 1024) {
        sendJson(res, 200, { name, kind: 'binary', size: info.size })
        return
      }
      const buffer = await readFile(target)
      const slice = buffer.subarray(0, TEXT_CAP_BYTES)
      // NUL bytes in the head mark a binary file the extension lists missed.
      if (slice.includes(0)) {
        sendJson(res, 200, { name, kind: 'binary', size: info.size })
        return
      }
      sendJson(res, 200, {
        name,
        // A page carries its source too, for the viewer's View source.
        kind: viewer ?? 'text',
        size: info.size,
        text: slice.toString('utf8'),
        truncated: buffer.length > TEXT_CAP_BYTES,
      })
    })

    register('/idealize/bar/raw', false, async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const raw = url.searchParams.get('path')
      const target = raw === null || raw === '' ? undefined : await viewFencedPath(raw)
      if (target === undefined) {
        sendJson(res, 403, { error: 'path outside home and workspace roots' })
        return
      }
      const type = rawType(extname(target).toLowerCase())
      if (type === undefined) {
        sendJson(res, 415, { error: 'not a file the viewer shows' })
        return
      }
      const info = await stat(target)
      if (!info.isFile() || (type.capped && info.size > RAW_CAP_BYTES)) {
        sendJson(res, 422, { error: 'not a servable file' })
        return
      }
      // An SVG or an HTML file opened as a page would run its scripts on the
      // app's own address; the type's headers shut that (raw-file.ts).
      await streamRawFile(req, res, { path: target, size: info.size }, type)
    })
  })
}
