/**
 * Files named in a terminal chat's output become links that open in the app
 * (JJ, 30 Sep 2026: "md file links in the chat should open in the file viewer
 * inside idealize"; 14 Dec 2026: "outputs that include a file or web address
 * don't allow a click").
 *
 * Printed text does not say where a file name starts or ends: names hold
 * spaces and brackets, and a sentence runs straight on from them. So this
 * module only proposes candidates and the app's file viewer answers which
 * ones exist. The longest that does is the link, and a word that merely looks
 * like a file name is never one. A relative path resolves against the chat's
 * folder, which is where the agent runs.
 */
import type { ILink, ILinkProvider } from '@xterm/xterm'
import { opensLink, printedLines, spanOnRow, type LinkGrid, type RowSpan } from './link-lines.ts'
import type { LinkRefresh } from './link-refresh.ts'
import { SCHEME_ADDRESS } from './web-links.ts'

/** Opens one file. */
export type FileOpener = () => void

/** The viewer a terminal link opens into (structurally the chat's file viewer). */
export interface TerminalFileViewer {
  /**
   * How each path opens; undefined for one that is not a file the app may show.
   * Absent on a viewer that cannot say, which links nothing.
   */
  openers?(paths: readonly string[]): Promise<readonly (FileOpener | undefined)[]>
}

/** Where a name with an extension can end: before a space, a closing mark or the sentence's own punctuation. */
const NAME_END = /\.(?=\w*[a-z])\w{1,10}(?=$|[\s"'`)\]}>,;:!?*│]|\.(?:\s|$))/gi

/** A path with no extension, which needs a folder to look like a path (`bin/setup`). */
const BARE_PATH = /(?<![^\s"'`([{<=:,])[\w@~.+-]*\/(?:[\w@%+\-.]+\/)*[\w@%+-]+(?![\w@%+\-/]|\.\w)/g

/** Marks a name never holds; the walk back from an extension stops here. */
const NEVER_IN_A_NAME = /["`<>|│─╭╰⎿\0]/

/** Marks a name can start after, and may also hold. */
const CAN_PRECEDE = /[\s'()[\]{}=:,*]/

/** The most spaces a name is read across, and the most characters. */
const SPACES = 6
const LENGTH = 400

/** The most candidates one line proposes; the host route takes no more at once. */
export const MAX_CANDIDATES = 64

/** A piece of a line that may name a file. */
interface Candidate { from: number; to: number; path: string }

/**
 * A printed path, made openable: absolute and `~/` paths as printed, others
 * under the chat's folder. Shell escapes and a `file://` prefix are undone.
 * @param printed - the path as the output spells it.
 * @param cwd - the chat's folder, when known.
 * @returns the path to open, or undefined for a relative path with no folder.
 */
export function terminalFilePath(printed: string, cwd: string | undefined): string | undefined {
  if (/^file:\/\//i.test(printed)) {
    try {
      return decodeURIComponent(new URL(printed).pathname)
    } catch {
      return undefined
    }
  }
  const path = printed.replace(/\\([^\w])/g, '$1')
  if (path.startsWith('/') || path.startsWith('~/')) return path
  if (cwd === undefined || cwd === '') return undefined
  return `${cwd.replace(/\/+$/, '')}/${path.replace(/^\.\//, '')}`
}

/**
 * The pieces of a line that may name a file, for the viewer to check.
 * @param text - the line.
 * @param cwd - the chat's folder, when known.
 * @returns the candidates, at most {@link MAX_CANDIDATES}.
 */
export function fileCandidates(text: string, cwd: string | undefined): Candidate[] {
  const found: Candidate[] = []
  const web = [...text.matchAll(SCHEME_ADDRESS)].map(match => ({ from: match.index, to: match.index + match[0].length }))
  const add = (from: number, to: number): void => {
    // A web address is the web links' own.
    if (web.some(address => from < address.to && to > address.from)) return
    const path = terminalFilePath(text.slice(from, to), cwd)
    if (path !== undefined) found.push({ from, to, path })
  }
  for (const match of text.matchAll(NAME_END)) {
    const to = match.index + match[0].length
    let spaces = 0
    for (let from = match.index; from >= Math.max(0, to - LENGTH); from -= 1) {
      const before = text[from - 1]
      const edge = before === undefined || NEVER_IN_A_NAME.test(before)
      if ((edge || CAN_PRECEDE.test(before)) && text[from] !== ' ') add(from, to)
      if (edge) break
      if (before === ' ' && (spaces += 1) > SPACES) break
    }
  }
  for (const match of text.matchAll(BARE_PATH)) add(match.index, match.index + match[0].length)
  return found.slice(0, MAX_CANDIDATES)
}

/** How long an answer stands before the next hover checks it again in the background. */
const FRESH_MS = 2000

/** The most answers kept; a long session names more files than anyone points at twice. */
const KEPT = 2000

/**
 * The viewer's answers, remembered. xterm asks again every time the hovered
 * row is redrawn, which a working agent does several times a second; an
 * answer that came late each time would leave the link off at the moment of
 * the click. A known path therefore answers at once and is refreshed behind.
 * @param viewer - reads the viewer at the time of the hover.
 * @returns a lookup that calls back with the openers, at once when all are known.
 */
function rememberedOpeners(
  viewer: () => TerminalFileViewer | undefined,
): (paths: readonly string[], done: (openerOf: (path: string) => FileOpener | undefined, late: boolean) => void) => void {
  let asked: TerminalFileViewer | undefined
  const known = new Map<string, { opener: FileOpener | undefined; at: number }>()
  return (paths, done) => {
    const source = viewer()
    if (source !== asked || known.size > KEPT) known.clear()
    asked = source
    const read = (path: string): FileOpener | undefined => known.get(path)?.opener
    const now = Date.now()
    const due = paths.filter(path => now - (known.get(path)?.at ?? 0) > FRESH_MS)
    const late = paths.some(path => !known.has(path))
    // Marked as asked before the answer lands, so a redraw meanwhile asks nothing twice.
    for (const path of due) {
      const entry = known.get(path)
      if (entry !== undefined) entry.at = now
    }
    const answer = source?.openers === undefined || due.length === 0
      ? undefined
      // A host that cannot answer links nothing for now; the next hover past the limit asks again.
      : source.openers(due).catch(() => []).then((openers: readonly (FileOpener | undefined)[]) => {
        if (asked !== source) return
        for (const [index, path] of due.entries()) known.set(path, { opener: openers[index], at: Date.now() })
      })
    if (late && answer !== undefined) void answer.then(() => { done(read, true) })
    else done(read, false)
  }
}

/**
 * The link provider over one grid.
 * @param grid - the terminal whose output is read.
 * @param cwd - reads the chat's folder at the time of the hover.
 * @param viewer - reads the viewer at the time of the hover; undefined links nothing.
 * @param refresh - looks again under the pointer, which may have stopped before a late answer.
 * @returns the provider to hand `terminal.registerLinkProvider`.
 */
export function fileLinks(
  grid: LinkGrid,
  cwd: () => string | undefined,
  viewer: () => TerminalFileViewer | undefined,
  refresh: Pick<LinkRefresh, 'passing' | 'refresh'>,
): ILinkProvider {
  const openers = rememberedOpeners(viewer)
  let request = 0
  return {
    provideLinks(bufferLineNumber, callback) {
      if (refresh.passing()) {
        callback(undefined)
        return
      }
      request += 1
      const asked = request
      const row = bufferLineNumber - 1
      const candidates = printedLines(grid, row).flatMap(line =>
        fileCandidates(line.text, cwd()).flatMap((candidate) => {
          const span = spanOnRow(line, candidate.from, candidate.to, row)
          return span === undefined ? [] : [{ ...candidate, span, text: line.text.slice(candidate.from, candidate.to) }]
        }))
      if (candidates.length === 0) {
        callback(undefined)
        return
      }
      const paths = [...new Set(candidates.map(candidate => candidate.path))].slice(0, MAX_CANDIDATES)
      openers(paths, (openerOf, late) => {
        // The pointer has moved to another row: xterm would file this answer under that one.
        if (asked !== request) return
        const taken: RowSpan[] = []
        const links: ILink[] = []
        for (const { path, span, text } of candidates.sort((a, b) => (b.to - b.from) - (a.to - a.from))) {
          if (openerOf(path) === undefined || taken.some(other => span.start <= other.end && span.end >= other.start)) continue
          taken.push(span)
          links.push({
            range: { start: { x: span.start, y: row + 1 }, end: { x: span.end, y: row + 1 } },
            text,
            activate: (event) => { if (opensLink(event, grid)) openerOf(path)?.() },
          })
        }
        callback(links.length === 0 ? undefined : links)
        if (late) refresh.refresh()
      })
    },
  }
}
