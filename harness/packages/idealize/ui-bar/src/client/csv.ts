/**
 * The viewer's CSV reader: enough of RFC 4180 to show a spreadsheet export as
 * a table. A quoted field may hold commas, line breaks and doubled quotes;
 * rows end at LF, CRLF or a lone CR.
 */

/** The most rows the viewer's table shows; past it the reader stops. */
export const CSV_ROW_CAP = 1000

/** What the reader made of the text. */
export interface CsvTable {
  /** The rows read, each a list of its fields; the first is the header row. */
  rows: string[][]
  /** Whether the text held more rows than the cap let through. */
  capped: boolean
}

/**
 * Read CSV text into rows of fields.
 * @param text - the file's text.
 * @param maxRows - the most rows to read.
 * @returns the rows, and whether the text held more of them than `maxRows`.
 */
export function parseCsv(text: string, maxRows: number = CSV_ROW_CAP): CsvTable {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  /** Whether the current row holds anything yet: an empty last line is not a row. */
  let started = false
  // A byte-order mark from a spreadsheet export is not part of the first heading.
  let index = text.startsWith('\uFEFF') ? 1 : 0
  for (; index < text.length; index++) {
    const char = text.charAt(index)
    if (quoted) {
      if (char !== '"') field += char
      else if (text.charAt(index + 1) === '"') {
        field += '"'
        index++
      } else quoted = false
      continue
    }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && text.charAt(index + 1) === '\n') index++
      if (started) rows.push([...row, field])
      row = []
      field = ''
      started = false
      continue
    }
    // A row that begins past the cap means there was more to show.
    if (rows.length >= maxRows) return { rows, capped: true }
    started = true
    if (char === '"' && field === '') quoted = true
    else if (char === ',') {
      row.push(field)
      field = ''
    } else field += char
  }
  if (started) rows.push([...row, field])
  return { rows, capped: false }
}
