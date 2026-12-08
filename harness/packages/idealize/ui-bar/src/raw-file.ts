/**
 * What the deck's viewer can show beyond text, and how the raw route hands it
 * over: which extensions are video, sound, a PDF or a page, the headers each
 * goes out under, and a streamed answer that honours a `Range` request, since
 * a video only seeks when the server can start partway through the file.
 */
import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'

/** Every kind the file envelope names. `page` is an HTML file; it carries its source as `text`. */
export type FileKind = 'text' | 'image' | 'binary' | ViewerKind

/** The kinds the viewer shows from the raw route, beside images. */
export type ViewerKind = 'video' | 'audio' | 'pdf' | 'page'

/**
 * Headers on every user file the app serves: as an image in the viewer they
 * change nothing, and a file opened as a page runs no script and reaches
 * nothing (security audit, 9 Oct 2026: a planted SVG could drive the app).
 */
export const USER_FILE_HEADERS = {
  'content-security-policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
  'x-content-type-options': 'nosniff',
} as const

/**
 * Headers on a PDF. No `sandbox`: Chromium refuses to start its PDF viewer in a
 * sandboxed document, so the policy shuts everything else and lets only the app frame it.
 */
export const PDF_FILE_HEADERS = {
  'content-security-policy': "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'",
  'x-content-type-options': 'nosniff',
} as const

/** Image extensions the raw route serves, with their MIME types. */
export const IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

/** The other extensions the viewer shows, with the kind and MIME type of each. */
const VIEWER_TYPES: Readonly<Record<string, { kind: ViewerKind; mime: string }>> = {
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.m4v': { kind: 'video', mime: 'video/mp4' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.webm': { kind: 'video', mime: 'video/webm' },
  '.mp3': { kind: 'audio', mime: 'audio/mpeg' },
  '.wav': { kind: 'audio', mime: 'audio/wav' },
  '.m4a': { kind: 'audio', mime: 'audio/mp4' },
  '.aac': { kind: 'audio', mime: 'audio/aac' },
  '.ogg': { kind: 'audio', mime: 'audio/ogg' },
  '.flac': { kind: 'audio', mime: 'audio/flac' },
  '.pdf': { kind: 'pdf', mime: 'application/pdf' },
  '.html': { kind: 'page', mime: 'text/html; charset=utf-8' },
  '.htm': { kind: 'page', mime: 'text/html; charset=utf-8' },
}

/**
 * The viewer kind of a file the viewer shows from the raw route.
 * @param ext - the file's extension, lowercased, with its dot.
 * @returns the kind, or undefined for an image and for every file the viewer reads as text or not at all.
 */
export function viewerKind(ext: string): ViewerKind | undefined {
  return VIEWER_TYPES[ext]?.kind
}

/** How the raw route answers for one extension. */
export interface RawType {
  /** The response's `Content-Type`. */
  mime: string
  /** The security headers this type goes out under. */
  headers: Readonly<Record<string, string>>
  /** Whether the 20 MB cap applies: it does to an image and a page, and a film, a recording or a PDF streams at any size. */
  capped: boolean
}

/**
 * What the raw route serves for an extension.
 * @param ext - the file's extension, lowercased, with its dot.
 * @returns the type's MIME, headers and cap, or undefined for an extension the route refuses.
 */
export function rawType(ext: string): RawType | undefined {
  const image = IMAGE_MIME[ext]
  if (image !== undefined) return { mime: image, headers: USER_FILE_HEADERS, capped: true }
  const type = VIEWER_TYPES[ext]
  if (type === undefined) return undefined
  if (type.kind === 'pdf') return { mime: type.mime, headers: PDF_FILE_HEADERS, capped: false }
  // A page keeps the sandbox policy: it runs no script and reaches nothing.
  return { mime: type.mime, headers: USER_FILE_HEADERS, capped: type.kind === 'page' }
}

/**
 * Resolve a single-range `Range` header against a file. Media elements ask
 * for ranges to seek (the rule `@idealize/onboarding` applies to its clips).
 * @param header - the request's `Range` header.
 * @param size - the file's length in bytes.
 * @returns the inclusive byte span, `'whole'` when the header names no single
 *   byte range (the full file answers), or `'unsatisfiable'` for HTTP 416.
 */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'whole' | 'unsatisfiable' {
  const match = header === undefined ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null || (match[1] === '' && match[2] === '')) return 'whole'
  if (match[1] === '') {
    const suffix = Number(match[2])
    return suffix === 0 || size === 0 ? 'unsatisfiable' : { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(match[1])
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  return start >= size || start > end ? 'unsatisfiable' : { start, end }
}

/**
 * Stream one file as the raw route's answer: the whole file, or the span a
 * `Range` header asks for (206), or 416 when that span lies outside the file.
 * Nothing is read into memory, so a film of any length plays and seeks.
 * @param req - the request, read for its `Range` header.
 * @param res - the response.
 * @param file - the fenced file's absolute path and its size in bytes.
 * @param type - the MIME type and security headers for the file's extension.
 */
export async function streamRawFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: { path: string; size: number },
  type: RawType,
): Promise<void> {
  const range = byteRange(req.headers.range, file.size)
  if (range === 'unsatisfiable') {
    res.writeHead(416, { 'content-range': `bytes */${String(file.size)}`, ...type.headers }).end()
    return
  }
  const whole = range === 'whole'
  const length = whole ? file.size : range.end - range.start + 1
  res.writeHead(whole ? 200 : 206, {
    'content-type': type.mime,
    'content-length': length,
    'accept-ranges': 'bytes',
    // The viewer is the only consumer; keep the response uncacheable so a
    // rewritten file shows fresh on reopen.
    'cache-control': 'no-store',
    ...(whole ? {} : { 'content-range': `bytes ${String(range.start)}-${String(range.end)}/${String(file.size)}` }),
    ...type.headers,
  })
  if (length === 0) {
    res.end()
    return
  }
  try {
    // The whole-file read is bounded too: a file that grows mid-stream cannot send more than the declared length.
    await pipeline(createReadStream(file.path, whole ? { start: 0, end: file.size - 1 } : range), res)
  } catch {
    // The reader left (a seek aborts the request in flight) or the file went away: the headers are sent, so the socket closes.
    res.destroy()
  }
}
