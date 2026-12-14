/**
 * Keeps the link under a resting pointer current.
 *
 * xterm looks for links when the pointer reaches a row and keeps that answer
 * until it leaves the row. Two things then cost a person their click: output
 * that arrives under a pointer already resting there (the row was blank when
 * it was read), and an answer that arrives after the pointer has stopped (file
 * names are checked on disk). Here the pointer's last move is played again in
 * both cases, through the row beside it, so xterm reads the row afresh.
 *
 * The replayed moves do not bubble: xterm's link reader listens on the screen
 * element itself, while the mouse reports a full-screen agent receives are
 * taken from its parent, so the agent hears nothing.
 */
import type { Terminal } from '@xterm/xterm'

/** The grid face the refresh needs (a slice of xterm's `Terminal`). */
export type RefreshGrid = Pick<Terminal, 'element' | 'rows' | 'onRender'>

/** The refresher of one grid. */
export interface LinkRefresh {
  /** True while the pointer is being taken through the neighbouring row; nothing there needs looking up. */
  passing(): boolean
  /** Look again under the pointer, unless a link is already there. */
  refresh(): void
  /** Start following the pointer; call once, when the grid opens. It ends with the grid. */
  follow(): void
}

/**
 * The refresher over one grid.
 * @param grid - reads the terminal.
 * @returns the refresher.
 */
export function linkRefresh(grid: () => RefreshGrid): LinkRefresh {
  let pointer: { x: number; y: number } | undefined
  let replaying = false
  let passing = false
  /** What the pointer's row said when it was last read. */
  let seen: string | null | undefined

  const find = (selector: string): HTMLElement | null => grid().element?.querySelector<HTMLElement>(selector) ?? null
  const rowUnder = (screen: HTMLElement, y: number): { index: number; height: number } => {
    const box = screen.getBoundingClientRect()
    const height = box.height / grid().rows
    return { index: Math.floor((y - box.top) / height), height }
  }
  const textUnder = (screen: HTMLElement, index: number): string | null | undefined =>
    screen.querySelector('.xterm-rows')?.children[index]?.textContent

  const refresh = (): void => {
    const screen = find('.xterm-screen')
    if (pointer === undefined || screen === null || replaying) return
    if (find('.xterm-cursor-pointer') !== null) return
    const { index, height } = rowUnder(screen, pointer.y)
    const { x, y } = pointer
    const move = (clientY: number): void => { screen.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY, bubbles: false })) }
    replaying = true
    passing = true
    move(index === 0 ? y + height : y - height)
    passing = false
    move(y)
    replaying = false
  }

  return {
    passing: () => passing,
    refresh,
    follow() {
      const screen = find('.xterm-screen')
      if (screen === null) return
      screen.addEventListener('mousemove', (event) => {
        if (replaying) return
        pointer = { x: event.clientX, y: event.clientY }
        seen = textUnder(screen, rowUnder(screen, event.clientY).index)
      })
      screen.addEventListener('mouseleave', () => { pointer = undefined })
      grid().onRender(({ start, end }) => {
        if (pointer === undefined) return
        const { index } = rowUnder(screen, pointer.y)
        if (index < start || index > end) return
        const text = textUnder(screen, index)
        if (text === seen) return
        seen = text
        refresh()
      })
    },
  }
}
