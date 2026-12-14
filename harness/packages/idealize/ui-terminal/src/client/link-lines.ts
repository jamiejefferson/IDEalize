/**
 * What the links in a terminal read: the printed line under the pointer, as
 * text with the cell each character came from.
 *
 * A long address or path reaches the grid broken in one of two ways. The
 * terminal wraps a row itself and marks the next one as its continuation. A
 * full-screen agent (Claude Code) breaks its text before printing, so the
 * rows arrive as separate lines with an indent, and nothing marks them. The
 * second kind is recognised by where the row ends: at the right edge, or too
 * close to it for the next row's first word to have fitted.
 */
import type { IBuffer } from '@xterm/xterm'

/** The grid face the links read (a slice of xterm's `Terminal`). */
export interface LinkGrid {
  readonly buffer: { readonly active: IBuffer }
  readonly cols: number
  hasSelection(): boolean
}

/** A line's text and, per UTF-16 unit, the 0-based cell it came from. */
export interface PrintedLine {
  text: string
  cells: { x: number; y: number }[]
}

/** How far from the right edge an agent's own line breaking may stop. */
const EDGE = 4

/** The most rows read either side of the pointer's: one address is never longer, and a minified file can be. */
const REACH = 12

/** One row: its text up to the last printed cell, and where its first word sits. */
interface Row extends PrintedLine {
  wrapped: boolean
  /** The cell after the last printed one. */
  end: number
  /** Code units of indent before the first printed character. */
  indent: number
  /** The first word. */
  word: string
}

function readRow(buffer: IBuffer, y: number, cols: number): Row | undefined {
  const line = buffer.getLine(y)
  if (line === undefined) return undefined
  let text = ''
  const cells: Row['cells'] = []
  for (let x = 0; x < Math.min(cols, line.length); x += 1) {
    const cell = line.getCell(x)
    // The second half of a wide glyph has width 0 and no text of its own.
    if (cell === undefined || cell.getWidth() === 0) continue
    const chars = cell.getChars() === '' ? ' ' : cell.getChars()
    text += chars
    for (let unit = 0; unit < chars.length; unit += 1) cells.push({ x, y })
  }
  const indent = text.length - text.trimStart().length
  const last = cells[text.trimEnd().length - 1]
  return {
    text,
    cells,
    wrapped: line.isWrapped,
    end: last === undefined ? 0 : last.x + 1,
    indent,
    word: text.slice(indent).split(/\s/, 1).join(''),
  }
}

/** A word that opens a list item, a tool row or a bordered one: its row starts afresh. */
const STARTS_AFRESH = /^(?:[^\w\s/~.#?&=%@+]|\+|\d+[.)])$|^[│|⎿⏺●❯]/

/** How two neighbouring rows join: not at all, as the terminal's own wrap, mid-word, or at a space. */
type Joint = 'none' | 'wrap' | 'edge' | 'space'

function jointOf(above: Row, below: Row, cols: number): Joint {
  if (below.wrapped) return 'wrap'
  if (above.end === 0 || below.end === 0 || STARTS_AFRESH.test(below.word)) return 'none'
  if (above.end >= cols - EDGE) return /^https?:/i.test(below.word) ? 'space' : 'edge'
  return above.end + 1 + below.word.length > cols - EDGE ? 'space' : 'none'
}

/**
 * Read the line holding buffer row `y`. A row that ends at the right edge may
 * have been broken mid-word or at a space, so it has two readings; a caller
 * tries both.
 * @param grid - the terminal whose output is read.
 * @param y - 0-based buffer row.
 * @returns the readings, mid-word first; one when they agree.
 */
export function printedLines(grid: LinkGrid, y: number): PrintedLine[] {
  const read = (row: number): Row | undefined => readRow(grid.buffer.active, row, grid.cols)
  const here = read(y)
  if (here === undefined) return []
  const rows = [here]
  const joints: Joint[] = []
  let top = here
  let bottom = here
  for (let row = y - 1; row >= Math.max(0, y - REACH); row -= 1) {
    const above = read(row)
    if (above === undefined) break
    const joint = jointOf(above, top, grid.cols)
    if (joint === 'none') break
    rows.unshift(above)
    joints.unshift(joint)
    top = above
  }
  for (let row = y + 1; row <= y + REACH; row += 1) {
    const below = read(row)
    if (below === undefined) break
    const joint = jointOf(bottom, below, grid.cols)
    if (joint === 'none') break
    rows.push(below)
    joints.push(joint)
    bottom = below
  }
  const reading = (edge: '' | ' '): PrintedLine => {
    const line: PrintedLine = { text: '', cells: [] }
    for (const [index, row] of rows.entries()) {
      const before = joints[index - 1]
      const after = joints[index]
      const from = before === undefined || before === 'wrap' ? 0 : row.indent
      const to = after === 'edge' || after === 'space' ? row.text.trimEnd().length : row.text.length
      line.text += row.text.slice(from, to)
      line.cells.push(...row.cells.slice(from, to))
      if (after === 'space' || (after === 'edge' && edge === ' ')) {
        line.text += ' '
        // The space stands where the row ended; no link starts or ends on it.
        line.cells.push(...row.cells.slice(to - 1, to))
      }
    }
    return line
  }
  return joints.includes('edge') ? [reading(''), reading(' ')] : [reading('')]
}

/** The cells one link covers on one row, 1-based and inclusive, as xterm counts them. */
export interface RowSpan { start: number; end: number }

/**
 * The part of a piece of a line that sits on one row. Each row of a broken
 * link is a link of its own, so the indent between them is never underlined.
 * @param line - the line the piece was found in.
 * @param from - the piece's first code unit.
 * @param to - the code unit after its last.
 * @param y - 0-based buffer row.
 * @returns the cells, or undefined when the piece is not on that row.
 */
export function spanOnRow(line: PrintedLine, from: number, to: number, y: number): RowSpan | undefined {
  const on = line.cells.slice(from, to).filter(cell => cell.y === y).map(cell => cell.x + 1)
  return on.length === 0 ? undefined : { start: Math.min(...on), end: Math.max(...on) }
}

/**
 * Whether a mouse release on a link opens it: a plain click does, a context
 * click and the end of a drag-selection do not (xterm reports every button).
 * @param event - the release.
 * @param grid - the terminal it landed on.
 * @param grid.hasSelection - whether text is selected.
 * @returns true to open the link.
 */
export function opensLink(event: MouseEvent, grid: { hasSelection(): boolean }): boolean {
  return event.button === 0 && !event.ctrlKey && !grid.hasSelection()
}
