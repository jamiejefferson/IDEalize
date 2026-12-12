// @vitest-environment jsdom
/**
 * Web links printed in a terminal: one click hands the real address to the
 * system browser with no dialog and no blank window, hovering shows it, and
 * nothing but a web page outside the app opens.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IBufferRange } from '@xterm/xterm'
import { webLinkAddress, webLinks } from '../src/client/web-links.ts'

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
