// @vitest-environment jsdom
/**
 * The link under a resting pointer stays current: when the pointer's row
 * changes, or a late answer lands, the last move is played again through the
 * neighbouring row, never when a link is already there, and never so that the
 * program in the terminal hears a mouse move.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { linkRefresh, type RefreshGrid } from '../src/client/link-refresh.ts'

afterEach(() => { document.body.replaceChildren() })

/** Three rows of 10px, as xterm's DOM renderer lays them out. */
function setup() {
  const element = document.createElement('div')
  element.innerHTML = '<div class="xterm-screen"><div class="xterm-rows"><div>one</div><div>two</div><div>three</div></div></div>'
  document.body.append(element)
  const screen = element.querySelector<HTMLElement>('.xterm-screen')!
  screen.getBoundingClientRect = () => ({ top: 0, height: 30 }) as DOMRect
  let render: (range: { start: number; end: number }) => void = () => {}
  const onRender = (listener: typeof render) => {
    render = listener
    return { dispose: () => {} }
  }
  const grid = { element, rows: 3, onRender } as unknown as RefreshGrid
  const links = linkRefresh(() => grid)
  links.follow()
  const moves: { y: number; passing: boolean }[] = []
  screen.addEventListener('mousemove', (event) => { moves.push({ y: event.clientY, passing: links.passing() }) })
  const heard = vi.fn()
  element.addEventListener('mousemove', heard)
  const point = (y: number): void => {
    screen.dispatchEvent(new MouseEvent('mousemove', { clientX: 5, clientY: y }))
    moves.length = 0
  }
  const say = (row: number, text: string): void => {
    element.querySelector('.xterm-rows')!.children[row]!.textContent = text
    render({ start: row, end: row })
  }
  return { element, screen, links, moves, heard, point, say }
}

describe('the link under a resting pointer', () => {
  it('is read again when its row changes, unheard by the program', () => {
    const { moves, heard, point, say, links } = setup()
    point(15)
    say(1, 'hero.png')
    expect(moves).toEqual([{ y: 5, passing: true }, { y: 15, passing: false }])
    expect(heard).not.toHaveBeenCalled()
    expect(links.passing()).toBe(false)
    // The first row has none above it.
    point(5)
    say(0, 'plan.md')
    expect(moves.map(({ y }) => y)).toEqual([15, 5])
  })

  it('is left alone when the row says the same, another row changes, the pointer is away or a link is there', () => {
    const { moves, point, say, screen, links } = setup()
    say(1, 'before any pointer')
    links.refresh()
    point(15)
    say(1, 'before any pointer')
    say(0, 'above')
    say(2, 'below')
    expect(moves).toEqual([])
    screen.classList.add('xterm-cursor-pointer')
    say(1, 'a link is showing')
    expect(moves).toEqual([])
    screen.classList.remove('xterm-cursor-pointer')
    screen.dispatchEvent(new MouseEvent('mouseleave'))
    say(1, 'gone')
    expect(moves).toEqual([])
  })

  it('does nothing before the grid is open', () => {
    const links = linkRefresh(() => ({ element: undefined, rows: 1, onRender: vi.fn() }))
    links.follow()
    links.refresh()
    expect(links.passing()).toBe(false)
  })
})
