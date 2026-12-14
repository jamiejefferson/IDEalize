// @vitest-environment jsdom
/**
 * Web links printed in a terminal: one click hands the real address to the
 * system browser with no dialog and no blank window, hovering shows it, and
 * nothing but a web page outside the app opens.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IBuffer, IBufferCell, IBufferLine, IBufferRange, ILink } from '@xterm/xterm'
import { plainWebLinks, trimAddress, webLinkAddress, webLinks } from '../src/client/web-links.ts'

const RANGE: IBufferRange = { start: { x: 1, y: 1 }, end: { x: 4, y: 1 } }
const LINK = 'https://example.com/docs?page=2#top'

afterEach(() => { vi.restoreAllMocks() })

describe('web links in a terminal', () => {
  const setup = (selected = false) => {
    const element = document.createElement('div')
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true)
    return { element, open, ask, handler: webLinks(() => ({ element, hasSelection: () => selected })) }
  }

  it('opens the address itself on one click, asking nothing', () => {
    const { handler, open, ask } = setup()
    handler.activate(new MouseEvent('mouseup'), LINK, RANGE)
    // A window opened blank and pointed at the address afterwards is what the desktop app refuses.
    expect(open.mock.calls).toEqual([[LINK, '_blank', 'noopener,noreferrer']])
    expect(ask).not.toHaveBeenCalled()
  })

  it('opens nothing for a context click or the end of a drag-selection', () => {
    const { handler, open } = setup()
    handler.activate(new MouseEvent('mouseup', { button: 2 }), LINK, RANGE)
    handler.activate(new MouseEvent('mouseup', { button: 1 }), LINK, RANGE)
    handler.activate(new MouseEvent('mouseup', { ctrlKey: true }), LINK, RANGE)
    expect(open).not.toHaveBeenCalled()
    const dragged = setup(true)
    dragged.handler.activate(new MouseEvent('mouseup'), LINK, RANGE)
    expect(dragged.open).not.toHaveBeenCalled()
  })

  it('shows where a link really goes while the pointer is on it', () => {
    const { handler, element } = setup()
    handler.hover?.(new MouseEvent('mousemove'), LINK, RANGE)
    expect(element.title).toBe(LINK)
    handler.leave?.(new MouseEvent('mousemove'), LINK, RANGE)
    expect(element.hasAttribute('title')).toBe(false)
  })

  it('refuses other schemes, broken addresses and the app\'s own pages', () => {
    const app = 'http://127.0.0.1:4000'
    for (const printed of ['javascript:alert(1)', 'file:///etc/hosts', 'data:text/html,x', 'not a link', `${app}/idealize/models`]) {
      expect(webLinkAddress(printed, app), printed).toBeUndefined()
    }
    // A dev server on this Mac is somebody's page, and opens.
    expect(webLinkAddress('http://localhost:5173/', app)).toBe('http://localhost:5173/')
    const { handler, open } = setup()
    handler.activate(new MouseEvent('mouseup'), `${window.location.origin}/idealize/models`, RANGE)
    expect(open).not.toHaveBeenCalled()
  })
})

/** A grid of rows, one cell per character; a row starting with `>` continues the one above. */
function gridOf(rows: readonly string[], cols: number) {
  const lines = rows.map((row): IBufferLine => {
    const text = row.replace(/^>/, '').padEnd(cols)
    return {
      isWrapped: row.startsWith('>'),
      length: cols,
      getCell: (x: number) => ({ getChars: () => text[x], getWidth: () => 1 }) as IBufferCell,
      translateToString: () => text,
    }
  })
  return { cols, element: document.createElement('div'), hasSelection: () => false, buffer: { active: { getLine: (y: number) => lines[y] } as IBuffer } }
}

describe('plain web addresses in a terminal', () => {
  const linksAt = (rows: readonly string[], cols: number, y = 1): ILink[] => {
    let out: ILink[] | undefined
    plainWebLinks(gridOf(rows, cols)).provideLinks(y, (links) => { out = links })
    return out ?? []
  }
  const found = (rows: readonly string[], cols = 90, y = 1) => linksAt(rows, cols, y).map(link => link.text)

  it('finds an address with a scheme, and one without where nothing else is spelled so', () => {
    expect(found(['Local: http://localhost:5173/ (https://a.com/b_(c)), "https://d.org"'])).toEqual(['http://localhost:5173/', 'https://a.com/b_(c)', 'https://d.org'])
    expect(found(['idealize.projject.ai/x, www.example.com. localhost:4321 my.vercel.app'])).toEqual(
      ['https://idealize.projject.ai/x', 'https://www.example.com', 'http://localhost:4321', 'https://my.vercel.app'])
    expect(found(['Node.js me@example.com IDEalize.app com.acme.app localhost 1.1.5 a/logo.ai README.md'])).toEqual([])
    expect(found([`${window.location.origin}/idealize/models`])).toEqual([])
    expect(found([], 90)).toEqual([])
  })

  it('reads an address across rows, whoever broke it', () => {
    const address = 'https://a.com/one/two/three?x=1'
    expect(found(['go https://a.com/one', '>/two/three?x=1'], 20)).toEqual([address])
    const rows = ['  https://a.com/one/t', '  wo/three?x=1 is it']
    expect(found(rows, 22, 1)).toEqual([address])
    const [tail] = linksAt(rows, 22, 2)
    expect(tail?.text).toBe(address)
    expect(tail?.range).toEqual({ start: { x: 3, y: 2 }, end: { x: 14, y: 2 } })
  })

  it('does not run an address that fills its row into the next row\'s words', () => {
    expect(found(['  https://a.com/one/t', '  and more'], 22)).toEqual(['https://a.com/one/t'])
    expect(found(['  https://a.com/one/t', '  - b.ts'], 22)).toEqual(['https://a.com/one/t'])
    expect(found(['  https://a.com/one/t', '  https://b.com/x'], 22)).toEqual(['https://a.com/one/t'])
    expect(found(['  https://a.com/one/t', '  https://b.com/x'], 22, 2)).toEqual(['https://b.com/x'])
    // A short row ends where its sentence does.
    expect(found(['  https://a.com/one', '  /two'], 60)).toEqual(['https://a.com/one'])
  })

  it('opens on a click, and shows the whole address while the pointer is on part of it', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const grid = gridOf(['see https://a.com/x'], 40)
    let link: ILink | undefined
    plainWebLinks(grid).provideLinks(1, (links) => { link = links?.[0] })
    link!.hover?.(new MouseEvent('mousemove'), link!.text)
    expect(grid.element.title).toBe('https://a.com/x')
    link!.leave?.(new MouseEvent('mousemove'), link!.text)
    expect(grid.element.hasAttribute('title')).toBe(false)
    link!.activate(new MouseEvent('mouseup'), link!.text)
    expect(open.mock.calls).toEqual([['https://a.com/x', '_blank', 'noopener,noreferrer']])
  })

  it('leaves a sentence\'s punctuation out of the address', () => {
    expect(['https://a.com/x).', 'https://a.com/[y]', 'https://a.com/y]', '...'].map(trimAddress))
      .toEqual(['https://a.com/x', 'https://a.com/[y]', 'https://a.com/y', ''])
  })
})
