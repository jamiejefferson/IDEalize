// @vitest-environment jsdom
/**
 * Files named in a terminal chat's output open in the app: the provider
 * proposes names from the printed line (broken rows read as one, wide glyphs
 * counted by cell), links only what the viewer says exists, resolves a
 * relative path under the chat's folder, and opens nothing at the end of a
 * drag-selection. The grid every view creates carries the provider.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { IBuffer, IBufferCell, IBufferLine, ILink, ILinkProvider } from '@xterm/xterm'
import { fileCandidates, fileLinks, MAX_CANDIDATES, terminalFilePath, type TerminalFileViewer } from '../src/client/file-links.ts'
import type { LinkGrid } from '../src/client/link-lines.ts'
import { disposeTerminals, setTerminalFileViewer, TerminalView, type TerminalTransport } from '../src/client/TerminalView.tsx'

const registered = vi.hoisted(() => ({ providers: [] as unknown[], rows: [] as string[] }))

/** One cell per character; `＊` stands for a wide glyph, which takes two cells. */
function bufferLine(text: string, wrapped: boolean, cols: number): IBufferLine {
  const cells: { chars: string; width: number }[] = []
  for (const char of text) {
    if (char === '＊') {
      cells.push({ chars: char, width: 2 }, { chars: '', width: 0 })
    } else {
      cells.push({ chars: char, width: 1 })
    }
  }
  while (cells.length < cols) cells.push({ chars: '', width: 1 })
  return {
    isWrapped: wrapped,
    length: cols,
    getCell: (x: number) => {
      const cell = cells[x]
      return cell === undefined ? undefined : { getChars: () => cell.chars, getWidth: () => cell.width } as IBufferCell
    },
    translateToString: () => text,
  }
}

/** A grid whose rows are `rows`; a row starting with `>` continues the one above. */
function gridOf(rows: readonly string[], cols: number, selected = false): LinkGrid {
  const lines = rows.map(row => bufferLine(row.startsWith('>') ? row.slice(1) : row, row.startsWith('>'), cols))
  return {
    cols,
    hasSelection: () => selected,
    buffer: { active: { getLine: (y: number) => lines[y] } as IBuffer },
  }
}

/** The links the provider hands back for 1-based row `y`. */
function linksAt(provider: ILinkProvider, y: number): ILink[] | undefined {
  let out: ILink[] | undefined
  provider.provideLinks(y, (links) => { out = links })
  return out
}

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 40
    rows = 24
    options: Record<string, unknown> = {}
    element: HTMLElement | undefined
    get buffer() {
      const row = (y: number) => registered.rows[y]
      return { active: { getLine: (y: number) => row(y) === undefined ? undefined : bufferLine(row(y)!, false, 40) } }
    }
    loadAddon(): void {}
    open(host: HTMLElement): void { this.element = host.appendChild(document.createElement('div')) }
    focus(): void {}
    hasSelection(): boolean { return false }
    registerLinkProvider(provider: unknown): { dispose: () => void } {
      registered.providers.push(provider)
      return { dispose: () => {} }
    }
    write(): void {}
    dispose(): void {}
    onData(): { dispose: () => void } { return { dispose: () => {} } }
    onResize(): { dispose: () => void } { return { dispose: () => {} } }
  },
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit(): void {} } }))

afterEach(() => {
  cleanup()
  disposeTerminals()
  setTerminalFileViewer(() => undefined)
  registered.providers = []
  registered.rows = []
})

const still = { passing: () => false, refresh: () => {} }

/** A viewer that knows a set of files; it answers when `answer` is called, or on its own. */
function viewer(files: readonly string[]) {
  const opened: string[] = []
  const asked: string[][] = []
  const face: TerminalFileViewer = {
    openers: (paths) => {
      asked.push([...paths])
      return Promise.resolve(paths.map(path => files.includes(path) ? () => { opened.push(path) } : undefined))
    },
  }
  return { face, opened, asked }
}

/** The links of row `y` once the viewer has answered. */
async function settledAt(provider: ILinkProvider, y: number): Promise<ILink[] | undefined> {
  return await new Promise((resolve) => { provider.provideLinks(y, resolve) })
}
const click = (link: ILink | undefined, init: MouseEventInit = {}): void => { link?.activate(new MouseEvent('mouseup', init), link.text) }

describe('fileLinks', () => {
  it('links every kind of file that exists, under the chat\'s folder, and opens it', async () => {
    const { face, opened } = viewer(['/proj/docs/plan.md', '~/n.png', '/abs/x.ts', '/proj/bin/setup'])
    const grid = gridOf(['⏺ Write(docs/plan.md) and ~/n.png.', 'cat /abs/x.ts:12 bin/setup gone.tsx'], 80)
    const provider = fileLinks(grid, () => '/proj/', () => face, still)
    const first = await settledAt(provider, 1) ?? []
    expect(first.map(link => link.text).sort()).toEqual(['docs/plan.md', '~/n.png'])
    expect(first.find(link => link.text === 'docs/plan.md')?.range).toEqual({ start: { x: 9, y: 1 }, end: { x: 20, y: 1 } })
    const second = await settledAt(provider, 2) ?? []
    expect(second.map(link => link.text).sort()).toEqual(['/abs/x.ts', 'bin/setup'])
    for (const link of [...first, ...second]) click(link)
    expect(opened.sort()).toEqual(['/abs/x.ts', '/proj/bin/setup', '/proj/docs/plan.md', '~/n.png'])
  })

  it('takes the longest name that exists, spaces and all', async () => {
    const { face } = viewer(['/Users/me/My Pictures/hero image.png', '/proj/image.png'])
    const grid = gridOf(['Saved to /Users/me/My Pictures/hero image.png now'], 80)
    const links = await settledAt(fileLinks(grid, () => '/proj', () => face, still), 1)
    expect(links?.map(link => link.text)).toEqual(['/Users/me/My Pictures/hero image.png'])
  })

  it('links nothing without a viewer, with one that cannot say what exists, or when the host fails', async () => {
    const grid = gridOf(['plan.md', 'plain words'], 40)
    const at = (face: TerminalFileViewer | undefined, y = 1) => settledAt(fileLinks(grid, () => '/p', () => face, still), y)
    expect(await at(undefined)).toBeUndefined()
    expect(await at({})).toBeUndefined()
    expect(await at({ openers: () => Promise.reject(new Error('down')) })).toBeUndefined()
    const { face, asked } = viewer([])
    expect(await at(face, 2)).toBeUndefined()
    expect(asked).toEqual([])
  })

  it('joins a path the agent broke across rows, and underlines only each row\'s own part', async () => {
    const { face, opened } = viewer(['/proj/docs/long-plan.md'])
    const grid = gridOf(['  ＊ see docs/lo', '  ng-plan.md ok'], 16)
    const provider = fileLinks(grid, () => '/proj', () => face, still)
    const [top] = await settledAt(provider, 1) ?? []
    const [bottom] = await settledAt(provider, 2) ?? []
    expect(top?.text).toBe('docs/long-plan.md')
    // The wide glyph takes two cells, so `docs` starts one cell further on.
    expect(top?.range).toEqual({ start: { x: 10, y: 1 }, end: { x: 16, y: 1 } })
    expect(bottom?.range).toEqual({ start: { x: 3, y: 2 }, end: { x: 12, y: 2 } })
    click(bottom)
    expect(opened).toEqual(['/proj/docs/long-plan.md'])
  })

  it('opens nothing for a context click or the end of a drag-selection', async () => {
    const { face, opened } = viewer(['/p/plan.md'])
    const [link] = await settledAt(fileLinks(gridOf(['plan.md'], 20), () => '/p', () => face, still), 1) ?? []
    click(link, { button: 2 })
    click(link, { ctrlKey: true })
    const [dragged] = await settledAt(fileLinks(gridOf(['plan.md'], 20, true), () => '/p', () => face, still), 1) ?? []
    click(dragged)
    expect(link).toBeDefined()
    expect(dragged).toBeDefined()
    expect(opened).toEqual([])
  })

  it('answers a redrawn row at once from memory, and checks again behind it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const files = ['/p/plan.md']
    const { face, asked } = viewer(files)
    const refresh = vi.fn()
    const provider = fileLinks(gridOf(['plan.md'], 20), () => '/p', () => face, { passing: () => false, refresh })
    expect(linksAt(provider, 1)).toBeUndefined()
    await vi.waitFor(() => { expect(refresh).toHaveBeenCalledTimes(1) })
    expect(linksAt(provider, 1)).toHaveLength(1)
    expect(asked).toHaveLength(1)
    vi.setSystemTime(Date.now() + 3000)
    files.length = 0
    // The old answer still stands at this moment; the next one is right.
    expect(linksAt(provider, 1)).toHaveLength(1)
    linksAt(provider, 1)
    expect(asked).toHaveLength(2)
    await Promise.resolve()
    await Promise.resolve()
    await vi.waitFor(() => { expect(linksAt(provider, 1)).toBeUndefined() })
    expect(refresh).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('drops an answer for a row the pointer has left, and one from a viewer that has gone', async () => {
    const { face } = viewer(['/p/a.md', '/p/b.md'])
    const provider = fileLinks(gridOf(['a.md', 'b.md'], 10), () => '/p', () => face, still)
    const stale = vi.fn()
    provider.provideLinks(1, stale)
    expect((await settledAt(provider, 2))?.map(link => link.text)).toEqual(['b.md'])
    expect(stale).not.toHaveBeenCalled()

    let current: TerminalFileViewer | undefined = face
    const swapped = fileLinks(gridOf(['a.md', 'words'], 10), () => '/p', () => current, still)
    const answer = settledAt(swapped, 1)
    current = undefined
    const second = settledAt(swapped, 1)
    expect(await second).toBeUndefined()
    await Promise.race([answer, Promise.resolve()])
    expect(linksAt(swapped, 1)).toBeUndefined()
  })

  it('looks nothing up while the refresh passes through the neighbouring row', () => {
    const { face, asked } = viewer(['/p/a.md'])
    const provider = fileLinks(gridOf(['a.md'], 10), () => '/p', () => face, { passing: () => true, refresh: () => {} })
    expect(linksAt(provider, 1)).toBeUndefined()
    expect(asked).toEqual([])
  })
})

describe('fileCandidates', () => {
  const names = (text: string, cwd: string | undefined = '/p') => fileCandidates(text, cwd).map(({ path }) => path)

  it('proposes what may be a name and leaves web addresses and version numbers alone', () => {
    expect(names('v1.1.5 and https://a.com/x/y.html')).toEqual([])
    expect(names('rel.md', '')).toEqual([])
    expect(names('"a b.md"')).toEqual(['/p/b.md', '/p/a b.md'])
    expect(names('one two three four five six seven eight nine.md')).not.toContain('/p/one two three four five six seven eight nine.md')
  })

  it('never proposes more than the host takes', () => {
    expect(names(Array.from({ length: 80 }, (_, index) => `${String(index)}.md`).join(' '))).toHaveLength(MAX_CANDIDATES)
  })
})

describe('terminalFilePath', () => {
  it('keeps absolute and home paths, puts relative ones under the folder, and undoes escapes and file addresses', () => {
    expect(terminalFilePath('/a/b.md', undefined)).toBe('/a/b.md')
    expect(terminalFilePath('~/b.md', '')).toBe('~/b.md')
    expect(terminalFilePath('./b.md', '/p//')).toBe('/p/b.md')
    expect(terminalFilePath('b.md', '')).toBeUndefined()
    expect(terminalFilePath('/a/my\\ file.md', undefined)).toBe('/a/my file.md')
    expect(terminalFilePath('file:///a/my%20file.md', undefined)).toBe('/a/my file.md')
    expect(terminalFilePath('file:///a/%E0%A4%A.md', undefined)).toBeUndefined()
  })
})

describe('the terminal view', () => {
  it('gives every grid a provider that reads the viewer and the chat\'s folder at hover time', async () => {
    const transport: TerminalTransport = {
      open: () => new Promise(() => {}),
      stream: () => () => {},
      input: () => {},
      resize: () => {},
      close: () => Promise.resolve(),
    }
    const t = (key: string) => key
    vi.stubGlobal('ResizeObserver', class { observe(): void {} disconnect(): void {} })
    await act(async () => {
      render(<TerminalView sessionId="s1" cwd="/proj" transport={transport} t={t as never} />)
      await Promise.resolve()
    })
    const provider = registered.providers[0] as ILinkProvider
    registered.rows = ['wrote notes.md']
    expect(linksAt(provider, 1)).toBeUndefined()
    const { face, opened } = viewer(['/proj/notes.md'])
    setTerminalFileViewer(() => face)
    click((await settledAt(provider, 1) ?? [])[0])
    expect(opened).toEqual(['/proj/notes.md'])
    vi.unstubAllGlobals()
  })
})
