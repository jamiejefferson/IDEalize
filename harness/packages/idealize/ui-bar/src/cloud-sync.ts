/**
 * Cloud Sync: files pulled from a cloud source into a holding folder, each of
 * which the person can then add to a project (JJ, 9 Dec 2026).
 *
 * The first source is Google Drive, reached through the Drive connector on the
 * person's own Claude account. The app starts one background Claude Code run
 * that lists a Drive folder and downloads each file. Claude Code saves every
 * download to disk itself, and a hook on the run records where, so the bytes
 * are copied as Drive served them and never pass through the model.
 *
 * The holding folder is temporary: a pull replaces what the last pull left.
 */
import { spawn } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, sep } from 'node:path'

/** The one source this version pulls from. */
export const GOOGLE_DRIVE = 'google-drive'
/** The Drive folder a pull reads until the person names another. */
export const DEFAULT_DRIVE_FOLDER = 'IDEalize inbox'
/** How long one pull may run. */
export const PULL_TIMEOUT_MS = 5 * 60_000
/** The most files one pull downloads. */
export const PULL_LIMIT = 25
/** The largest Drive file a pull downloads, in bytes. */
export const PULL_MAX_BYTES = 20 * 1024 * 1024

const DRIVE_TOOLS = ['mcp__claude_ai_Google_Drive__search_files', 'mcp__claude_ai_Google_Drive__download_file_content']
const INDEX_FILE = 'index.json'

/**
 * Where pulled files wait, so the viewer can be allowed to open them.
 * @param dshHome - the app's data folder.
 * @returns the holding folder's path.
 */
export function cloudHoldingFolder(dshHome: string): string {
  return join(dshHome, 'idealize', 'cloudsync', GOOGLE_DRIVE, 'files')
}

/** One file in the holding folder. */
export interface CloudFile {
  /** The file's name in the holding folder. */
  name: string
  /** Its absolute path there. */
  path: string
  /** The title Drive gives it. */
  title: string
  /** Where it opens in Drive, when Drive said. */
  url?: string
  /** When Drive last saw it change, when Drive said. */
  modified?: string
  size: number
  /** Every place it has been added to since the pull. */
  added: { project: string; path: string }[]
}

/** What the pane shows for the source. */
export interface CloudSourceState {
  id: typeof GOOGLE_DRIVE
  /** The Drive folder the next pull reads. */
  folder: string
  running: boolean
  /** When the last pull finished. */
  pulledAt?: string
  /** Why the last pull brought nothing, in words for the person. */
  error?: string
  files: CloudFile[]
}

interface StoredIndex {
  folder?: string
  pulledAt?: string
  error?: string
  files?: Omit<CloudFile, 'path'>[]
}

/** One hook record: a Drive tool call and what it returned. */
interface Capture {
  tool_name?: string
  tool_response?: unknown
}

/** What one background Claude run reported. */
export interface CourierResult {
  /** The run's last line: `PULLED <n>`, `NOFOLDER`, `NOTOOL`, or anything else on a failure. */
  reply: string
  /** False when Claude Code could not be started at all. */
  started: boolean
}

/** Starts the background run. Tests replace it. */
export type Courier = (options: { prompt: string; captureDir: string; cwd: string; signal: AbortSignal }) => Promise<CourierResult>

/**
 * A Drive folder name as a pull accepts it: one line, at most 120 characters.
 * @param raw - what the person typed.
 * @returns the name, or undefined when it is empty or not one plain line.
 */
export function driveFolderName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const name = raw.trim()
  if (name === '' || name.length > 120 || /[\u0000-\u001f]/u.test(name)) return undefined
  return name
}

/**
 * The instruction the background run follows.
 * @param folder - the Drive folder to read.
 * @returns the prompt.
 */
export function courierPrompt(folder: string): string {
  const quoted = folder.replace(/\\/gu, '\\\\').replace(/'/gu, '\\\'')
  return [
    'You fetch files from Google Drive. Use only the Google Drive tools and write nothing yourself.',
    `1. Call search_files with query: mimeType = 'application/vnd.google-apps.folder' and title = '${quoted}' and trashed = false. Set excludeContentSnippets true.`,
    '   If no folder comes back, reply exactly NOFOLDER and stop. If several come back, use the most recently modified.',
    `2. Call search_files with query: parentId = '<that folder id>' and mimeType != 'application/vnd.google-apps.folder' and trashed = false. Set excludeContentSnippets true, pageSize ${PULL_LIMIT} and orderBy "modifiedTime desc". Read one page only.`,
    `3. For each file, call download_file_content once with its fileId. Skip a file whose fileSize is over ${PULL_MAX_BYTES}.`,
    '   Set exportMimeType to text/markdown for application/vnd.google-apps.document, text/csv for application/vnd.google-apps.spreadsheet and application/pdf for application/vnd.google-apps.presentation. Leave it out for every other type.',
    '4. Reply exactly PULLED <number of files downloaded>.',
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

/** One download a run made, read from its hook records. */
export interface Download {
  id: string
  title: string
  type?: string
  /** Where Claude Code saved the bytes, when it saved them to disk. */
  saved?: string
  /** The bytes themselves, when Drive returned them inline. */
  inline?: Buffer
  url?: string
  modified?: string
}

/**
 * The downloads in a run's hook records, in the order they were made, with
 * each file's Drive link and change time from the listing.
 * @param captures - the parsed records.
 * @returns one entry per downloaded file.
 */
export function downloadsIn(captures: readonly Capture[]): Download[] {
  const listed = new Map<string, { url?: string; modified?: string }>()
  const downloads: Download[] = []
  for (const capture of captures) {
    const blocks = textBlocks(capture.tool_response)
    if (capture.tool_name?.endsWith('search_files') === true) {
      for (const block of blocks) {
        const files = parseJson(block)?.files
        if (!Array.isArray(files)) continue
        for (const file of files as Record<string, unknown>[]) {
          if (typeof file.id !== 'string') continue
          listed.set(file.id, {
            ...typeof file.viewUrl === 'string' ? { url: file.viewUrl } : {},
            ...typeof file.modifiedTime === 'string' ? { modified: file.modifiedTime } : {},
          })
        }
      }
      continue
    }
    if (capture.tool_name?.endsWith('download_file_content') !== true) continue
    let saved: string | undefined
    let meta: Record<string, unknown> | undefined
    for (const block of blocks) {
      const match = /Binary content \([^)]*\) saved to (.+)$/u.exec(block.trim())
      if (match?.[1] !== undefined) saved = match[1]
      else meta = parseJson(block) ?? meta
    }
    if (typeof meta?.id !== 'string') continue
    const content = typeof meta.content === 'string' && saved === undefined ? meta.content : undefined
    if (saved === undefined && content === undefined) continue
    downloads.push({
      id: meta.id,
      title: typeof meta.title === 'string' ? meta.title : meta.id,
      ...typeof meta.mimeType === 'string' ? { type: meta.mimeType } : {},
      ...saved === undefined ? {} : { saved },
      ...content === undefined ? {} : { inline: Buffer.from(content, 'base64') },
    })
  }
  return downloads.map(download => ({ ...download, ...listed.get(download.id) }))
}

/** What the routes use. */
export interface CloudSync {
  /** The source as the pane shows it. */
  state(): Promise<CloudSourceState>
  /** Start a pull; resolves once it has finished. A second pull while one runs is refused. */
  pull(folder: string): Promise<CloudSourceState | 'busy'>
  /** Copy one held file into a folder. */
  add(name: string, project: string, folder: string): Promise<{ path: string } | undefined>
  /** Delete one held file. */
  remove(name: string): Promise<boolean>
  /** Stop a pull that is running. */
  dispose(): void
}

/**
 * The words the person reads when a pull brings nothing.
 * @param result - what the run reported.
 * @param folder - the Drive folder it read.
 * @returns the sentence, or undefined when the run pulled files.
 */
export function pullProblem(result: CourierResult, folder: string): string | undefined {
  if (!result.started) return 'Claude Code could not be started. Pulling from Google Drive needs Claude Code installed and signed in.'
  if (result.reply.startsWith('NOLOGIN')) return 'Claude Code is not signed in. Open a Coding chat, sign in to Claude, then pull again.'
  if (result.reply.startsWith('NOTOOL')) return 'Your Claude account has no Google Drive connector. Switch it on in Claude\'s settings under Connectors, then pull again.'
  if (result.reply.startsWith('NOFOLDER')) return `Google Drive has no folder called "${folder}". Create it in Drive or type another folder's name.`
  if (result.reply.startsWith('PULLED')) return undefined
  return 'The pull did not finish. Try again.'
}

/**
 * The Cloud Sync holding folder under one app data folder.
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

  const readIndex = async (): Promise<StoredIndex> =>
    readFile(indexPath, 'utf8').then(text => JSON.parse(text) as StoredIndex, () => ({}))
  const writeIndex = async (index: StoredIndex): Promise<void> => {
    await mkdir(root, { recursive: true })
    await writeFile(indexPath, JSON.stringify(index, null, 2), 'utf8')
  }

  const state = async (): Promise<CloudSourceState> => {
    const index = await readIndex()
    const present = new Set(await readdir(holding).catch(() => [] as string[]))
    return {
      id: GOOGLE_DRIVE,
      folder: index.folder ?? DEFAULT_DRIVE_FOLDER,
      running: running !== undefined,
      ...index.pulledAt === undefined ? {} : { pulledAt: index.pulledAt },
      ...index.error === undefined ? {} : { error: index.error },
      files: (index.files ?? []).filter(file => present.has(file.name)).map(file => ({ ...file, path: join(holding, file.name) })),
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

  const pull = async (folder: string): Promise<CloudSourceState | 'busy'> => {
    if (running !== undefined) return 'busy'
    await run(folder)
    return await state()
  }

  const run = async (folder: string): Promise<void> => {
    const controller = new AbortController()
    running = controller
    const work = join(root, 'run')
    const captureDir = join(work, 'captures')
    const timer = setTimeout(() => { controller.abort() }, PULL_TIMEOUT_MS)
    try {
      await rm(work, { recursive: true, force: true })
      await mkdir(captureDir, { recursive: true })
      await writeIndex({ ...await readIndex(), folder })
      const result = await courier({ prompt: courierPrompt(folder), captureDir, cwd: work, signal: controller.signal })
        .catch((): CourierResult => ({ reply: '', started: true }))
      const names = (await readdir(captureDir).catch(() => [] as string[])).sort()
      const captures: Capture[] = []
      for (const name of names) {
        const parsed = parseJson(await readFile(join(captureDir, name), 'utf8').catch(() => ''))
        if (parsed !== undefined) captures.push(parsed)
      }
      const downloads = downloadsIn(captures)
      const problem = downloads.length > 0 ? undefined : pullProblem(result, folder)
      if (problem !== undefined) {
        // A pull that brought nothing leaves the last pull's files in place.
        await writeIndex({ ...await readIndex(), folder, error: problem })
        return
      }
      await rm(holding, { recursive: true, force: true })
      await mkdir(holding, { recursive: true })
      const taken = new Set<string>()
      const files: Omit<CloudFile, 'path'>[] = []
      for (const download of downloads) {
        const source = download.saved === undefined ? undefined : await savedByClaude(download.saved)
        if (source === undefined && download.inline === undefined) continue
        const extension = source === undefined ? EXTENSION_BY_TYPE[download.type ?? ''] ?? '' : extname(source)
        const name = holdingName(download.title, extension, taken)
        const target = join(holding, name)
        if (source !== undefined) await copyFile(source, target)
        else await writeFile(target, download.inline as Buffer)
        files.push({
          name,
          title: download.title,
          ...download.url === undefined ? {} : { url: download.url },
          ...download.modified === undefined ? {} : { modified: download.modified },
          size: (await stat(target)).size,
          added: [],
        })
      }
      await writeIndex({
        folder,
        pulledAt: new Date().toISOString(),
        ...files.length === 0 ? { error: `"${folder}" holds no files to pull.` } : {},
        files,
      })
      return
    } finally {
      clearTimeout(timer)
      await rm(work, { recursive: true, force: true }).catch(() => undefined)
      running = undefined
    }
  }

  const held = async (name: string): Promise<string | undefined> => {
    if (name !== basename(name) || name === '' || name.startsWith('.')) return undefined
    const index = await readIndex()
    if (index.files?.some(file => file.name === name) !== true) return undefined
    const path = join(holding, name)
    return await stat(path).then(found => found.isFile(), () => false) ? path : undefined
  }

  const add = async (name: string, project: string, folder: string): Promise<{ path: string } | undefined> => {
    const source = await held(name)
    if (source === undefined) return undefined
    const extension = extname(name)
    const stem = extension === '' ? name : name.slice(0, -extension.length)
    let target = join(folder, name)
    for (let n = 2; await stat(target).then(() => true, () => false); n += 1) target = join(folder, `${stem} ${n}${extension}`)
    await copyFile(source, target)
    const index = await readIndex()
    await writeIndex({
      ...index,
      files: (index.files ?? []).map(file => file.name === name ? { ...file, added: [...file.added, { project, path: target }] } : file),
    })
    return { path: target }
  }

  const remove = async (name: string): Promise<boolean> => {
    const path = await held(name)
    if (path === undefined) return false
    await rm(path, { force: true })
    const index = await readIndex()
    await writeIndex({ ...index, files: (index.files ?? []).filter(file => file.name !== name) })
    return true
  }

  return { state, pull, add, remove, dispose: () => { running?.abort() } }
}
