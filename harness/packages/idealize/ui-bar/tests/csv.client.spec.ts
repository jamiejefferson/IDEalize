// The viewer's CSV reader: quoted fields, embedded commas and line breaks,
// CRLF, and the row cap.
import { describe, expect, it } from 'vitest'
import { CSV_ROW_CAP, parseCsv } from '../src/client/csv.ts'

describe('parseCsv', () => {
  it('reads plain rows, with or without a last line break', () => {
    expect(parseCsv('name,age\nAda,36\nGrace,45')).toEqual({ rows: [['name', 'age'], ['Ada', '36'], ['Grace', '45']], capped: false })
    expect(parseCsv('name,age\nAda,36\n').rows).toEqual([['name', 'age'], ['Ada', '36']])
    expect(parseCsv('')).toEqual({ rows: [], capped: false })
  })

  it('ends rows at CRLF and at a lone CR, and passes over blank lines', () => {
    expect(parseCsv('a,b\r\n1,2\r\n').rows).toEqual([['a', 'b'], ['1', '2']])
    expect(parseCsv('a,b\r1,2').rows).toEqual([['a', 'b'], ['1', '2']])
    expect(parseCsv('a\n\n\nb\n').rows).toEqual([['a'], ['b']])
  })

  it('keeps commas, line breaks and doubled quotes inside a quoted field', () => {
    expect(parseCsv('name,note\n"Lovelace, Ada","first\r\nprogrammer"\n').rows)
      .toEqual([['name', 'note'], ['Lovelace, Ada', 'first\r\nprogrammer']])
    expect(parseCsv('"she said ""hello""",x').rows).toEqual([['she said "hello"', 'x']])
    // A quote that does not open the field is an ordinary character.
    expect(parseCsv('5" nail,"a"b').rows).toEqual([['5" nail', 'ab']])
  })

  it('keeps empty fields, quoted or bare', () => {
    expect(parseCsv('a,,c\n,,\n""\n').rows).toEqual([['a', '', 'c'], ['', '', ''], ['']])
    // A quoted field left open runs to the end of the text.
    expect(parseCsv('a,"open\nstill').rows).toEqual([['a', 'open\nstill']])
  })

  it('drops the byte-order mark a spreadsheet export starts with', () => {
    expect(parseCsv('\uFEFFname\nAda').rows).toEqual([['name'], ['Ada']])
  })

  it('stops at the row cap and says there was more', () => {
    expect(parseCsv('a\nb\nc\n', 2)).toEqual({ rows: [['a'], ['b']], capped: true })
    // Exactly the cap, with or without a trailing line break, is everything.
    expect(parseCsv('a\nb\n', 2)).toEqual({ rows: [['a'], ['b']], capped: false })
    expect(parseCsv('a\nb', 2)).toEqual({ rows: [['a'], ['b']], capped: false })
    const big = parseCsv(Array.from({ length: CSV_ROW_CAP + 5 }, (_, line) => `row ${String(line)}`).join('\n'))
    expect(big.rows).toHaveLength(CSV_ROW_CAP)
    expect(big.capped).toBe(true)
  })
})
