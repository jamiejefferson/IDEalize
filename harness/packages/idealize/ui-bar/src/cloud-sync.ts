/**
 * Cloud Sync: the person's latest Google Drive files, each of which can be
 * opened or added to a project (JJ, 9 Dec 2026). JJ, 14 Dec 2026: a pull asks
 * for "the last 10 files from Google Docs", with the number and the place the
 * person's choice and no folder to create first.
 *
 * Drive is reached through the Drive connector on the person's own Claude
 * account. A pull starts one background Claude Code run that lists those
 * files. A file comes down only when the person opens it or adds it, in a
 * second run that downloads that one file: one download takes about as long
 * as the whole list. Claude Code saves every download to disk itself, and a
 * hook on the run records where, so the bytes are copied as Drive served them
 * and never pass through the model.
 *
 * The holding folder is temporary: a pull drops the copies of files that have
 * left the list.
 */
import { spawn } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, sep } from 'node:path'

/** The one source this version pulls from. */
export const GOOGLE_DRIVE = 'google-drive'
/** How long one run may take. */
export const PULL_TIMEOUT_MS = 5 * 60_000
/** How many files a pull can be asked for. */
export const PULL_COUNTS = [5, 10, 25, 50] as const
/** The largest Drive file a fetch downloads, in bytes. */
export const PULL_MAX_BYTES = 20 * 1024 * 1024

const DRIVE_TOOLS = ['mcp__claude_ai_Google_Drive__search_files', 'mcp__claude_ai_Google_Drive__download_file_content']
const INDEX_FILE = 'index.json'
const GOOGLE_TYPE = 'application/vnd.google-apps.'

/** Google's own formats leave Drive as files a project can open. */
const EXPORT_TYPE: Record<string, string> = {
  [`${GOOGLE_TYPE}document`]: 'text/markdown',
  [`${GOOGLE_TYPE}spreadsheet`]: 'text/csv',
  [`${GOOGLE_TYPE}presentation`]: 'application/pdf',
  [`${GOOGLE_TYPE}drawing`]: 'application/pdf',
}

/**
 * Whether a Drive item can come down as a file: folders, shortcuts, forms and
 * Google's other formats without an export cannot.
 * @param type - the item's MIME type.
 * @returns true when a fetch can download it.
 */
export function fetchable(type: string | undefined): boolean {
  return type === undefined || !type.startsWith(GOOGLE_TYPE) || EXPORT_TYPE[type] !== undefined
}

/** The types each place holds: Google's own format and the Office files that open in the same app. Drive holds them all. */
const PLACE_TYPES = {
  drive: [],
  docs: [`${GOOGLE_TYPE}document`, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/msword'],
  sheets: [`${GOOGLE_TYPE}spreadsheet`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-excel', 'text/csv'],
  slides: [`${GOOGLE_TYPE}presentation`, 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.ms-powerpoint'],
} as const satisfies Record<string, readonly string[]>

/** Where a pull looks. */
export type PullPlace = keyof typeof PLACE_TYPES

const PLACE_NAME: Record<PullPlace, string> = { drive: 'Google Drive', docs: 'Google Docs', sheets: 'Google Sheets', slides: 'Google Slides' }

/** What a pull asks for: the last `count` files from `from`. */
export interface PullAsk { count: number; from: PullPlace }

/** What the pane asks for until the person chooses (JJ's own example). */
export const DEFAULT_ASK: PullAsk = { count: 10, from: 'docs' }

/**
 * What the pane asked for, each half replaced by its default when it is not one on offer.
 * @param raw - the request's body, or the stored choice.
 * @returns the count and the place.
 */
export function pullAsk(raw: unknown): PullAsk {
  const { count, from } = (typeof raw === 'object' && raw !== null ? raw : {}) as { count?: unknown; from?: unknown }
  return {
    count: PULL_COUNTS.find(offered => offered === count) ?? DEFAULT_ASK.count,
    from: typeof from === 'string' && Object.hasOwn(PLACE_TYPES, from) ? from as PullPlace : DEFAULT_ASK.from,
  }
}

/**
 * The Drive search for one place.
 * @param from - the place.
 * @returns the query, in the connector's own syntax.
 */
export function placeQuery(from: PullPlace): string {
  const types: readonly string[] = PLACE_TYPES[from]
  return types.length === 0
    ? ['folder', 'shortcut', 'form'].map(kind => `mimeType != '${GOOGLE_TYPE}${kind}'`).join(' and ')
    : types.map(type => `mimeType = '${type}'`).join(' or ')
}

/**
 * Where pulled files wait, so the viewer can be allowed to open them.
 * @param dshHome - the app's data folder.
 * @returns the holding folder's path.
 */
export function cloudHoldingFolder(dshHome: string): string {
  return join(dshHome, 'idealize', 'cloudsync', GOOGLE_DRIVE, 'files')
}

/** One Drive file in the list, fetched or not. */
export interface CloudFile {
  /** Drive's id for it. */
  id: string
  /** The title Drive gives it. */
  title: string
  /** Its MIME type in Drive. */
  type?: string
  /** Where it opens in Drive, when Drive said. */
  url?: string
  /** When Drive last saw it change, when Drive said. */
  modified?: string
  /** Its size in bytes: the fetched copy's, or Drive's for a file not in Google's own formats. */
  size?: number
  /** The fetched copy's name in the holding folder, once fetched. */
  name?: string
  /** The fetched copy's absolute path, once fetched. */
  path?: string
  /** Every place it has been added to since the pull. */
  added: { project: string; path: string }[]
}

/** What the pane shows for the source. */
export interface CloudSourceState {
  id: typeof GOOGLE_DRIVE
  /** True while a list or a fetch runs. */
  running: boolean
  /** The Drive id of the file being fetched, while one is. */
  fetching?: string
  /** What the last pull asked for, or what the first one will. */
  ask: PullAsk
  /** When the last list arrived. */
  pulledAt?: string
  /** Why the last pull brought nothing, in words for the person. */
  error?: string
  files: CloudFile[]
}

interface StoredIndex {
  ask?: PullAsk
  pulledAt?: string
  error?: string
  files?: (Omit<CloudFile, 'path' | 'id'> & { id?: string })[]
}

/** One hook record: a Drive tool call and what it returned. */
interface Capture {
  tool_name?: string
  tool_response?: unknown
}

/** What one background Claude run reported. */
export interface CourierResult {
  /** The run's last line: `LISTED`, `FETCHED`, `NOTOOL`, `NOLOGIN`, or anything else on a failure. */
  reply: string
  /** False when Claude Code could not be started at all. */
  started: boolean
}

/** Starts the background run. Tests replace it. */
export type Courier = (options: { prompt: string; captureDir: string; cwd: string; signal: AbortSignal }) => Promise<CourierResult>

/**
 * A Drive file id as a fetch accepts it.
 * @param raw - what the pane sent.
 * @returns the id, or undefined when it is not one.
 */
export function driveFileId(raw: unknown): string | undefined {
  return typeof raw === 'string' && /^[\w-]{1,200}$/u.test(raw) ? raw : undefined
}

/**
 * The instruction for a run that lists the person's latest files from one place.
 * @param ask - how many, and from where.
 * @returns the prompt.
 */
export function listPrompt(ask: PullAsk): string {
  return [
    'You list Google Drive files. Use only the Google Drive tools and write nothing yourself.',
    // Drive has a few rarer formats a file cannot be made of: the spare rows cover for them.
    `1. Call search_files once with orderBy "modifiedTime desc", pageSize ${ask.count + 10}, excludeContentSnippets true and exactly this query:`,
    placeQuery(ask.from),
    'Read one page only.',
    '2. Reply exactly LISTED.',
    'If you have no Google Drive tools, reply exactly NOTOOL.',
  ].join('\n')
}

/**
 * The instruction for a run that downloads one Drive file.
 * @param id - the file's Drive id, already checked by `driveFileId`.
 * @param type - its MIME type in Drive.
 * @returns the prompt.
 */
export function fetchPrompt(id: string, type: string | undefined): string {
  const exportType = type === undefined ? undefined : EXPORT_TYPE[type]
  return [
    'You fetch one Google Drive file. Use only the Google Drive tools and write nothing yourself.',
    `1. Call download_file_content once with fileId ${id}${exportType === undefined ? '' : ` and exportMimeType ${exportType}`}.`,
    '2. Reply exactly FETCHED.',
    'If you have no Google Drive tools, reply exactly NOTOOL.',
  ].join('\n')
}

/**
 * The settings a run starts with: one hook that records every Drive tool result.
 * @param captureDir - where the records go.
 * @returns the settings as JSON.
 */
export function courierSettings(captureDir: string): string {
  const target = `'${captureDir.replace(/'/gu, '\'\\\'\'')}'`
  return JSON.stringify({
    hooks: {
      PostToolUse: [{
        matcher: 'mcp__claude_ai_Google_Drive__.*',
        hooks: [{ type: 'command', command: `cat > ${target}/"$(date +%s)-$$-$RANDOM.json"` }],
      }],
    },
  })
}

/** Starts Claude Code through the person's login shell, which is where its command is found. */
export const claudeCourier: Courier = ({ prompt, captureDir, cwd, signal }) => new Promise((resolve) => {
  if (process.platform === 'win32') { resolve({ reply: '', started: false }); return }
  const args = [
    '-p', prompt, '--model', 'haiku', '--output-format', 'json',
    '--allowedTools', DRIVE_TOOLS.join(','), '--settings', courierSettings(captureDir),
  ]
  // The run must not inherit a chat's own Claude Code session markers.
  const env: NodeJS.ProcessEnv = { ...process.env, MAX_MCP_OUTPUT_TOKENS: '200000' }
  delete env.CLAUDECODE
  delete env.CLAUDE_CODE_ENTRYPOINT
  // A login shell that also reads its rc file, the way the app's own CLI check asks: that is where PATH gains Claude Code.
  const shell = process.env.SHELL ?? '/bin/zsh'
  const child = spawn(shell, [shell.endsWith('/sh') ? '-lc' : '-lic', 'exec claude "$@"', 'claude', ...args], {
    cwd, env, signal, stdio: ['ignore', 'pipe', 'ignore'],
  })
  let out = ''
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
  child.on('error', () => { resolve({ reply: '', started: false }) })
  child.on('close', (code) => {
    let reply = ''
    try {
      // An rc file may print its own lines first: the run's answer is the last line.
      const parsed = JSON.parse(out.trim().split('\n').pop() ?? '') as { result?: unknown; is_error?: unknown }
      if (typeof parsed.result === 'string') reply = parsed.result.trim()
      // Claude Code answers a signed-out run itself, with its own line about logging in.
      if (parsed.is_error === true && /log ?in/iu.test(reply)) reply = 'NOLOGIN'
    } catch {
      // No JSON means Claude Code never ran: the shell could not find it.
    }
    resolve({ reply, started: !(code === 127 || (reply === '' && out.trim() === '')) })
  })
})

const EXTENSION_BY_TYPE: Record<string, string> = {
  'text/markdown': '.md',
  'text/csv': '.csv',
  'text/plain': '.txt',
  'application/pdf': '.pdf',
}

/**
 * A file name safe for the holding folder, unique among the names taken.
 * @param title - the Drive title.
 * @param extension - the extension the downloaded bytes carry, with its dot, or ''.
 * @param taken - names already used; the result is added to it.
 * @returns the name.
 */
export function holdingName(title: string, extension: string, taken: Set<string>): string {
  const clean = title.replace(/[/\\:\u0000-\u001f]/gu, ' ').replace(/\s+/gu, ' ').trim().replace(/^\.+/u, '').slice(0, 120) || 'Untitled'
  const stem = extension !== '' && clean.toLowerCase().endsWith(extension.toLowerCase()) ? clean.slice(0, -extension.length) : clean
  let name = `${stem}${extension}`
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${stem} ${n}${extension}`
  taken.add(name.toLowerCase())
  return name
}

function textBlocks(response: unknown): string[] {
  if (typeof response === 'string') return [response]
  if (!Array.isArray(response)) return []
  return response.flatMap((block: unknown) => {
    const text = (block as { text?: unknown } | null)?.text
    return typeof text === 'string' ? [text] : []
  })
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** One file a list run found. */
export type ListedFile = Pick<CloudFile, 'id' | 'title' | 'type' | 'url' | 'modified' | 'size'>

/**
 * The files in a run's listings, the last changed first, without the items that
 * cannot come down as a file or that belong somewhere else.
 * @param captures - the parsed records.
 * @param ask - how many were asked for, and from where.
 * @returns the files, or undefined when the run listed nothing at all.
 */
export function listedIn(captures: readonly Capture[], ask: PullAsk): ListedFile[] | undefined {
  const types: readonly string[] = PLACE_TYPES[ask.from]
  let found: ListedFile[] | undefined
  const seen = new Set<string>()
  for (const capture of captures) {
    if (capture.tool_name?.endsWith('search_files') !== true) continue
    for (const block of textBlocks(capture.tool_response)) {
      const files = parseJson(block)?.files
      if (!Array.isArray(files)) continue
      found ??= []
      for (const file of files as Record<string, unknown>[]) {
        if (typeof file.id !== 'string' || seen.has(file.id) || file.trashed === true) continue
        const type = typeof file.mimeType === 'string' ? file.mimeType : undefined
        if (!fetchable(type) || (types.length > 0 && !types.includes(type ?? ''))) continue
        seen.add(file.id)
        const size = Number(file.fileSize)
        found.push({
          id: file.id,
          title: typeof file.title === 'string' && file.title.trim() !== '' ? file.title : 'Untitled',
          ...type === undefined ? {} : { type },
          ...typeof file.viewUrl === 'string' ? { url: file.viewUrl } : {},
          ...typeof file.modifiedTime === 'string' ? { modified: file.modifiedTime } : {},
          // Drive's byte count for one of Google's own formats says nothing about the export.
          ...Number.isFinite(size) && type?.startsWith(GOOGLE_TYPE) !== true ? { size } : {},
        })
      }
    }
  }
  return found?.sort((a, b) => (b.modified ?? '').localeCompare(a.modified ?? '')).slice(0, ask.count)
}

/** One download a run made, read from its hook records. */
export interface Download {
  id: string
  type?: string
  /** Where Claude Code saved the bytes, when it saved them to disk. */
  saved?: string
  /** The bytes themselves, when Drive returned them inline. */
  inline?: Buffer
}

/**
 * The downloads in a run's hook records, in the order they were made.
 * @param captures - the parsed records.
 * @returns one entry per downloaded file.
 */
export function downloadsIn(captures: readonly Capture[]): Download[] {
  const downloads: Download[] = []
  for (const capture of captures) {
    if (capture.tool_name?.endsWith('download_file_content') !== true) continue
    let saved: string | undefined
    let meta: Record<string, unknown> | undefined
    for (const block of textBlocks(capture.tool_response)) {
      const match = /Binary content \([^)]*\) saved to (.+)$/u.exec(block.trim())
      if (match?.[1] !== undefined) saved = match[1]
      else meta = parseJson(block) ?? meta
    }
    if (typeof meta?.id !== 'string') continue
    const content = typeof meta.content === 'string' && saved === undefined ? meta.content : undefined
    if (saved === undefined && content === undefined) continue
    downloads.push({
      id: meta.id,
      ...typeof meta.mimeType === 'string' ? { type: meta.mimeType } : {},
      ...saved === undefined ? {} : { saved },
      ...content === undefined ? {} : { inline: Buffer.from(content, 'base64') },
    })
  }
  return downloads
}

/** What a fetch gives back: the copy's path, or why there is none. */
export type FetchResult = { path: string } | { error: string } | 'busy' | undefined

/** What the routes use. */
export interface CloudSync {
  /** The source as the pane shows it. */
  state(): Promise<CloudSourceState>
  /** List the last files from one place; resolves once the list is in. A second run while one runs is refused. */
  pull(ask: PullAsk): Promise<CloudSourceState | 'busy'>
  /** Download one listed file into the holding folder, unless it is there already. Undefined when it is not listed. */
  fetch(id: string): Promise<FetchResult>
  /** Copy one listed file into a folder, fetching it first when needed. */
  add(id: string, project: string, folder: string): Promise<FetchResult>
  /** Take one file off the list and delete its copy. */
  remove(id: string): Promise<boolean>
  /** Stop a run that is going. */
  dispose(): void
}

/**
 * The words the person reads when a run brings nothing.
 * @param result - what the run reported.
 * @returns the sentence.
 */
export function runProblem(result: CourierResult): string {
  if (!result.started) return 'Claude Code could not be started. Google Drive needs Claude Code installed and signed in.'
  if (result.reply.startsWith('NOLOGIN')) return 'Claude Code is not signed in. Open a Coding chat, sign in to Claude, then try again.'
  if (result.reply.startsWith('NOTOOL')) return 'Your Claude account has no Google Drive connector. Switch it on in Claude\'s settings under Connectors, then try again.'
  return 'Google Drive did not answer. Try again.'
}

/**
 * The Cloud Sync list and holding folder under one app data folder.
 * @param dshHome - the app's data folder.
 * @param courier - starts the background run.
 * @param claudeFolder - where Claude Code saves a run's downloads.
 * @returns the service.
 */
export function createCloudSync(dshHome: string, courier: Courier = claudeCourier, claudeFolder: string = join(homedir(), '.claude')): CloudSync {
  const root = join(dshHome, 'idealize', 'cloudsync', GOOGLE_DRIVE)
  const holding = cloudHoldingFolder(dshHome)
  const indexPath = join(root, INDEX_FILE)
  let running: AbortController | undefined
  let fetching: string | undefined
  let asking: PullAsk | undefined

  /** The stored list, each entry with an id: a copy from before the list had ids is known by its name. */
  const readIndex = async (): Promise<Omit<StoredIndex, 'files'> & { files: Omit<CloudFile, 'path'>[] }> => {
    const index = await readFile(indexPath, 'utf8').then(text => JSON.parse(text) as StoredIndex, (): StoredIndex => ({}))
    const files = (index.files ?? []).flatMap((file): Omit<CloudFile, 'path'>[] => {
      const id = file.id ?? (file.name === undefined ? undefined : `held:${file.name}`)
      return id === undefined ? [] : [{ ...file, id, added: Array.isArray(file.added) ? file.added : [] }]
    })
    return { ...index, files }
  }
  const writeIndex = async (index: StoredIndex): Promise<void> => {
    await mkdir(root, { recursive: true })
    await writeFile(indexPath, JSON.stringify(index, null, 2), 'utf8')
  }

  const state = async (): Promise<CloudSourceState> => {
    const index = await readIndex()
    const present = new Set(await readdir(holding).catch(() => [] as string[]))
    return {
      id: GOOGLE_DRIVE,
      running: running !== undefined,
      ask: asking ?? pullAsk(index.ask),
      ...fetching === undefined ? {} : { fetching },
      ...index.pulledAt === undefined ? {} : { pulledAt: index.pulledAt },
      ...index.error === undefined ? {} : { error: index.error },
      files: index.files.map(({ name, ...file }) => name !== undefined && present.has(name)
        ? { ...file, name, path: join(holding, name) }
        : file),
    }
  }

  /** Claude Code saves downloads under the person's own `.claude` folder; nothing else is copied. */
  const savedByClaude = async (path: string): Promise<string | undefined> => {
    try {
      const resolved = await realpath(path)
      const claudeHome = await realpath(claudeFolder)
      return resolved.startsWith(claudeHome + sep) && (await stat(resolved)).isFile() ? resolved : undefined
    } catch {
      return undefined
    }
  }

  /** One background run, its hook records read back once it ends. */
  const runCourier = async (prompt: string): Promise<{ result: CourierResult; captures: Capture[] }> => {
    const controller = new AbortController()
    running = controller
    const work = join(root, 'run')
    const captureDir = join(work, 'captures')
    const timer = setTimeout(() => { controller.abort() }, PULL_TIMEOUT_MS)
    try {
      await rm(work, { recursive: true, force: true })
      await mkdir(captureDir, { recursive: true })
      const result = await courier({ prompt, captureDir, cwd: work, signal: controller.signal })
        .catch((): CourierResult => ({ reply: '', started: true }))
      const captures: Capture[] = []
      for (const name of (await readdir(captureDir).catch(() => [] as string[])).sort()) {
        const parsed = parseJson(await readFile(join(captureDir, name), 'utf8').catch(() => ''))
        if (parsed !== undefined) captures.push(parsed)
      }
      return { result, captures }
    } finally {
      clearTimeout(timer)
      await rm(work, { recursive: true, force: true }).catch(() => undefined)
      running = undefined
    }
  }

  const pull = async (ask: PullAsk): Promise<CloudSourceState | 'busy'> => {
    if (running !== undefined) return 'busy'
    asking = ask
    const { result, captures } = await runCourier(listPrompt(ask)).finally(() => { asking = undefined })
    const listed = listedIn(captures, ask)
    const index = await readIndex()
    if (listed === undefined) {
      // A pull that listed nothing leaves the last list in place.
      await writeIndex({ ...index, ask, error: runProblem(result) })
      return await state()
    }
    // A file still listed keeps its fetched copy and where it went; the rest of the copies go.
    const before = new Map(index.files.map(file => [file.id, file]))
    const files = listed.map((file) => {
      const kept = before.get(file.id)
      return { ...file, ...kept?.name === undefined ? {} : { name: kept.name }, added: kept?.added ?? [] }
    })
    const keep = new Set(files.flatMap(file => file.name === undefined ? [] : [file.name]))
    for (const name of await readdir(holding).catch(() => [] as string[])) {
      if (!keep.has(name)) await rm(join(holding, name), { force: true })
    }
    await writeIndex({
      ask,
      pulledAt: new Date().toISOString(),
      ...files.length === 0 ? { error: `There are no files in your ${PLACE_NAME[ask.from]} to list.` } : {},
      files,
    })
    return await state()
  }

  const fetchFile = async (id: string): Promise<FetchResult> => {
    const listed = (await state()).files.find(file => file.id === id)
    if (listed === undefined) return undefined
    if (listed.path !== undefined) return { path: listed.path }
    if (id.startsWith('held:')) return undefined
    if (listed.size !== undefined && listed.size > PULL_MAX_BYTES) return { error: 'That file is over 20 MB. Open it in Google Drive.' }
    if (running !== undefined) return 'busy'
    fetching = id
    try {
      const { result, captures } = await runCourier(fetchPrompt(id, listed.type))
      const download = downloadsIn(captures).find(entry => entry.id === id)
      const source = download?.saved === undefined ? undefined : await savedByClaude(download.saved)
      if (download === undefined || (source === undefined && download.inline === undefined)) {
        return { error: result.reply.startsWith('FETCHED') ? 'Google Drive did not send that file. Try again.' : runProblem(result) }
      }
      const index = await readIndex()
      const taken = new Set(index.files.flatMap(file => file.name === undefined ? [] : [file.name.toLowerCase()]))
      const extension = source === undefined ? EXTENSION_BY_TYPE[download.type ?? ''] ?? '' : extname(source)
      const name = holdingName(listed.title, extension, taken)
      const target = join(holding, name)
      await mkdir(holding, { recursive: true })
      if (source !== undefined) await copyFile(source, target)
      else await writeFile(target, download.inline as Buffer)
      const size = (await stat(target)).size
      await writeIndex({ ...index, files: index.files.map(file => file.id === id ? { ...file, name, size } : file) })
      return { path: target }
    } finally {
      fetching = undefined
    }
  }

  const add = async (id: string, project: string, folder: string): Promise<FetchResult> => {
    const fetched = await fetchFile(id)
    if (fetched === undefined || fetched === 'busy' || 'error' in fetched) return fetched
    const name = basename(fetched.path)
    const extension = extname(name)
    const stem = extension === '' ? name : name.slice(0, -extension.length)
    let target = join(folder, name)
    for (let n = 2; await stat(target).then(() => true, () => false); n += 1) target = join(folder, `${stem} ${n}${extension}`)
    await copyFile(fetched.path, target)
    const index = await readIndex()
    await writeIndex({
      ...index,
      files: index.files.map(file => file.id === id ? { ...file, added: [...file.added, { project, path: target }] } : file),
    })
    return { path: target }
  }

  const remove = async (id: string): Promise<boolean> => {
    const index = await readIndex()
    const file = index.files.find(entry => entry.id === id)
    if (file === undefined) return false
    if (file.name !== undefined && file.name === basename(file.name) && !file.name.startsWith('.')) {
      await rm(join(holding, file.name), { force: true })
    }
    await writeIndex({ ...index, files: index.files.filter(entry => entry.id !== id) })
    return true
  }

  return { state, pull, fetch: fetchFile, add, remove, dispose: () => { running?.abort() } }
}
