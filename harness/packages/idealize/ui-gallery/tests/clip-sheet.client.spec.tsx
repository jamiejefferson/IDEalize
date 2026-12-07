// @vitest-environment jsdom
/**
 * What an opened clip does: it plays with its own Play and clock and shows a
 * filmstrip of its frames; a drag along the filmstrip marks a section, a
 * click on the picture pauses the clip and drops a pin at that moment and
 * position, a click on the picture while a section is picked points that
 * section at one thing, and `N` drops a note at the playhead; marks select,
 * move, stretch by an edge and delete; the notes outlive the view until sent;
 * and sending posts the one message the tool reads and closes the view.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { GalleryView, rawUrl } from '../src/client/GalleryView.tsx'
import type { GalleryViewProps } from '../src/client/GalleryView.tsx'
import type { GalleryRow } from '../src/client/contract.ts'
import { ClipSheet, clipWhere, NO_CLIP_NOTES, STRIP_FRAMES } from '../src/client/ClipNotes.tsx'
import type { ClipNotesOf } from '../src/client/ClipNotes.tsx'
import { clipNotesMessage } from '../src/client/clip-notes.ts'
import { GALLERY_SHEET } from './sheet.client.ts'

const t = ((key: string, values?: Record<string, unknown>) => values === undefined ? key : `${key} ${JSON.stringify(values)}`) as GalleryViewProps['t']

/** Every box is 400 by 200 at the page's corner: with a 40 second clip, 10 pixels along the filmstrip are one second. */
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 50, width: 400, height: 200, right: 400, bottom: 250, x: 0, y: 50, toJSON: () => ({}) })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    fireEvent.play(this)
    return Promise.resolve()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) { fireEvent.pause(this) })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/** The sheet with its held notes kept as the grid keeps them. */
function Held({ send, close, start }: { send: (text: string) => Promise<string | null>; close: () => void; start: ClipNotesOf }) {
  const [held, setHeld] = useState(start)
  return (
    <ClipSheet
      id="v1" src="/raw/v1" prompt="a harbour at dawn" label="Video/v1.mp4" held={held} hold={setHeld}
      send={send} close={close} details={<p data-test-details="">details</p>} t={t}
    />
  )
}

const player = (): HTMLVideoElement => document.querySelector('[data-gallery-player]')!

/** Tell the sheet the clip has loaded: 40 seconds long and, unless told otherwise, twice as wide as it is tall. */
function loaded(on: HTMLVideoElement = player(), size = { width: 800, height: 400 }, duration = 40): void {
  Object.defineProperty(on, 'duration', { configurable: true, value: duration })
  Object.defineProperty(on, 'videoWidth', { configurable: true, value: size.width })
  Object.defineProperty(on, 'videoHeight', { configurable: true, value: size.height })
  fireEvent.loadedMetadata(on)
}

function sheet(options: { send?: (text: string) => Promise<string | null>; start?: ClipNotesOf; load?: boolean } = {}) {
  const send = vi.fn(options.send ?? (async () => null))
  const close = vi.fn()
  const shown = render(<Held send={send} close={close} start={options.start ?? NO_CLIP_NOTES} />)
  if (options.load !== false) loaded()
  return { send, close, ...shown }
}

const track = (): Element => document.querySelector('[data-clip-track]')!
const layer = (): Element => document.querySelector('[data-clip-layer]')!
const editorText = (): HTMLTextAreaElement => document.querySelector('[data-note-editor] textarea')!
const press = (x: number, on: Element = track(), button = 0): void => { fireEvent.mouseDown(on, { clientX: x, button }) }
const travel = (x: number): void => { fireEvent.mouseMove(track(), { clientX: x }) }
const release = (x: number): void => { fireEvent.mouseUp(track(), { clientX: x }) }
const drag = (from: number, to: number): void => { press(from); travel(to); release(to) }
/** Click the picture at a point given in pixels of its 400 by 200 box. */
const point = (x: number, y: number, on: Element = layer()): void => { fireEvent.click(on, { clientX: x, clientY: 50 + y }) }
const playAt = (seconds: number): void => {
  player().currentTime = seconds
  fireEvent.timeUpdate(player())
}
const add = (text: string): void => {
  fireEvent.change(editorText(), { target: { value: text } })
  fireEvent.click(document.querySelector('[data-note-add]')!)
}
const sections = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-clip-track] [data-sound-section], [data-clip-track] [data-note-draft]')]
const pins = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-clip-layer] [data-clip-pin], [data-clip-layer] [data-note-draft]')]
const playhead = (): HTMLElement | null => document.querySelector('[data-clip-playhead]')
const where = (): string[] => [...document.querySelectorAll('[data-note] > div > div')].map(node => node.textContent ?? '')
const rule = (selector: string): string => new RegExp(`\\${selector} \\{([^}]*)\\}`).exec(GALLERY_SHEET)?.[1] ?? ''

describe('an opened clip', () => {
  it('waits for the clip before it draws frames or takes a mark', () => {
    sheet({ load: false })
    expect(document.querySelectorAll('[data-clip-frame]')).toHaveLength(0)
    expect(playhead()).toBeNull()
    expect(document.querySelector('[data-clip-clock]')?.textContent).toBe('0:00 / 0:00')
    drag(40, 90)
    point(100, 100)
    fireEvent.keyDown(window, { key: 'n' })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    // A clip whose length or size the browser cannot tell stays unmarked.
    loaded(player(), { width: 0, height: 0 }, Number.NaN)
    expect(playhead()).toBeNull()
  })

  it('shows a filmstrip of evenly spaced frames, its clock, the hint and what stays untouched', () => {
    sheet()
    const frames = [...document.querySelectorAll<HTMLVideoElement>('[data-clip-frame]')]
    expect(frames).toHaveLength(STRIP_FRAMES)
    expect(frames[0]?.getAttribute('src')).toBe('/raw/v1#t=2.00')
    expect(frames.at(-1)?.getAttribute('src')).toBe('/raw/v1#t=38.00')
    expect(frames.every(frame => frame.muted && frame.getAttribute('preload') === 'metadata' && !frame.hasAttribute('controls'))).toBe(true)
    expect(document.querySelector('[data-clip-clock]')?.textContent).toBe('0:00 / 0:40')
    expect(document.querySelector('[data-note-hint]')?.textContent).toBe('clip.notes.hint')
    expect(document.querySelector('[data-notes] p')?.textContent).toBe('clip.notes.hint')
    expect(document.querySelector('[data-notes]')?.textContent).toContain('clip.notes.keep')
    expect(document.querySelector('[data-test-details]')).not.toBeNull()
    // The clip gives up height to the filmstrip and the bar, and the frames never take the pointer.
    expect(rule('.clipVideo')).toContain('max-height: calc(80vh - 170px)')
    expect(rule('.clipFrames')).toContain('pointer-events: none')
  })

  it('plays and pauses from its own button and follows the player\'s clock', () => {
    sheet()
    const button = document.querySelector<HTMLButtonElement>('[data-clip-play]')!
    expect(button.textContent).toBe('sound.play')
    fireEvent.click(button)
    expect(button.textContent).toBe('sound.pause')
    expect(button.getAttribute('aria-pressed')).toBe('true')
    playAt(10)
    expect(document.querySelector('[data-clip-clock]')?.textContent).toBe('0:10 / 0:40')
    expect(playhead()?.style.left).toBe('25%')
    fireEvent.click(button)
    expect(button.textContent).toBe('sound.play')
  })

  it('moves the playhead on a click along the filmstrip and lets go of the picked note', () => {
    sheet({ start: { notes: [{ id: 1, text: 'x', section: { start: 4, end: 9 } }], nextId: 2 } })
    fireEvent.click(document.querySelector('[data-note="1"]')!)
    expect(player().currentTime).toBe(4)
    expect(sections()[0]?.hasAttribute('data-note-selected')).toBe(true)
    drag(200, 200)
    expect(player().currentTime).toBe(20)
    expect(playhead()?.style.left).toBe('50%')
    expect(sections()[0]?.hasAttribute('data-note-selected')).toBe(false)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    // A note that has gone is not sought.
    fireEvent.click(document.querySelector('[data-note-delete="1"]')!)
    expect(where()).toEqual([])
  })

  it('moves through the clip on a drag of the playhead, and marks nothing', () => {
    const captured: number[] = []
    Element.prototype.setPointerCapture = (id: number) => { captured.push(id) }
    Element.prototype.releasePointerCapture = (id: number) => { captured.push(-id) }
    sheet()
    const grip = document.querySelector<HTMLElement>('[data-playhead-grip]')!
    expect(grip.getAttribute('role')).toBe('slider')
    // A move with nothing held is the pointer passing over.
    fireEvent.pointerMove(grip, { clientX: 300 })
    expect(player().currentTime).toBe(0)
    // Another button is not a hold.
    fireEvent.pointerDown(grip, { clientX: 0, button: 2, pointerId: 7 })
    expect(grip.hasAttribute('data-playhead-held')).toBe(false)
    fireEvent.mouseDown(grip, { clientX: 0, button: 0 })
    fireEvent.pointerDown(grip, { clientX: 0, button: 0, pointerId: 7 })
    expect(grip.hasAttribute('data-playhead-held')).toBe(true)
    fireEvent.pointerMove(grip, { clientX: 100 })
    expect(player().currentTime).toBe(10)
    expect(playhead()?.style.left).toBe('25%')
    // Past the filmstrip's end the playhead stops at the clip's end.
    fireEvent.pointerMove(grip, { clientX: 900 })
    expect(player().currentTime).toBe(40)
    fireEvent.pointerUp(grip, { clientX: 900, pointerId: 7 })
    fireEvent.mouseUp(grip, { clientX: 900 })
    fireEvent.click(grip, { clientX: 900 })
    expect(captured).toEqual([7, -7])
    expect(grip.hasAttribute('data-playhead-held')).toBe(false)
    expect(sections()).toEqual([])
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    // The arrow keys step a hundredth of the clip; other keys are left alone.
    fireEvent.keyDown(grip, { key: 'ArrowLeft' })
    expect(player().currentTime).toBeCloseTo(39.6)
    fireEvent.keyDown(grip, { key: 'ArrowRight' })
    fireEvent.keyDown(grip, { key: 'ArrowRight' })
    expect(player().currentTime).toBe(40)
    fireEvent.keyDown(grip, { key: 'a' })
    fireEvent.pointerDown(grip, { clientX: 0, button: 0, pointerId: 8 })
    fireEvent.pointerCancel(grip)
    expect(grip.hasAttribute('data-playhead-held')).toBe(false)
    // The note box keeps its padding inside its own width.
    expect(rule('.noteEditorText')).toContain('box-sizing: border-box')
  })

  it('marks a section with a drag along the filmstrip and takes its note', () => {
    sheet()
    press(40)
    travel(60)
    expect(sections()).toHaveLength(1)
    expect(document.querySelector('[data-note-hint]')).toBeNull()
    travel(90)
    release(90)
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('0:04 to 0:09')
    add('Make the sea rougher')
    expect(where()).toEqual(['0:04 to 0:09'])
    expect(sections()[0]?.style.left).toBe('10%')
    expect(sections()[0]?.style.width).toBe('12.5%')
    expect(sections()[0]?.hasAttribute('data-note-selected')).toBe(true)
  })

  it('pauses on a click on the picture and drops a pin at that moment and position', () => {
    sheet()
    fireEvent.click(document.querySelector('[data-clip-play]')!)
    playAt(14)
    point(100, 100)
    expect(document.querySelector('[data-clip-play]')?.textContent).toBe('sound.play')
    expect(pins()).toHaveLength(1)
    expect(pins()[0]?.hasAttribute('data-note-draft')).toBe(true)
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('at 0:14, notes.place.middle-left')
    // A second click while the note is being typed drops the mark.
    point(300, 20)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    expect(pins()).toHaveLength(0)
    point(100, 100)
    add('Remove the gull')
    expect(where()).toEqual(['at 0:14, notes.place.middle-left'])
    expect(pins()[0]?.style.left).toBe('25%')
    expect(pins()[0]?.style.top).toBe('50%')
    // The ring is the square the pin stands for: 9% of the width each side, and twice that share of the height.
    const reach = document.querySelector<HTMLElement>('[data-note-reach]')!
    expect([reach.style.left, reach.style.top, reach.style.width, reach.style.height]).toEqual(['16%', '32%', '18%', '36%'])
    // The dotted stretch on the filmstrip is the two seconds the moment stands for.
    expect(sections()[0]?.hasAttribute('data-sound-point')).toBe(true)
    expect(sections()[0]?.style.left).toBe('32.5%')
  })

  it('draws a pin only on the frames its note covers, or while its note is picked', () => {
    sheet({ start: { notes: [
      { id: 1, text: 'x', at: 14, point: { x: 0.25, y: 0.5 } },
      { id: 2, text: 'y', section: { start: 20, end: 24 } },
    ], nextId: 3 } })
    expect(pins()).toHaveLength(0)
    playAt(14.5)
    expect(pins()).toHaveLength(1)
    playAt(30)
    expect(pins()).toHaveLength(0)
    fireEvent.click(document.querySelector('[data-note="1"]')!)
    expect(player().currentTime).toBe(14)
    playAt(30)
    expect(pins()).toHaveLength(1)
    expect(pins()[0]?.hasAttribute('data-note-selected')).toBe(true)
    // A press on a pin picks its note.
    fireEvent.click(document.querySelector('[data-note="2"]')!)
    playAt(14)
    point(100, 100, pins()[0])
    expect(document.querySelector('[data-note="1"]')?.hasAttribute('data-note-selected')).toBe(true)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
  })

  it('points a picked section at one thing while one of its frames shows, and keeps it a section', () => {
    sheet({ start: { notes: [
      { id: 1, text: 'Turn the lamp on', section: { start: 20, end: 24 } },
      { id: 2, text: 'y', at: 30 },
    ], nextId: 3 } })
    const where = (): string[] => [...document.querySelectorAll('[data-note="1"] > div > div')].map(node => node.textContent ?? '')
    fireEvent.click(document.querySelector('[data-note="1"]')!)
    point(360, 20)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    expect(where()).toEqual(['0:20 to 0:24, notes.place.top-right'])
    expect(document.querySelector('[data-note="2"] > div > div')?.textContent).toBe('at 0:30')
    expect(pins()[0]?.style.left).toBe('90%')
    // A second click moves the position.
    point(40, 180)
    expect(where()).toEqual(['0:20 to 0:24, notes.place.bottom-left'])
    expect(pins()).toHaveLength(1)
    // Away from the section's frames, a click drops a new note of its own.
    playAt(5)
    point(200, 100)
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('at 0:05, notes.place.centre')
  })

  it('drops a note at the playhead on N, and not while typing or while a note is being typed', () => {
    sheet()
    playAt(12)
    fireEvent.keyDown(window, { key: 'N' })
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('at 0:12')
    fireEvent.keyDown(window, { key: 'n' })
    fireEvent.keyDown(editorText(), { key: 'n' })
    add('Hold this beat')
    // A key pressed on the page itself counts; other keys do nothing.
    fireEvent.keyDown(document.body, { key: 'x' })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    fireEvent.keyDown(document.body, { key: 'n' })
    expect(document.querySelector('[data-note-editor]')).not.toBeNull()
    fireEvent.click(document.querySelector('[data-note-cancel]')!)
    expect(where()).toEqual(['at 0:12'])
    expect(pins()).toHaveLength(0)
    fireEvent.keyDown(document.querySelector('[data-note="1"] textarea')!, { key: 'n' })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
  })

  it('moves a section, stretches it by an edge, and ignores other buttons', () => {
    sheet({ start: { notes: [
      { id: 1, text: 'x', section: { start: 4, end: 9 }, point: { x: 0.5, y: 0.5 } },
      { id: 2, text: 'y', at: 30 },
    ], nextId: 3 } })
    const where = (): string[] => [...document.querySelectorAll('[data-note="1"] > div > div')].map(node => node.textContent ?? '')
    press(60, sections()[0])
    travel(80)
    release(80)
    expect(where()).toEqual(['0:06 to 0:11, notes.place.centre'])
    expect(document.querySelector('[data-note="2"] > div > div')?.textContent).toBe('at 0:30')
    press(110, document.querySelector('[data-sound-edge="end"]')!)
    travel(150)
    release(150)
    expect(where()).toEqual(['0:06 to 0:15, notes.place.centre'])
    press(60, document.querySelector('[data-sound-edge="start"]')!)
    travel(40)
    release(40)
    expect(where()).toEqual(['0:04 to 0:15, notes.place.centre'])
    press(200, track(), 2)
    travel(300)
    release(300)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    // Leaving the filmstrip ends the gesture.
    press(200)
    travel(260)
    fireEvent.mouseLeave(track())
    release(260)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    travel(300)
    expect(sections()).toHaveLength(2)
  })

  it('drops an open mark on a press on the filmstrip, on Cancel and on Escape in the editor', () => {
    const { close } = sheet()
    drag(40, 90)
    press(200)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    drag(40, 90)
    fireEvent.click(document.querySelector('[data-note-cancel]')!)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    drag(40, 90)
    fireEvent.keyDown(editorText(), { key: 'Escape' })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    expect(close).not.toHaveBeenCalled()
  })

  it('edits and deletes a note in the list', () => {
    sheet({ start: { notes: [{ id: 1, text: 'x', at: 12 }, { id: 2, text: 'y', section: { start: 4, end: 9 } }], nextId: 3 } })
    fireEvent.change(document.querySelector('[data-note="2"] textarea')!, { target: { value: 'Brighter' } })
    expect(document.querySelector<HTMLTextAreaElement>('[data-note="2"] textarea')?.value).toBe('Brighter')
    expect(document.querySelector<HTMLTextAreaElement>('[data-note="1"] textarea')?.value).toBe('x')
    fireEvent.click(document.querySelector('[data-note-delete="1"]')!)
    expect(where()).toEqual(['0:04 to 0:09'])
  })

  it('sends one message with a section and a pinned moment, forgets the notes and closes', async () => {
    const { send, close } = sheet()
    drag(40, 90)
    add('Make the sea rougher')
    drag(140, 140)
    point(100, 100)
    add('Remove the gull')
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    await waitFor(() => { expect(close).toHaveBeenCalledTimes(1) })
    expect(send).toHaveBeenCalledWith(clipNotesMessage({ reference: 'v1', label: 'Video/v1.mp4' }, [
      { id: 1, text: 'Make the sea rougher', section: { start: 4, end: 9 } },
      { id: 2, text: 'Remove the gull', at: 14, point: { x: 0.25, y: 0.5 } },
    ], 40, 2))
    expect(send.mock.calls[0]?.[0]).toContain('[notes reference_video v1, change_only 4 9; 13 15 0.16 0.32 0.18 0.36]')
  })

  it('says so when the notes are refused, keeps them, and stays quiet once shut', async () => {
    let refuse: (reason: string) => void = () => undefined
    const { close, unmount } = sheet({
      send: () => new Promise<string | null>((resolve) => { refuse = resolve }),
      start: { notes: [{ id: 1, text: 'x', at: 12 }], nextId: 2 },
    })
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    expect(document.querySelector('[data-notes-send]')?.textContent).toBe('notes.sending')
    await act(async () => { refuse('busy') })
    expect(document.querySelector('[data-notes-failed]')).not.toBeNull()
    expect(where()).toEqual(['at 0:12'])
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    unmount()
    await act(async () => { refuse('busy') })
    expect(close).not.toHaveBeenCalled()
  })

  it('closes on Escape and on the backdrop, and not on a click inside', () => {
    const { close } = sheet()
    fireEvent.click(document.querySelector('[data-clip-stage]')!)
    expect(close).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(close).toHaveBeenCalledTimes(1)
    fireEvent.click(document.querySelector('[role="dialog"]')!)
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('labels a note by its time, and by its place when it has one', () => {
    expect(clipWhere({ at: 14 }, t)).toBe('at 0:14')
    expect(clipWhere({ section: { start: 4, end: 9 }, point: { x: 0.9, y: 0.9 } }, t)).toBe('0:04 to 0:09, notes.place.bottom-right')
  })
})

describe('a clip in the Studio grid', () => {
  const clip: GalleryRow = {
    callId: 'c-video',
    toolName: 'generate_video',
    artefactKind: 'video',
    prompt: 'a harbour at dawn',
    settings: {},
    status: 'done',
    startedAt: 1_700_000_000_000,
    startSeq: 4,
    turn: 1,
    artefacts: [{ id: 'v1', mediaType: 'video/mp4', bytes: 4096, relPath: 'Video/2026-12-04_v1.mp4', archived: false }],
  }

  function grid(send: GalleryViewProps['send'] = vi.fn(async () => null)) {
    const useSession = (<T,>(selector: (state: { views: { get: (target: string) => unknown } }) => T): T =>
      selector({ views: { get: () => ({ rows: [clip], turns: [] }) } })) as unknown as GalleryViewProps['useSession']
    const props = { useSession, retry: vi.fn(async () => null), setDisposition: vi.fn(async () => null), send, kind: 'video', t }
    render(<GalleryView {...(props as unknown as GalleryViewProps)} />)
    return send
  }

  it('opens from its tile or its Add notes action, with its copy, and keeps its notes while shut', async () => {
    const send = grid()
    const action = document.querySelector('[data-clip-open="v1"]')!
    expect(action.textContent).toBe('clip.notes.open')
    fireEvent.click(action)
    const dialog = document.querySelector('[data-gallery-enlarged="v1"]')!
    expect(dialog.querySelector('[data-clip-stage]')).not.toBeNull()
    expect(dialog.querySelector('[data-gallery-player]')?.getAttribute('src')).toBe(rawUrl('v1'))
    expect(dialog.querySelector('[data-gallery-detail="type"]')?.textContent).toBe('video/mp4')
    expect(dialog.querySelector('[data-gallery-detail="path"]')?.textContent).toBe('Video/2026-12-04_v1.mp4')
    expect(dialog.querySelector('[data-note-layer]')).toBeNull()
    loaded(dialog.querySelector<HTMLVideoElement>('[data-gallery-player]')!)
    drag(40, 90)
    add('Make the sea rougher')
    fireEvent.click(dialog.querySelector('[data-gallery-close]')!)
    expect(document.querySelector('[data-gallery-enlarged]')).toBeNull()
    fireEvent.click(document.querySelector('[data-gallery-open="v1"]')!)
    expect(where()).toEqual(['0:04 to 0:09'])
    loaded(document.querySelector<HTMLVideoElement>('[data-gallery-enlarged] [data-gallery-player]')!)
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    await waitFor(() => { expect(document.querySelector('[data-gallery-enlarged]')).toBeNull() })
    expect(send).toHaveBeenCalledWith(clipNotesMessage(
      { reference: 'v1', label: 'Video/2026-12-04_v1.mp4' }, [{ id: 1, text: 'Make the sea rougher', section: { start: 4, end: 9 } }], 40, 2,
    ))
  })
})
