/**
 * Web links an agent prints in a terminal (OSC 8 hyperlinks) open in the
 * person's browser on one click. Without a handler, xterm asks a question in a
 * dialog, opens a blank window and then points it at the address; the desktop
 * window refuses a blank window, so the link went nowhere (feedback 603feed9,
 * 10 Dec 2026).
 *
 * A link's printed words can say anything, so hovering shows the address it
 * really opens, in place of the dialog's warning.
 */
import type { ILinkHandler } from '@xterm/xterm'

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

/**
 * The link handler over one grid.
 * @param grid - reads the terminal at the time of the click.
 * @returns the handler for xterm's `linkHandler` option.
 */
export function webLinks(grid: () => WebLinkGrid): ILinkHandler {
  return {
    activate: (event, printed) => {
      // xterm reports every mouse button; a context click and the end of a drag-selection open nothing.
      if (event.button !== 0 || event.ctrlKey || grid().hasSelection()) return
      const address = webLinkAddress(printed, window.location.origin)
      // The desktop window hands a web address to the system browser.
      if (address !== undefined) window.open(address, '_blank', 'noopener,noreferrer')
    },
    hover: (_event, printed) => {
      const address = webLinkAddress(printed, window.location.origin)
      if (address !== undefined) grid().element?.setAttribute('title', address)
    },
    leave: () => { grid().element?.removeAttribute('title') },
  }
}
