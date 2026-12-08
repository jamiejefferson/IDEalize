// @vitest-environment jsdom
// The deck viewer's fetch states: loading while the envelope is in flight,
// the error notice on failure, and a surfaced reveal failure.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en } from '../src/client/locales.ts'
import { FileViewer, NOTE_SAVE_DELAY_MS } from '../src/client/FileViewer.tsx'
// Type-only: the locale-namespace merge the props type reads.
import type {} from '../src/client/index.ts'

type Props = ComponentProps<typeof FileViewer>
const t: Props['t'] = makeTranslate(en, commonEn)

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response
}

function mount(overrides: Partial<Props> = {}) {
  const props: Props = {
    path: '/w/proj/archive.zip',
    canReveal: true,
    onClose: vi.fn(),
    onAddToChat: vi.fn(() => true),
    t,
    ...overrides,
  }
  return render(<FileViewer {...props} />)
}

// The viewer watches its own width to auto-collapse the outline; jsdom ships
// no ResizeObserver, so every mount needs one before the effect runs.
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('FileViewer', () => {
  it('shows the loading notice while the envelope is in flight', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {
      // Kept pending: the assertion is about the in-flight state.
    })))
    const view = mount()
    expect(view.getByText('Opening…')).toBeTruthy()
  })

  it('shows the error notice when the envelope fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ error: 'gone' }, 403))))
    const view = mount()
    expect(await view.findByText('Couldn’t open this file')).toBeTruthy()
  })

  it('renders the envelope and surfaces a reveal failure', async () => {
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      const url = input
      if (url.startsWith('/idealize/bar/file?')) {
        return Promise.resolve(jsonResponse({ name: 'archive.zip', kind: 'binary', size: 10 }))
      }
      if (url === '/idealize/bar/reveal') return Promise.resolve(jsonResponse({ error: 'nope' }, 500))
      throw new Error(`unrouted fetch: ${url}`)
    }))
    const view = mount()
    expect(await view.findByText('No preview for this kind of file')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Reveal in Finder' }))
    expect(await view.findByText('Couldn’t reveal in Finder')).toBeTruthy()
    // No Edit on a file that is not text.
    expect(view.queryByRole('button', { name: 'Edit' })).toBeNull()
  })

  it('hands the file to the chat from its header icon and confirms', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ name: 'archive.zip', kind: 'binary', size: 10 }))))
    const onAddToChat = vi.fn(() => true)
    const view = mount({ onAddToChat })
    await view.findByText('No preview for this kind of file')
    fireEvent.click(view.getByRole('button', { name: 'Add to chat' }))
    expect(onAddToChat).toHaveBeenCalledWith('/w/proj/archive.zip')
    expect(await view.findByText('Path added to the composer')).toBeTruthy()
  })

  it('edits a text file and saves it through the fenced write route', async () => {
    const calls: { url: string; body?: unknown }[] = []
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined })
      if (url.startsWith('/idealize/bar/file?')) return Promise.resolve(jsonResponse({ name: 'notes.txt', kind: 'text', size: 5, text: 'hello' }))
      if (url === '/idealize/bar/write') return Promise.resolve(jsonResponse({ ok: true, size: 11 }))
      throw new Error(`unrouted fetch: ${url}`)
    }))
    const view = mount({ path: '/w/proj/notes.txt' })
    fireEvent.click(await view.findByRole('button', { name: 'Edit' }))
    const editor = view.getByRole('textbox', { name: 'Edit' }) as HTMLTextAreaElement
    expect(editor.value).toBe('hello')
    fireEvent.change(editor, { target: { value: 'hello world' } })
    // ⌘S saves; the loaded size rides along so a file changed on disk is refused.
    fireEvent.keyDown(editor, { key: 's', metaKey: true })
    await waitFor(() => { expect(calls.find(call => call.url === '/idealize/bar/write')?.body).toEqual({ path: '/w/proj/notes.txt', text: 'hello world', expectedSize: 5 }) })
    expect(await view.findByText('Saved')).toBeTruthy()
    expect(view.queryByRole('textbox')).toBeNull()
    expect(view.getByText('hello world')).toBeTruthy()
  })

  it('keeps the editor up when the file changed on disk, and Cancel discards', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.startsWith('/idealize/bar/file?')) return Promise.resolve(jsonResponse({ name: 'notes.txt', kind: 'text', size: 5, text: 'hello' }))
      if (url === '/idealize/bar/write') return Promise.resolve(jsonResponse({ error: 'moved', size: 9 }, 409))
      throw new Error(`unrouted fetch: ${url}`)
    }))
    const view = mount({ path: '/w/proj/notes.txt' })
    fireEvent.click(await view.findByRole('button', { name: 'Edit' }))
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'hello there' } })
    fireEvent.click(view.getByRole('button', { name: 'Save' }))
    expect(await view.findByText('The file changed on disk. Close the editor to reload it.')).toBeTruthy()
    expect((view.getByRole('textbox') as HTMLTextAreaElement).value).toBe('hello there')
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }))
    expect(view.queryByRole('textbox')).toBeNull()
    expect(view.getByText('hello')).toBeTruthy()
  })

  it('offers no Edit on a truncated read, which would save a truncated file', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ name: 'big.log', kind: 'text', size: 900000, text: 'head', truncated: true }))))
    const view = mount({ path: '/w/proj/big.log' })
    await view.findByText('head')
    expect(view.queryByRole('button', { name: 'Edit' })).toBeNull()
  })
})

/** Serve one envelope, and record every other call the viewer makes. */
function stubEnvelope(
  envelope: Record<string, unknown>,
  open: () => Promise<Response> = () => Promise.resolve(jsonResponse({ ok: true })),
) {
  const calls: { url: string; body?: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined })
    if (url.startsWith('/idealize/bar/file?')) return Promise.resolve(jsonResponse(envelope))
    if (url === '/idealize/bar/open') return open()
    if (url === '/idealize/bar/write') return Promise.resolve(jsonResponse({ ok: true, size: 99 }))
    throw new Error(`unrouted fetch: ${url}`)
  }))
  return calls
}

describe('FileViewer playing and laying out files', () => {
  const raw = (path: string): string => `/idealize/bar/raw?path=${encodeURIComponent(path)}`

  it('plays a video from the raw route with its controls', async () => {
    stubEnvelope({ name: 'clip.mp4', kind: 'video', size: 5_000_000_000 })
    const view = mount({ path: '/w/proj/clip.mp4' })
    const video = await view.findByLabelText('clip.mp4') as HTMLVideoElement
    expect(video.tagName).toBe('VIDEO')
    expect(video.getAttribute('src')).toBe(raw('/w/proj/clip.mp4'))
    expect(video.controls).toBe(true)
    expect(view.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(view.queryByRole('button', { name: 'View source' })).toBeNull()
  })

  it('plays sound from the raw route with its controls', async () => {
    stubEnvelope({ name: 'song.mp3', kind: 'audio', size: 10 })
    const view = mount({ path: '/w/proj/song.mp3' })
    const audio = await view.findByLabelText('song.mp3') as HTMLAudioElement
    expect(audio.tagName).toBe('AUDIO')
    expect(audio.getAttribute('src')).toBe(raw('/w/proj/song.mp3'))
    expect(audio.controls).toBe(true)
  })

  it('says so when a video cannot play, and opens it in its own app', async () => {
    const calls = stubEnvelope({ name: 'take.mov', kind: 'video', size: 10 })
    const view = mount({ path: '/w/proj/take.mov' })
    fireEvent.error(await view.findByLabelText('take.mov'))
    expect(view.getByRole('alert').textContent).toContain('IDEalize cannot play this file.')
    expect(view.queryByLabelText('take.mov')).toBeNull()
    // One way out, in the notice: the toolbar's copy of the button steps aside.
    const buttons = view.getAllByRole('button', { name: 'Open in its own app' })
    expect(buttons).toHaveLength(1)
    fireEvent.click(buttons[0]!)
    await waitFor(() => { expect(calls.find(call => call.url === '/idealize/bar/open')?.body).toEqual({ path: '/w/proj/take.mov' }) })
    expect(await view.findByText('Opened in its default app')).toBeTruthy()
  })

  it('says so when sound cannot play and no other app opens it either', async () => {
    stubEnvelope({ name: 'odd.ogg', kind: 'audio', size: 10 }, () => Promise.resolve(jsonResponse({ error: 'no application' }, 422)))
    const view = mount({ path: '/w/proj/odd.ogg' })
    fireEvent.error(await view.findByLabelText('odd.ogg'))
    fireEvent.click(view.getByRole('button', { name: 'Open in its own app' }))
    expect(await view.findByText('No other app could open this file.')).toBeTruthy()
  })

  it('reports an unreachable host the same way', async () => {
    stubEnvelope({ name: 'brief.pdf', kind: 'pdf', size: 10 }, () => Promise.reject(new Error('offline')))
    const view = mount({ path: '/w/proj/brief.pdf' })
    fireEvent.click(await view.findByRole('button', { name: 'Open in its own app' }))
    expect(await view.findByText('No other app could open this file.')).toBeTruthy()
  })

  it('shows a PDF in a frame, never an embed, with its own app one press away', async () => {
    const calls = stubEnvelope({ name: 'brief.pdf', kind: 'pdf', size: 90_000_000 })
    const view = mount({ path: '/w/proj/brief.pdf' })
    const frame = await view.findByTitle('brief.pdf') as HTMLIFrameElement
    expect(frame.tagName).toBe('IFRAME')
    expect(frame.getAttribute('src')).toBe(raw('/w/proj/brief.pdf'))
    // A sandboxed frame would stop Chromium's PDF viewer.
    expect(frame.hasAttribute('sandbox')).toBe(false)
    expect(view.container.querySelector('embed, object')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Open in its own app' }))
    await waitFor(() => { expect(calls.some(call => call.url === '/idealize/bar/open')).toBe(true) })
  })

  it('shows an HTML page in a frame with everything switched off, and its source on request', async () => {
    stubEnvelope({ name: 'index.html', kind: 'page', size: 21, text: '<h1>Hello there</h1>' })
    const view = mount({ path: '/w/proj/index.html' })
    const frame = await view.findByTitle('index.html') as HTMLIFrameElement
    expect(frame.getAttribute('src')).toBe(raw('/w/proj/index.html'))
    // An empty sandbox: no allow-scripts and no allow-same-origin.
    expect(frame.getAttribute('sandbox')).toBe('')
    expect(view.queryByRole('button', { name: 'Open in its own app' })).toBeNull()

    const toggle = view.getByRole('button', { name: 'View source' })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(toggle)
    expect(view.queryByTitle('index.html')).toBeNull()
    await waitFor(() => { expect(view.container.textContent).toContain('Hello there') })
    const back = view.getByRole('button', { name: 'View page' })
    expect(back.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(back)
    expect(view.getByTitle('index.html')).toBeTruthy()
  })

  it('edits a page from its source and comes back to the page', async () => {
    const calls = stubEnvelope({ name: 'index.html', kind: 'page', size: 21, text: '<h1>Hello there</h1>' })
    const view = mount({ path: '/w/proj/index.html' })
    fireEvent.click(await view.findByRole('button', { name: 'Edit' }))
    // The toggle steps aside while the editor is up.
    expect(view.queryByRole('button', { name: 'View source' })).toBeNull()
    const editor = view.getByRole('textbox', { name: 'Edit' }) as HTMLTextAreaElement
    expect(editor.value).toBe('<h1>Hello there</h1>')
    fireEvent.change(editor, { target: { value: '<h1>Hi</h1>' } })
    fireEvent.click(view.getByRole('button', { name: 'Save' }))
    await waitFor(() => { expect(calls.find(call => call.url === '/idealize/bar/write')?.body).toEqual({ path: '/w/proj/index.html', text: '<h1>Hi</h1>', expectedSize: 21 }) })
    expect(await view.findByTitle('index.html')).toBeTruthy()
  })

  it('offers no Edit on a page whose source was cut short', async () => {
    stubEnvelope({ name: 'big.html', kind: 'page', size: 900_000, text: '<p>', truncated: true })
    const view = mount({ path: '/w/proj/big.html' })
    await view.findByTitle('big.html')
    expect(view.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(view.getByText('Large file — showing the first part')).toBeTruthy()
  })

  it('lays a CSV file out as a table, quoted fields and all, and shows its text on request', async () => {
    stubEnvelope({ name: 'people.csv', kind: 'text', size: 60, text: 'name,note\r\n"Lovelace, Ada","first\nprogrammer"\r\nGrace,\r\n' })
    const view = mount({ path: '/w/proj/people.csv' })
    const table = await view.findByRole('table')
    expect([...table.querySelectorAll('th')].map(cell => cell.textContent)).toEqual(['name', 'note'])
    expect([...table.querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent)))
      .toEqual([['Lovelace, Ada', 'first\nprogrammer'], ['Grace', '']])
    expect(view.queryByRole('status')).toBeNull()

    fireEvent.click(view.getByRole('button', { name: 'View source' }))
    expect(view.queryByRole('table')).toBeNull()
    await waitFor(() => { expect(view.container.textContent).toContain('"Lovelace, Ada"') })
    fireEvent.click(view.getByRole('button', { name: 'View table' }))
    expect(view.getByRole('table')).toBeTruthy()
    // A table is still text: it can be edited.
    expect(view.getByRole('button', { name: 'Edit' })).toBeTruthy()
  })

  it('stops a long table at 1,000 rows and says so', async () => {
    const text = Array.from({ length: 1200 }, (_, line) => `row ${String(line)},x`).join('\n')
    stubEnvelope({ name: 'long.csv', kind: 'text', size: text.length, text })
    const view = mount({ path: '/w/proj/long.csv' })
    const table = await view.findByRole('table')
    expect(table.querySelectorAll('tr')).toHaveLength(1000)
    expect(view.getByRole('status').textContent).toBe('The table shows the first 1,000 rows.')
  })

  it('says a table was cut short when the file was too large to read whole', async () => {
    stubEnvelope({ name: 'huge.csv', kind: 'text', size: 900_000, text: 'a,b\n1,2\n3,', truncated: true })
    const view = mount({ path: '/w/proj/huge.csv' })
    await view.findByRole('table')
    expect(view.getByRole('status').textContent).toBe('This file is large, so the table shows only the first part.')
    // One notice, not two: the table's own replaces the general one.
    expect(view.queryByText('Large file — showing the first part')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'View source' }))
    expect(view.getByText('Large file — showing the first part')).toBeTruthy()
  })

  it('says an empty CSV file has no rows', async () => {
    stubEnvelope({ name: 'empty.csv', kind: 'text', size: 0, text: '' })
    const view = mount({ path: '/w/proj/empty.csv' })
    expect(await view.findByText('This file has no rows.')).toBeTruthy()
    expect(view.queryByRole('table')).toBeNull()
  })

  it('never draws the next file with the previous file\'s player', async () => {
    stubEnvelope({ name: 'tune.mp3', kind: 'audio', size: 10 })
    const view = mount({ path: '/w/proj/tune.mp3' })
    const player = await view.findByLabelText('tune.mp3')
    expect(player.getAttribute('src')).toContain('tune.mp3')
    // The next file's answer never arrives, so the viewer stays between the two.
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)))
    const props: Props = { path: '/w/proj/page.html', canReveal: true, onClose: vi.fn(), onAddToChat: vi.fn(() => true), t }
    view.rerender(<FileViewer {...props} />)
    expect(view.container.querySelector('audio')).toBeNull()
    expect(view.container.querySelector('[src*="page.html"]')).toBeNull()
  })

  it('forgets a failed video and a source view when another file opens', async () => {
    stubEnvelope({ name: 'clip.mp4', kind: 'video', size: 10 })
    const view = mount({ path: '/w/proj/clip.mp4' })
    fireEvent.error(await view.findByLabelText('clip.mp4'))
    expect(view.getByRole('alert')).toBeTruthy()
    const props: Props = { path: '/w/proj/other.mp4', canReveal: true, onClose: vi.fn(), onAddToChat: vi.fn(() => true), t }
    view.rerender(<FileViewer {...props} />)
    await waitFor(() => { expect(view.queryByRole('alert')).toBeNull() })
    expect(await view.findByLabelText('clip.mp4')).toBeTruthy()
  })
})

describe('FileViewer as the Notes scratchpad', () => {
  it('opens in the editor, saves as you type, and previews after the last write', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const writes: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.startsWith('/idealize/bar/file?')) return Promise.resolve(jsonResponse({ name: 'Notes.md', kind: 'text', size: 9, text: '# Notes\n\n' }))
      if (url === '/idealize/bar/write') {
        const body = JSON.parse(init?.body as string) as { text: string }
        writes.push(body)
        return Promise.resolve(jsonResponse({ ok: true, size: body.text.length }))
      }
      throw new Error(`unrouted fetch: ${url}`)
    }))
    const onNewNote = vi.fn()
    const view = mount({ path: '/vault/Notes/Notes.md', onNewNote })
    // No Edit to press: the note is already in the editor, with no Save or Cancel.
    const editor = await view.findByRole('textbox', { name: 'Edit' }) as HTMLTextAreaElement
    expect(editor.value).toBe('# Notes\n\n')
    expect(view.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(view.queryByRole('button', { name: 'Cancel' })).toBeNull()
    fireEvent.change(editor, { target: { value: '# Notes\n\nidea' } })
    fireEvent.change(editor, { target: { value: '# Notes\n\nidea one' } })
    expect(writes).toEqual([])
    await vi.advanceTimersByTimeAsync(NOTE_SAVE_DELAY_MS)
    // One write once typing pauses, carrying the size it was loaded at.
    await waitFor(() => { expect(writes).toEqual([{ path: '/vault/Notes/Notes.md', text: '# Notes\n\nidea one', expectedSize: 9 }]) })
    expect(await view.findByText('Saved')).toBeTruthy()
    fireEvent.change(editor, { target: { value: '# Notes\n\nidea one, two' } })
    // Preview writes what the pause has not yet saved, then shows the rendered note.
    fireEvent.click(view.getByRole('button', { name: 'Preview' }))
    await waitFor(() => { expect(view.queryByRole('textbox')).toBeNull() })
    expect(writes[1]).toEqual({ path: '/vault/Notes/Notes.md', text: '# Notes\n\nidea one, two', expectedSize: 17 })
    expect(view.getByText('idea one, two')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'New note' }))
    expect(onNewNote).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('writes the last keystrokes when the note closes mid-pause', async () => {
    const writes: unknown[] = []
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.startsWith('/idealize/bar/file?')) return Promise.resolve(jsonResponse({ name: 'Notes.md', kind: 'text', size: 0, text: '' }))
      if (url === '/idealize/bar/write') {
        writes.push(JSON.parse(init?.body as string))
        return Promise.resolve(jsonResponse({ ok: true, size: 4 }))
      }
      throw new Error(`unrouted fetch: ${url}`)
    }))
    const view = mount({ path: '/vault/Notes/Notes.md', onNewNote: vi.fn() })
    fireEvent.change(await view.findByRole('textbox', { name: 'Edit' }), { target: { value: 'gone' } })
    view.unmount()
    await waitFor(() => { expect(writes).toEqual([{ path: '/vault/Notes/Notes.md', text: 'gone', expectedSize: 0 }]) })
  })
})
