// The raw route's rules, away from the composition: which extensions the
// viewer is served, the headers each goes out under, and a streamed answer
// that honours Range so a video seeks.
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { byteRange, PDF_FILE_HEADERS, rawType, streamRawFile, USER_FILE_HEADERS, viewerKind } from '../src/raw-file.ts'

describe('viewerKind and rawType', () => {
  it('names the kind of every extension the viewer shows from the raw route', () => {
    expect(['.mp4', '.mov', '.webm', '.m4v'].map(viewerKind)).toEqual(['video', 'video', 'video', 'video'])
    expect(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'].map(viewerKind)).toEqual(Array.from({ length: 6 }, () => 'audio'))
    expect(['.pdf', '.html', '.htm'].map(viewerKind)).toEqual(['pdf', 'page', 'page'])
    // An image has its own kind, and everything else reads as text or not at all.
    expect(['.png', '.csv', '.zip', ''].map(viewerKind)).toEqual([undefined, undefined, undefined, undefined])
  })

  it('caps images and pages, and lets video, sound and PDFs stream at any size', () => {
    expect(rawType('.png')).toEqual({ mime: 'image/png', headers: USER_FILE_HEADERS, capped: true })
    expect(rawType('.html')).toEqual({ mime: 'text/html; charset=utf-8', headers: USER_FILE_HEADERS, capped: true })
    expect(rawType('.mov')).toEqual({ mime: 'video/quicktime', headers: USER_FILE_HEADERS, capped: false })
    expect(rawType('.flac')).toEqual({ mime: 'audio/flac', headers: USER_FILE_HEADERS, capped: false })
    expect(rawType('.pdf')).toEqual({ mime: 'application/pdf', headers: PDF_FILE_HEADERS, capped: false })
    expect(rawType('.zip')).toBeUndefined()
  })

  it('sandboxes a page and every other file, and leaves the sandbox off a PDF alone', () => {
    expect(USER_FILE_HEADERS['content-security-policy']).toMatch(/^sandbox; default-src 'none'/)
    expect(PDF_FILE_HEADERS['content-security-policy']).toMatch(/^default-src 'none'/)
    expect(PDF_FILE_HEADERS['content-security-policy']).not.toContain('sandbox')
    expect(PDF_FILE_HEADERS['content-security-policy']).not.toContain('script-src')
    expect(PDF_FILE_HEADERS['x-content-type-options']).toBe('nosniff')
  })
})

describe('byteRange', () => {
  it('answers with the whole file when no single byte range is named', () => {
    expect(byteRange(undefined, 10)).toBe('whole')
    expect(byteRange('bytes=-', 10)).toBe('whole')
    expect(byteRange('items=0-4', 10)).toBe('whole')
    expect(byteRange('bytes=0-1,4-5', 10)).toBe('whole')
  })

  it('resolves a start, a span and a suffix, held inside the file', () => {
    expect(byteRange('bytes=0-', 10)).toEqual({ start: 0, end: 9 })
    expect(byteRange(' bytes=2-5 ', 10)).toEqual({ start: 2, end: 5 })
    expect(byteRange('bytes=4-999', 10)).toEqual({ start: 4, end: 9 })
    expect(byteRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 })
    expect(byteRange('bytes=-999', 10)).toEqual({ start: 0, end: 9 })
  })

  it('refuses a span outside the file', () => {
    expect(byteRange('bytes=10-', 10)).toBe('unsatisfiable')
    expect(byteRange('bytes=5-2', 10)).toBe('unsatisfiable')
    expect(byteRange('bytes=-0', 10)).toBe('unsatisfiable')
    expect(byteRange('bytes=0-', 0)).toBe('unsatisfiable')
    expect(byteRange('bytes=-5', 0)).toBe('unsatisfiable')
  })
})

describe('streamRawFile', () => {
  let dir: string | undefined
  let server: Server | undefined

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      if (server === undefined) resolve()
      else server.close(() => { resolve() })
    })
    server = undefined
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  /** Serve one file through `streamRawFile`, with the size the route would have read. */
  async function serve(content: string, declared?: { path?: string; size?: number }): Promise<string> {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'idealize-bar-raw-')))
    const path = join(dir, 'clip.mp4')
    await writeFile(path, content)
    const type = rawType('.mp4')!
    server = createServer((req, res) => {
      void streamRawFile(req, res, { path: declared?.path ?? path, size: declared?.size ?? content.length }, type)
    })
    await new Promise<void>((resolve) => { server!.listen(0, '127.0.0.1', resolve) })
    return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`
  }

  it('streams the whole file with its length and says it takes ranges', async () => {
    const url = await serve('0123456789')
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(response.headers.get('content-length')).toBe('10')
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-range')).toBeNull()
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe(USER_FILE_HEADERS['content-security-policy'])
    expect(await response.text()).toBe('0123456789')
  })

  it('answers a Range request with that span alone, which is how a video seeks', async () => {
    const url = await serve('0123456789')
    const middle = await fetch(url, { headers: { range: 'bytes=2-5' } })
    expect(middle.status).toBe(206)
    expect(middle.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(middle.headers.get('content-length')).toBe('4')
    expect(middle.headers.get('accept-ranges')).toBe('bytes')
    expect(await middle.text()).toBe('2345')

    const tail = await fetch(url, { headers: { range: 'bytes=7-' } })
    expect(tail.status).toBe(206)
    expect(tail.headers.get('content-range')).toBe('bytes 7-9/10')
    expect(await tail.text()).toBe('789')

    const suffix = await fetch(url, { headers: { range: 'bytes=-2' } })
    expect(suffix.headers.get('content-range')).toBe('bytes 8-9/10')
    expect(await suffix.text()).toBe('89')
  })

  it('answers 416 with the file length when the span lies outside the file', async () => {
    const url = await serve('0123456789')
    const response = await fetch(url, { headers: { range: 'bytes=10-20' } })
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */10')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await response.text()).toBe('')
  })

  it('answers an empty file with an empty body', async () => {
    const url = await serve('')
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('0')
    expect(await response.text()).toBe('')
  })

  it('sends no more than the length it declared when the file grew after it was measured', async () => {
    const url = await serve('0123456789', { size: 4 })
    const response = await fetch(url)
    expect(response.headers.get('content-length')).toBe('4')
    expect(await response.text()).toBe('0123')
  })

  it('closes the connection when the file is gone by the time it streams', async () => {
    const url = await serve('0123456789', { path: join(tmpdir(), 'idealize-bar-raw-missing', 'clip.mp4') })
    const outcome = await new Promise<string>((resolve) => {
      httpRequest(url, (res) => {
        res.on('error', () => { resolve('closed') })
        res.on('close', () => { resolve(res.complete ? 'complete' : 'closed') })
        res.resume()
      }).on('error', () => { resolve('closed') }).end()
    })
    expect(outcome).toBe('closed')
  })
})
