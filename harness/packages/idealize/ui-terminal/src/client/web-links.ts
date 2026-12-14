/**
 * Web addresses in a terminal open in the person's browser on one click, in
 * both forms they arrive in.
 *
 * Marked links (OSC 8 hyperlinks) are what Claude Code prints in its prose. Without a handler, xterm asks a question in a
 * dialog, opens a blank window and then points it at the address; the desktop
 * window refuses a blank window, so the link went nowhere (feedback 603feed9,
 * 10 Dec 2026).
 *
 * A link's printed words can say anything, so hovering shows the address it
 * really opens, in place of the dialog's warning.
 *
 * Plain addresses are everything else: a command's output, an address in code
 * text, any agent that marks nothing. {@link plainWebLinks} finds them in the
 * printed line (JJ, 14 Dec 2026: "outputs that include a file or web address
 * don't allow a click").
 */
import type { ILink, ILinkHandler, ILinkProvider } from '@xterm/xterm'
import { opensLink, printedLines, spanOnRow, type LinkGrid, type PrintedLine } from './link-lines.ts'

/** The grid face the handler reads (a slice of xterm's `Terminal`). */
export interface WebLinkGrid {
  readonly element: HTMLElement | undefined
  hasSelection(): boolean
}

/**
 * The address a printed link opens, or undefined for one that must not open:
 * anything but a web page, and the app's own address, whose windows carry the
 * app's sign-in and are never an agent's to open.
 * @param printed - the address as the output spells it.
 * @param appOrigin - the origin the app's own pages are served from.
 * @returns the normalised address.
 */
export function webLinkAddress(printed: string, appOrigin: string): string | undefined {
  let target: URL
  try {
    target = new URL(printed)
  } catch {
    return undefined
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return undefined
  return target.origin === appOrigin ? undefined : target.href
}

function openWebAddress(printed: string): void {
  const address = webLinkAddress(printed, window.location.origin)
  // The desktop window hands a web address to the system browser.
  if (address !== undefined) window.open(address, '_blank', 'noopener,noreferrer')
}

/**
 * The link handler over one grid.
 * @param grid - reads the terminal at the time of the click.
 * @returns the handler for xterm's `linkHandler` option.
 */
export function webLinks(grid: () => WebLinkGrid): ILinkHandler {
  return {
    activate: (event, printed) => {
      if (opensLink(event, grid())) openWebAddress(printed)
    },
    hover: (_event, printed) => {
      const address = webLinkAddress(printed, window.location.origin)
      if (address !== undefined) grid().element?.setAttribute('title', address)
    },
    leave: () => { grid().element?.removeAttribute('title') },
  }
}

/** The characters an address is printed with: everything but spaces, quotes, brackets that enclose it, and drawn borders. */
const REST = String.raw`[^\s<>"\`{}|\\^\u2018-\u201F\u2500-\u259F]*`

/** An address that says it is one. */
export const SCHEME_ADDRESS = new RegExp(String.raw`(?<![\w+])https?:\/\/${REST}`, 'gi')

/**
 * An address printed without its scheme: `www.`, a dev server on this Mac, or
 * a domain under an ending that file names and code rarely share. `.app` needs
 * two names before it (`site.vercel.app`), because a Mac program is `Name.app`,
 * and `com.` starts a program's identifier.
 */
const BARE_ADDRESS = new RegExp(
  String.raw`(?<![\w@./:\-])(?:www(?:\.[\w-]+){2,}|(?:localhost|127\.0\.0\.1)(?=:\d)`
  + String.raw`|(?!com\.)(?:(?:[a-z0-9-]+\.)+(?:com|org|net|io|ai|dev|co\.uk)|(?:[a-z0-9-]+\.){2,}app))`
  + String.raw`(?![\w@-]|\.\w)(?::\d{2,5}(?!\d))?(?:[\/?#]${REST})?`,
  'gi',
)

/**
 * An address without what the sentence put after it: closing punctuation, and
 * a closing bracket that nothing in the address opens.
 * @param printed - the run of address characters.
 * @returns the address.
 */
export function trimAddress(printed: string): string {
  let address = printed
  for (;;) {
    const last = address.at(-1)
    if (last === undefined) return address
    const opening = last === ')' ? '(' : last === ']' ? '[' : undefined
    const loose = opening === undefined
      ? '.,;:!?\'*…'.includes(last)
      : address.split(last).length > address.split(opening).length
    if (!loose) return address
    address = address.slice(0, -1)
  }
}

/** The plain addresses of one line, in order. */
function addressesIn(line: PrintedLine): { from: number; to: number; address: string; line: PrintedLine }[] {
  return [SCHEME_ADDRESS, BARE_ADDRESS].flatMap(pattern => [...line.text.matchAll(pattern)].map((match) => {
    const printed = trimAddress(match[0])
    const address = pattern === SCHEME_ADDRESS
      ? printed
      : `${/^(?:localhost|127\.)/i.test(printed) ? 'http' : 'https'}://${printed}`
    return { from: match.index, to: match.index + printed.length, address, line }
  }))
}

/** What tells the rest of a broken address from the next word of a sentence. */
const ADDRESS_LIKE = /[/?=&%#.\d]|\w[-_]\w/

/**
 * Links the plain addresses of one row. A row that ends at the right edge may
 * have been broken mid-address or between words; the longer reading is taken
 * when what follows looks like the rest of an address.
 * @param grid - the terminal whose output is read.
 * @returns the provider to hand `terminal.registerLinkProvider`.
 */
export function plainWebLinks(grid: LinkGrid & WebLinkGrid): ILinkProvider {
  const handler = webLinks(() => grid)
  return {
    provideLinks(bufferLineNumber, callback) {
      const row = bufferLineNumber - 1
      const [line, spaced] = printedLines(grid, row)
      const apart = spaced === undefined ? [] : addressesIn(spaced)
      const together = line === undefined ? [] : addressesIn(line).map((hit) => {
        // Both readings share the cells they were read from.
        const short = apart.find(other => other.line.cells[other.from] === hit.line.cells[hit.from])
        const rest = short === undefined ? '' : hit.address.slice(short.address.length)
        return short !== undefined && rest !== '' && !ADDRESS_LIKE.test(rest) ? short : hit
      })
      const links: ILink[] = []
      for (const { line: read, from, to, address } of [...together, ...apart]) {
        const span = spanOnRow(read, from, to, row)
        if (span === undefined || webLinkAddress(address, window.location.origin) === undefined) continue
        if (links.some(({ range }) => span.start <= range.end.x && span.end >= range.start.x)) continue
        const range = { start: { x: span.start, y: row + 1 }, end: { x: span.end, y: row + 1 } }
        links.push({
          range,
          text: address,
          activate: (event) => { handler.activate(event, address, range) },
          hover: (event) => { handler.hover?.(event, address, range) },
          leave: (event) => { handler.leave?.(event, address, range) },
        })
      }
      callback(links.length === 0 ? undefined : links)
    },
  }
}
