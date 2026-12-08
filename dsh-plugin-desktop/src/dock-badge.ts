/**
 * Dock badge: the app's Dock icon carries the number of chats that need the
 * person, so it can be read without bringing the window forward.
 *
 * Which chats need the person is known in the renderer (a chat waiting on an
 * answer, or finished and not yet opened), so the renderer counts them and
 * reports the number on the {@link DESKTOP_DOCK_BADGE_PATH} route. The Electron
 * main process puts it on the Dock icon. macOS only: the route is registered
 * and the count reported on a Mac alone.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DesktopDockBadge } from './dock-badge-contract.ts'

export { DESKTOP_DOCK_BADGE_PATH } from './dock-badge-contract.ts'
export type { DesktopDockBadge } from './dock-badge-contract.ts'

const MAX_BODY_BYTES = 1024

/**
 * The text the Dock icon's badge shows for a count.
 * @param count - chats needing the person.
 * @returns the number as text, or an empty string, which clears the badge.
 */
export function dockBadgeLabel(count: number): string {
  return count > 0 ? String(count) : ''
}

/**
 * Validate one untrusted badge report.
 * @param value - parsed JSON from the renderer request.
 * @returns the badge, or undefined unless the count is a whole number of zero or more.
 */
export function parseDesktopDockBadge(value: unknown): DesktopDockBadge | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const count = (value as Record<string, unknown>).count
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return undefined
  return { count }
}

function finish(res: ServerResponse, statusCode: number): void {
  res.statusCode = statusCode
  res.end()
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += bytes.byteLength
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(bytes)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    // Malformed JSON surfaces as an undefined parse result, refused as 400.
    return undefined
  }
}

/**
 * Take the badge count on the loopback Host. POST only, with the same checks
 * as the view-state route's write: the renderer's own origin and a JSON body.
 * @param req - loopback request.
 * @param res - response written by this handler.
 * @param expectedOrigin - renderer origin allowed to set the badge.
 * @param setBadge - puts the validated count on the Dock icon.
 */
export async function handleDesktopDockBadgeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  expectedOrigin: string,
  setBadge: (count: number) => void,
): Promise<void> {
  if (req.method !== 'POST') return finish(res, 405)
  if (req.headers.origin !== expectedOrigin) return finish(res, 403)
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return finish(res, 415)
  }
  const badge = parseDesktopDockBadge(await readBody(req))
  if (badge === undefined) return finish(res, 400)
  setBadge(badge.count)
  finish(res, 204)
}
