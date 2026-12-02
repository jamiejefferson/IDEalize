// @vitest-environment jsdom
/**
 * Notes on a picture waiting in the chat box: the click the chat box announces
 * is taken, the picture opens with the notes layer, and Send hands the chat
 * box one message that names the picture by its place among the attachments.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { AttachedNotes, OPEN_PICTURE_EVENT } from '../src/client/AttachedNotes.tsx'
import type { OpenPictureDetail } from '../src/client/AttachedNotes.tsx'
import { notesMessage } from '../src/client/notes.ts'

const t = ((key: string, values?: Record<string, unknown>) => values === undefined ? key : `${key} ${JSON.stringify(values)}`) as never

/** Announce a click on a chat box thumbnail, as the chat box does. */
function announce(send: OpenPictureDetail['send'] = vi.fn(), index = 2): { taken: boolean; send: OpenPictureDetail['send'] } {
  const event = new CustomEvent<OpenPictureDetail>(OPEN_PICTURE_EVENT, { cancelable: true, detail: { src: 'blob:sketch', name: 'sketch.png', index, send } })
  let open = true
  act(() => { open = document.dispatchEvent(event) })
  return { taken: !open, send }
}

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}) })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const sheet = (): Element | null => document.querySelector('[data-attached-notes]')
const layer = (): Element => document.querySelector('[data-note-layer]')!
const editorText = (): HTMLTextAreaElement => document.querySelector('[data-note-editor] textarea')!

function pin(x: number, y: number, text: string): void {
  fireEvent.mouseDown(layer(), { clientX: x, clientY: y, button: 0 })
  fireEvent.mouseUp(layer(), { clientX: x, clientY: y })
  fireEvent.change(editorText(), { target: { value: text } })
  fireEvent.keyDown(editorText(), { key: 'Enter' })
}

describe('notes on a picture in the chat box', () => {
  it('leaves the click to the chat box while nothing is mounted', () => {
    expect(announce().taken).toBe(false)
    const { unmount } = render(<AttachedNotes t={t} />)
    unmount()
    expect(announce().taken).toBe(false)
  })

  it('takes the click and opens the picture with the notes layer', () => {
    render(<AttachedNotes t={t} />)
    expect(sheet()).toBeNull()
    expect(announce().taken).toBe(true)
    expect(sheet()?.getAttribute('aria-label')).toBe('notes.attached.title {"name":"sketch.png"}')
    expect(document.querySelector('[data-note-stage] img')?.getAttribute('src')).toBe('blob:sketch')
    expect(document.querySelector('[data-note-hint]')).not.toBeNull()
    expect(document.querySelector<HTMLButtonElement>('[data-notes-send]')!.disabled).toBe(true)
  })

  it('sends the notes with the picture, named by its place among the attachments, and closes', () => {
    render(<AttachedNotes t={t} />)
    const { send } = announce()
    const image = document.querySelector<HTMLImageElement>('[data-note-stage] img')!
    Object.defineProperty(image, 'naturalWidth', { value: 400 })
    Object.defineProperty(image, 'naturalHeight', { value: 200 })
    fireEvent.load(image)
    pin(40, 50, 'Remove the button')
    expect(document.querySelector('[data-notes-send]')?.textContent).toBe('notes.attached.send.one')
    fireEvent.mouseDown(layer(), { clientX: 120, clientY: 60, button: 0 })
    fireEvent.mouseMove(layer(), { clientX: 180, clientY: 90 })
    fireEvent.mouseUp(layer(), { clientX: 180, clientY: 90 })
    fireEvent.change(editorText(), { target: { value: 'Warmer' } })
    fireEvent.click(document.querySelector('[data-note-add]')!)
    expect(document.querySelector('[data-notes-send]')?.textContent).toBe('notes.attached.send.many {"count":2}')
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    const expected = notesMessage(
      { reference: 'attached:2', label: 'picture 2 attached to this message (sketch.png)' },
      [
        { id: 1, text: 'Remove the button', point: { x: 0.2, y: 0.5 } },
        { id: 2, text: 'Warmer', area: { x: 0.6, y: 0.6, w: 0.9 - 0.6, h: 0.9 - 0.6 } },
      ],
      2,
    )
    expect(send).toHaveBeenCalledWith(expected)
    expect(expected).toContain('[notes reference_image attached:2, change_only ')
    expect(sheet()).toBeNull()
  })

  it('edits, moves and deletes a note, and drops a mark that is cancelled', () => {
    render(<AttachedNotes t={t} />)
    announce()
    // A picture that reports no size counts as square.
    fireEvent.load(document.querySelector('[data-note-stage] img')!)
    pin(40, 50, 'first')
    pin(160, 20, 'second')
    fireEvent.change(document.querySelector('[data-note="1"] textarea')!, { target: { value: 'first, warmer' } })
    expect(document.querySelector<HTMLTextAreaElement>('[data-note="1"] textarea')!.value).toBe('first, warmer')
    fireEvent.mouseDown(document.querySelector('[data-note-mark="1"]')!, { clientX: 40, clientY: 50, button: 0 })
    fireEvent.mouseMove(layer(), { clientX: 60, clientY: 40 })
    fireEvent.mouseUp(layer(), { clientX: 60, clientY: 40 })
    expect(document.querySelector<HTMLElement>('[data-note-mark="1"]')!.style.left).toBe('30%')
    expect(document.querySelector<HTMLElement>('[data-note-mark="2"]')!.style.left).toBe('80%')
    fireEvent.click(document.querySelector('[data-note="2"]')!)
    fireEvent.click(document.querySelector('[data-note-delete="2"]')!)
    expect(document.querySelectorAll('[data-note]')).toHaveLength(1)
    fireEvent.mouseDown(layer(), { clientX: 150, clientY: 80, button: 0 })
    fireEvent.mouseUp(layer(), { clientX: 150, clientY: 80 })
    fireEvent.click(document.querySelector('[data-note-cancel]')!)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    fireEvent.mouseDown(layer(), { clientX: 150, clientY: 80, button: 0 })
    fireEvent.mouseUp(layer(), { clientX: 150, clientY: 80 })
    fireEvent.mouseDown(layer(), { clientX: 10, clientY: 10, button: 0 })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
  })

  it('closes on Escape, on Close and on the backdrop, and stays open for a click inside', () => {
    render(<AttachedNotes t={t} />)
    announce()
    fireEvent.click(document.querySelector('[data-note-stage]')!)
    fireEvent.keyDown(window, { key: 'a' })
    expect(sheet()).not.toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(sheet()).toBeNull()
    announce()
    fireEvent.click(document.querySelector('[data-attached-close]')!)
    expect(sheet()).toBeNull()
    announce()
    fireEvent.click(sheet()!)
    expect(sheet()).toBeNull()
  })
})
