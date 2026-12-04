// @vitest-environment jsdom
/**
 * What an opened picture does with notes: a click drops a pin and a drag
 * marks an area, each typed at its mark; marks select, move and delete; the
 * notes outlive the enlarged view until they are sent; sending posts the one
 * message the tool reads and closes the view; and a version made from notes
 * switches back to its original. A clip and a sound carry no notes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { GalleryView, rawUrl } from '../src/client/GalleryView.tsx'
import type { GalleryViewProps } from '../src/client/GalleryView.tsx'
import type { GalleryRow, GalleryTurn } from '../src/client/contract.ts'
import { notesMessage } from '../src/client/notes.ts'

const t = ((key: string, values?: Record<string, unknown>) => values === undefined ? key : `${key} ${JSON.stringify(values)}`) as GalleryViewProps['t']

function row(overrides: Partial<GalleryRow> = {}): GalleryRow {
  return {
    callId: 'call-1',
    toolName: 'generate_image',
    artefactKind: 'image',
    prompt: 'a paper boat',
    settings: {},
    status: 'done',
    startedAt: 1_700_000_000_000,
    startSeq: 4,
    turn: 1,
    artefacts: [{ id: 'artefact-1', mediaType: 'image/png', bytes: 2048, relPath: 'Images/2026-12-02_artefact-1.png', archived: false }],
    ...overrides,
  }
}

function view(rows: readonly GalleryRow[], send: GalleryViewProps['send'] = vi.fn(async () => null), turns: readonly GalleryTurn[] = []) {
  const useSession = (<T,>(selector: (state: { views: { get: (target: string) => unknown } }) => T): T =>
    selector({ views: { get: () => ({ rows, turns }) } })) as unknown as GalleryViewProps['useSession']
  const props = { useSession, retry: vi.fn(async () => null), setDisposition: vi.fn(async () => null), send, kind: 'image', t }
  render(<GalleryView {...(props as unknown as GalleryViewProps)} />)
  return send
}

/** The picture drawn 200 by 100 at the page's corner, so a screen point reads as a fraction. */
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}) })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const open = (id = 'artefact-1'): void => { fireEvent.click(document.querySelector(`[data-gallery-open="${id}"]`)!) }
const layer = (): Element => document.querySelector('[data-note-layer]')!
const editorText = (): HTMLTextAreaElement => document.querySelector('[data-note-editor] textarea')!
const press = (x: number, y: number, button = 0): void => { fireEvent.mouseDown(layer(), { clientX: x, clientY: y, button }) }
const travel = (x: number, y: number): void => { fireEvent.mouseMove(layer(), { clientX: x, clientY: y }) }
const release = (x: number, y: number): void => { fireEvent.mouseUp(layer(), { clientX: x, clientY: y }) }
const click = (x: number, y: number): void => { press(x, y); release(x, y) }
const type = (text: string): void => { fireEvent.change(editorText(), { target: { value: text } }) }

/** Drop a pin at a screen point and write its note. */
function pin(x: number, y: number, text: string): void {
  click(x, y)
  type(text)
  fireEvent.keyDown(editorText(), { key: 'Enter' })
}

describe('notes on an opened picture', () => {
  it('says how to mark the picture until something is marked, and has nothing to send', () => {
    view([row()])
    open()
    expect(document.querySelector('[data-note-hint]')?.textContent).toBe('notes.hint')
    expect(document.querySelector('[data-notes]')?.textContent).toContain('notes.hint')
    const send = document.querySelector<HTMLButtonElement>('[data-notes-send]')!
    expect(send.textContent).toBe('notes.send.none')
    expect(send.disabled).toBe(true)
  })

  it('drops a pin on a click and types its note at the mark', () => {
    view([row()])
    open()
    click(40, 50)
    // The draft is drawn with the ring of the area it stands for, and the editor names its place.
    expect(document.querySelector('[data-note-draft]')?.textContent).toBe('1')
    expect(document.querySelector('[data-note-reach]')).not.toBeNull()
    expect(document.querySelector('[data-note-hint]')).toBeNull()
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('notes.where.point {"place":"notes.place.middle-left"}')
    const add = document.querySelector<HTMLButtonElement>('[data-note-add]')!
    expect(add.disabled).toBe(true)
    // An empty note is never added, and Shift+Enter is a new line.
    fireEvent.keyDown(editorText(), { key: 'Enter' })
    expect(document.querySelector('[data-note-editor]')).not.toBeNull()
    type('Remove the button')
    fireEvent.keyDown(editorText(), { key: 'Enter', shiftKey: true })
    expect(document.querySelector('[data-note]')).toBeNull()
    fireEvent.keyDown(editorText(), { key: 'a' })
    fireEvent.keyDown(editorText(), { key: 'Enter' })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    const noted = document.querySelector('[data-note="1"]')!
    expect(noted.hasAttribute('data-note-selected')).toBe(true)
    expect(noted.querySelector('textarea')?.value).toBe('Remove the button')
    const mark = document.querySelector<HTMLElement>('[data-note-mark="1"]')!
    expect(mark.style.left).toBe('20%')
    expect(mark.style.top).toBe('50%')
    expect(mark.hasAttribute('data-note-selected')).toBe(true)
    expect(document.querySelector('[data-notes-send]')?.textContent).toBe('notes.send.one')
  })

  it('marks an area on a drag, drawn while the pointer travels, and adds it from the button', () => {
    view([row()])
    open()
    press(120, 60)
    travel(180, 90)
    const drawn = document.querySelector<HTMLElement>('[data-note-draft]')!
    expect(drawn.style.left).toBe('60%')
    expect(drawn.style.width).toBe('30%')
    release(180, 90)
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('notes.where.area {"place":"notes.place.bottom-right"}')
    type('  Fix the spelling  ')
    fireEvent.click(document.querySelector('[data-note-add]')!)
    expect(document.querySelector('[data-note="1"] textarea')).toHaveProperty('value', 'Fix the spelling')
    expect(document.querySelector('[data-note="1"]')?.textContent).toContain('notes.where.area')
    const mark = document.querySelector<HTMLElement>('[data-note-mark="1"]')!
    expect(mark.style.height).toBe('30%')
    expect(mark.textContent).toBe('1')
  })

  it('drops the mark on Escape, on Cancel and on a press elsewhere, and keeps the picture open', () => {
    view([row()])
    open()
    click(40, 50)
    fireEvent.keyDown(editorText(), { key: 'Escape' })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    expect(document.querySelector('[data-gallery-enlarged]')).not.toBeNull()
    click(40, 50)
    fireEvent.click(document.querySelector('[data-note-cancel]')!)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    click(40, 50)
    press(150, 20)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    expect(document.querySelector('[data-note]')).toBeNull()
    // A click inside the editor is not a click on the backdrop.
    click(40, 50)
    fireEvent.click(document.querySelector('[data-note-editor]')!)
    expect(document.querySelector('[data-gallery-enlarged]')).not.toBeNull()
  })

  it('ignores the other mouse buttons and a pointer that only passes over', () => {
    view([row()])
    open()
    press(40, 50, 2)
    travel(90, 90)
    release(90, 90)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    // A drag that leaves the picture marks nothing.
    press(40, 50)
    fireEvent.mouseLeave(layer())
    release(90, 90)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
  })

  it('selects a mark on a press and moves it on a drag, without marking anything new', () => {
    view([row()])
    open()
    pin(40, 50, 'first')
    pin(160, 20, 'second')
    expect(document.querySelector('[data-note="2"]')?.hasAttribute('data-note-selected')).toBe(true)
    const first = (): HTMLElement => document.querySelector<HTMLElement>('[data-note-mark="1"]')!
    fireEvent.mouseDown(first(), { clientX: 40, clientY: 50, button: 0 })
    expect(document.querySelector('[data-note="1"]')?.hasAttribute('data-note-selected')).toBe(true)
    travel(60, 40)
    expect(first().style.left).toBe('30%')
    expect(first().style.top).toBe('40%')
    release(60, 40)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    expect(document.querySelectorAll('[data-note]')).toHaveLength(2)
  })

  it('edits a note in place, selects it from the list and deletes it', () => {
    view([row()])
    open()
    pin(40, 50, 'first')
    pin(160, 20, 'second')
    const firstText = document.querySelector<HTMLTextAreaElement>('[data-note="1"] textarea')!
    fireEvent.focus(firstText)
    expect(document.querySelector('[data-note="1"]')?.hasAttribute('data-note-selected')).toBe(true)
    fireEvent.change(firstText, { target: { value: 'first, warmer' } })
    expect(document.querySelector<HTMLTextAreaElement>('[data-note="1"] textarea')!.value).toBe('first, warmer')
    // Escape while typing a note leaves the picture open.
    fireEvent.keyDown(firstText, { key: 'Escape' })
    expect(document.querySelector('[data-gallery-enlarged]')).not.toBeNull()
    fireEvent.click(document.querySelector('[data-note="2"]')!)
    expect(document.querySelector('[data-note="2"]')?.hasAttribute('data-note-selected')).toBe(true)
    expect(document.querySelector('[data-notes-send]')?.textContent).toBe('notes.send.many {"count":2}')
    // A note emptied of its text holds the send back.
    fireEvent.change(document.querySelector('[data-note="2"] textarea')!, { target: { value: ' ' } })
    expect(document.querySelector<HTMLButtonElement>('[data-notes-send]')!.disabled).toBe(true)
    fireEvent.click(document.querySelector('[data-note-delete="2"]')!)
    expect(document.querySelectorAll('[data-note]')).toHaveLength(1)
    expect(document.querySelector<HTMLButtonElement>('[data-notes-send]')!.disabled).toBe(false)
  })

  it('keeps the notes when the picture is closed and opened again', () => {
    view([row()])
    open()
    pin(40, 50, 'first')
    fireEvent.click(document.querySelector('[data-gallery-close]')!)
    expect(document.querySelector('[data-note]')).toBeNull()
    open()
    expect(document.querySelector<HTMLTextAreaElement>('[data-note="1"] textarea')!.value).toBe('first')
  })

  it('sends the notes as the message the tool reads, then closes the picture and clears them', async () => {
    const send = view([row()])
    open()
    const image = document.querySelector<HTMLImageElement>('[data-note-stage] img')!
    Object.defineProperty(image, 'naturalWidth', { value: 400 })
    Object.defineProperty(image, 'naturalHeight', { value: 200 })
    fireEvent.load(image)
    pin(40, 50, 'Remove the button')
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    expect(document.querySelector('[data-notes-send]')?.textContent).toBe('notes.sending')
    expect(send).toHaveBeenCalledWith(notesMessage(
      { reference: 'artefact-1', label: 'Images/2026-12-02_artefact-1.png' },
      [{ id: 1, text: 'Remove the button', point: { x: 0.2, y: 0.5 } }],
      2,
    ))
    await waitFor(() => { expect(document.querySelector('[data-gallery-enlarged]')).toBeNull() })
    open()
    expect(document.querySelector('[data-note]')).toBeNull()
  })

  it('says when the notes could not be sent and keeps them', async () => {
    view([row()], vi.fn(async () => 'the session is unavailable'))
    open()
    // A picture that reports no size counts as square.
    fireEvent.load(document.querySelector('[data-note-stage] img')!)
    pin(40, 50, 'Remove the button')
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    await waitFor(() => { expect(document.querySelector('[data-notes-failed]')?.textContent).toBe('notes.send.failed') })
    expect(document.querySelector('[data-notes-send]')?.textContent).toBe('notes.send.one')
    expect(document.querySelector('[data-note="1"]')).not.toBeNull()
  })

  it('leaves a closed picture alone when its send is refused afterwards', async () => {
    let refuse: (reason: string) => void = () => undefined
    view([row()], vi.fn(() => new Promise<string | null>((done) => { refuse = done })))
    open()
    pin(40, 50, 'Remove the button')
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelector('[data-gallery-enlarged]')).toBeNull()
    await act(async () => { refuse('the session is unavailable') })
    open()
    expect(document.querySelector('[data-note="1"]')).not.toBeNull()
    expect(document.querySelector('[data-notes-failed]')).toBeNull()
  })

  it('reads a press as a fraction of the picture even before the picture has a size', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) })
    view([row()])
    open()
    pin(40, 50, 'anywhere')
    expect(document.querySelector<HTMLElement>('[data-note-mark="1"]')!.style.left).toBe('100%')
  })
})

describe('a version made from notes', () => {
  it('switches between the new version and the picture it was made from', () => {
    view([row({ settings: { basedOn: 'artefact-0' } })])
    open()
    const image = (): HTMLImageElement => document.querySelector<HTMLImageElement>('[data-note-stage] img')!
    const toggle = document.querySelector<HTMLButtonElement>('[data-gallery-original]')!
    expect(toggle.textContent).toBe('notes.original.show')
    expect(image().getAttribute('src')).toBe(rawUrl('artefact-1'))
    fireEvent.click(toggle)
    expect(image().getAttribute('src')).toBe(rawUrl('artefact-0'))
    expect(toggle.textContent).toBe('notes.original.hide')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    // The marks belong to the new version, so they leave with it.
    expect(document.querySelector('[data-note-layer]')).toBeNull()
    fireEvent.click(toggle)
    expect(image().getAttribute('src')).toBe(rawUrl('artefact-1'))
    expect(document.querySelector('[data-note-layer]')).not.toBeNull()
  })

  it('offers no original for a picture made from a prompt, and gives a clip its own view', () => {
    view([
      row(),
      row({ callId: 'call-2', artefactKind: 'video', startSeq: 6, artefacts: [{ id: 'artefact-2', mediaType: 'video/mp4', bytes: 9, relPath: 'Video/a.mp4', archived: false }] }),
    ])
    open()
    expect(document.querySelector('[data-gallery-original]')).toBeNull()
    fireEvent.click(document.querySelector('[data-gallery-close]')!)
    open('artefact-2')
    expect(document.querySelector('[data-gallery-player]')).not.toBeNull()
    expect(document.querySelector('[data-gallery-original]')).toBeNull()
    expect(document.querySelector('[data-note-layer]')).toBeNull()
    expect(document.querySelector('[data-clip-layer]')).not.toBeNull()
  })

  it('opens a file that is neither picture, clip nor sound with its type and no notes', () => {
    view([row({ artefacts: [{ id: 'artefact-3', mediaType: 'application/pdf', bytes: 9, relPath: 'Files/a.pdf', archived: false }] })])
    open('artefact-3')
    expect(document.querySelector('[data-gallery-enlarged] [data-gallery-file="artefact-3"]')?.textContent).toBe('application/pdf')
    expect(document.querySelector('[data-notes]')).toBeNull()
    expect(document.querySelector('[data-note-layer]')).toBeNull()
  })

  it('shows the person their notes while the model thinks, without the tag meant for the tool', () => {
    const message = notesMessage({ reference: 'artefact-1', label: 'Images/a.png' }, [{ id: 1, text: 'Warmer light', area: { x: 0, y: 0, w: 0.5, h: 0.5 } }], 1)
    view([], undefined, [{ turn: 2, startSeq: 9, startedAt: 1, prompt: message, phase: 'thinking', callIds: [], reply: '' }])
    const shown = screen.getByText(/Warmer light/)
    expect(shown.textContent).not.toContain('[notes')
    expect(shown.getAttribute('title')).not.toContain('[notes')
  })
})
