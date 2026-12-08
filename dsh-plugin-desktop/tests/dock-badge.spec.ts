// The Dock badge route: the renderer reports how many chats need the person,
// and only a whole number of zero or more from the app's own page is accepted.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import {
  DESKTOP_DOCK_BADGE_PATH,
  dockBadgeLabel,
  handleDesktopDockBadgeRequest,
  parseDesktopDockBadge,
} from '../src/dock-badge.ts'

const ORIGIN = 'http://127.0.0.1:43120'

function postRequest(body: unknown, headers: Record<string, string | undefined> = {}): IncomingMessage {
  return {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      ...headers,
    },
    async * [Symbol.asyncIterator]() { yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) },
  } as unknown as IncomingMessage
}

function response(): ServerResponse {
  return { statusCode: 200, setHeader: vi.fn(), end: vi.fn() } as unknown as ServerResponse
}

describe('Dock badge', () => {
  it('lives on the desktop route prefix', () => {
    expect(DESKTOP_DOCK_BADGE_PATH).toBe('/_dsh/desktop/badge')
  })

  it('shows the count as text and clears at zero', () => {
    expect(dockBadgeLabel(3)).toBe('3')
    expect(dockBadgeLabel(12)).toBe('12')
    expect(dockBadgeLabel(0)).toBe('')
  })

  it('accepts only a whole number of zero or more', () => {
    expect(parseDesktopDockBadge({ count: 0 })).toEqual({ count: 0 })
    expect(parseDesktopDockBadge({ count: 4, extra: true })).toEqual({ count: 4 })
    for (const count of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60, '3', null, undefined, true]) {
      expect(parseDesktopDockBadge({ count })).toBeUndefined()
    }
    expect(parseDesktopDockBadge([2])).toBeUndefined()
    expect(parseDesktopDockBadge(null)).toBeUndefined()
    expect(parseDesktopDockBadge(2)).toBeUndefined()
  })

  it('sets the badge from a same-origin POST', async () => {
    const setBadge = vi.fn()
    const res = response()
    await handleDesktopDockBadgeRequest(postRequest({ count: 2 }), res, ORIGIN, setBadge)
    expect(res.statusCode).toBe(204)
    expect(setBadge).toHaveBeenCalledWith(2)

    const cleared = response()
    await handleDesktopDockBadgeRequest(postRequest({ count: 0 }), cleared, ORIGIN, setBadge)
    expect(cleared.statusCode).toBe(204)
    expect(setBadge).toHaveBeenLastCalledWith(0)
  })

  it('refuses foreign origins, other methods, other content types, and invalid bodies', async () => {
    const setBadge = vi.fn()
    const refused = async (req: IncomingMessage): Promise<number> => {
      const res = response()
      await handleDesktopDockBadgeRequest(req, res, ORIGIN, setBadge)
      return res.statusCode
    }

    expect(await refused(postRequest({ count: 1 }, { origin: 'http://evil.example' }))).toBe(403)
    expect(await refused(postRequest({ count: 1 }, { origin: undefined }))).toBe(403)
    expect(await refused({ method: 'GET', headers: {} } as IncomingMessage)).toBe(405)
    expect(await refused(postRequest({ count: 1 }, { 'content-type': 'text/plain' }))).toBe(415)
    expect(await refused(postRequest('not json'))).toBe(400)
    expect(await refused(postRequest({ count: -1 }))).toBe(400)
    expect(await refused(postRequest({ count: 1.5 }))).toBe(400)
    expect(await refused(postRequest({ count: '1'.repeat(2000) }))).toBe(400)
    expect(setBadge).not.toHaveBeenCalled()
  })
})
