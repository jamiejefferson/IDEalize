// @vitest-environment jsdom
/**
 * What an opened sound does: it reads and draws its waveform, or a flat line
 * when the sound cannot be decoded; a click moves the playhead and Play drives
 * the player; a drag marks a section and a double-click or `N` drops a point
 * note, each typed at its mark; marks select, move, stretch by an edge and
 * delete; the notes outlive the view until sent; and sending posts the one
 * message the tool reads and closes the view.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { GalleryView, rawUrl } from '../src/client/GalleryView.tsx'
import type { GalleryViewProps } from '../src/client/GalleryView.tsx'
import type { GalleryRow } from '../src/client/contract.ts'
import { loadWave, NO_SOUND_NOTES, SoundSheet, WAVE_BARS } from '../src/client/SoundNotes.tsx'
import type { SoundNotesOf, Wave } from '../src/client/SoundNotes.tsx'
import { soundNotesMessage } from '../src/client/sound-notes.ts'

const t = ((key: string, values?: Record<string, unknown>) => values === undefined ? key : `${key} ${JSON.stringify(values)}`) as GalleryViewProps['t']

/** The waveform drawn 400 wide at the page's corner: with a 40 second sound, 10 pixels are one second. */
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 50, width: 400, height: 180, right: 400, bottom: 230, x: 0, y: 50, toJSON: () => ({}) })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    fireEvent.play(this)
    return Promise.resolve()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) { fireEvent.pause(this) })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const WAVE: Wave = { peaks: Array.from({ length: WAVE_BARS }, (_unused, index) => (index % 10) / 10), duration: 40 }

/** The sheet with its held notes kept as the grid keeps them. */
function Held({ send, close, load, start = NO_SOUND_NOTES }: {
  send: (text: string) => Promise<string | null>
  close: () => void
  load: (src: string) => Promise<Wave>
  start?: SoundNotesOf
}) {
  const [held, setHeld] = useState(start)
  return (
    <SoundSheet
      id="a1" src="/raw/a1" prompt="rain on a tin roof" label="Sounds/a1.mp3" held={held} hold={setHeld}
      send={send} close={close} details={<p data-test-details="">details</p>} load={load} t={t}
    />
  )
}

async function sheet(options: {
  load?: (src: string) => Promise<Wave>
  send?: (text: string) => Promise<string | null>
  start?: SoundNotesOf
} = {}) {
  const send = vi.fn(options.send ?? (async () => null))
  const close = vi.fn()
  const load = vi.fn(options.load ?? (async () => WAVE))
  const shown = render(<Held send={send} close={close} load={load} start={options.start ?? NO_SOUND_NOTES} />)
  await act(async () => { await Promise.resolve() })
  return { send, close, load, ...shown }
}

const track = (): Element => document.querySelector('[data-sound-track]')!
const player = (): HTMLAudioElement => document.querySelector('audio')!
const editorText = (): HTMLTextAreaElement => document.querySelector('[data-note-editor] textarea')!
const press = (x: number, on: Element = track(), button = 0): void => { fireEvent.mouseDown(on, { clientX: x, button }) }
const travel = (x: number): void => { fireEvent.mouseMove(track(), { clientX: x }) }
const release = (x: number): void => { fireEvent.mouseUp(track(), { clientX: x }) }
const drag = (from: number, to: number): void => { press(from); travel(to); release(to) }
const add = (text: string): void => {
  fireEvent.change(editorText(), { target: { value: text } })
  fireEvent.click(document.querySelector('[data-note-add]')!)
}
const sections = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-sound-track] [data-sound-section], [data-sound-track] [data-note-draft]')]
const playhead = (): HTMLElement | null => document.querySelector('[data-sound-playhead]')
const where = (): string[] => [...document.querySelectorAll('[data-note] > div > div')].map(node => node.textContent ?? '')

describe('reading a sound\'s waveform', () => {
  it('fetches the bytes, decodes them and closes the decoder', async () => {
    const closed = vi.fn(() => Promise.resolve())
    const bytes = new ArrayBuffer(8)
    const decoded = { duration: 12.5, getChannelData: () => new Float32Array([0.5, -1, 0.25, 0]) } as unknown as AudioBuffer
    const decodeAudioData = vi.fn(async () => decoded)
    const wave = await loadWave('/raw/a1', {
      read: async src => ({ ok: src === '/raw/a1', arrayBuffer: async () => bytes }),
      context: () => ({ decodeAudioData, close: closed }),
    })
    expect(decodeAudioData).toHaveBeenCalledWith(bytes)
    expect(wave.duration).toBe(12.5)
    expect(wave.peaks).toHaveLength(WAVE_BARS)
    expect(Math.max(...wave.peaks)).toBe(1)
    expect(closed).toHaveBeenCalledOnce()
  })

  it('fails on a refused fetch, and on undecodable bytes still closes the decoder', async () => {
    const closed = vi.fn(() => Promise.resolve())
    const context = () => ({ decodeAudioData: () => Promise.reject(new Error('unknown format')), close: closed })
    await expect(loadWave('/raw/a1', { read: async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) }), context }))
      .rejects.toThrow('the sound could not be read')
    expect(closed).not.toHaveBeenCalled()
    await expect(loadWave('/raw/a1', { read: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }), context }))
      .rejects.toThrow('unknown format')
    expect(closed).toHaveBeenCalledOnce()
  })

  it('uses the browser\'s own fetch and decoder when given none', async () => {
    const fetched = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) }))
    vi.stubGlobal('fetch', fetched)
    vi.stubGlobal('AudioContext', class {
      decodeAudioData = async () => ({ duration: 3, getChannelData: () => new Float32Array([1]) })
      close = async () => undefined
    })
    expect((await loadWave('/raw/a2')).duration).toBe(3)
    expect(fetched).toHaveBeenCalledWith('/raw/a2')
  })
})

describe('an opened sound', () => {
  it('draws the waveform it read, with the details and an empty notes list beside it', async () => {
    const { load } = await sheet()
    expect(load).toHaveBeenCalledWith('/raw/a1')
    const wave = document.querySelector('[data-sound-wave]')!
    expect(wave.getAttribute('data-sound-wave')).toBe('peaks')
    expect(wave.getAttribute('viewBox')).toBe(`0 0 ${String(WAVE_BARS)} 100`)
    // A silent bar keeps a hairline 2 tall; the loudest bars are 83 tall.
    const path = wave.querySelector('path')!.getAttribute('d')!
    expect(path.startsWith('M0.15 49h0.7v2h-0.7z')).toBe(true)
    expect(path).toContain('M9.15 8.5h0.7v83h-0.7z')
    expect(document.querySelector('[data-sound-stage]')).not.toBeNull()
    expect(document.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('rain on a tin roof')
    expect(document.querySelector('[data-test-details]')).not.toBeNull()
    expect(document.querySelector('[data-sound-clock]')?.textContent).toBe('0:00 / 0:40')
    expect(document.querySelector('[data-note-hint]')?.textContent).toBe('sound.notes.hint')
    expect(document.querySelector('[data-notes] p')?.textContent).toBe('sound.notes.hint')
    expect(document.querySelector('[data-notes]')?.textContent).toContain('sound.notes.keep')
    expect(player().getAttribute('src')).toBe('/raw/a1')
    expect(playhead()?.style.left).toBe('0%')
  })

  it('keeps a flat line when the sound cannot be decoded, and is marked by the player\'s length', async () => {
    await sheet({ load: () => Promise.reject(new Error('unknown format')) })
    expect(document.querySelector('[data-sound-wave]')?.getAttribute('data-sound-wave')).toBe('flat')
    // No length yet: nothing can be marked and no playhead is drawn.
    drag(40, 90)
    fireEvent.doubleClick(track(), { clientX: 120 })
    fireEvent.keyDown(window, { key: 'n' })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    expect(playhead()).toBeNull()
    // A player that has not learned its length yet says so with NaN, which is ignored.
    fireEvent.loadedMetadata(player())
    expect(playhead()).toBeNull()
    Object.defineProperty(player(), 'duration', { configurable: true, value: 20 })
    fireEvent.loadedMetadata(player())
    expect(document.querySelector('[data-sound-clock]')?.textContent).toBe('0:00 / 0:20')
    drag(40, 100)
    add('More thunder')
    expect(where()).toEqual(['0:02 to 0:05'])
  })

  it('ignores a waveform that arrives after the view has gone', async () => {
    let arrive: (wave: Wave) => void = () => undefined
    const { unmount } = await sheet({ load: () => new Promise<Wave>((resolve) => { arrive = resolve }) })
    unmount()
    await act(async () => { arrive(WAVE) })
    expect(document.querySelector('[data-sound-wave]')).toBeNull()
  })

  it('moves the playhead on a click, follows the player, and plays and pauses', async () => {
    await sheet()
    press(100)
    release(100)
    expect(player().currentTime).toBe(10)
    expect(playhead()?.style.left).toBe('25%')
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    Object.defineProperty(player(), 'currentTime', { configurable: true, writable: true, value: 30 })
    fireEvent.timeUpdate(player())
    expect(playhead()?.style.left).toBe('75%')
    expect(document.querySelector('[data-sound-clock]')?.textContent).toBe('0:30 / 0:40')
    const play = document.querySelector<HTMLButtonElement>('[data-sound-play]')!
    expect(play.textContent).toBe('sound.play')
    fireEvent.click(play)
    expect(play.textContent).toBe('sound.pause')
    expect(play.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(play)
    expect(play.textContent).toBe('sound.play')
    // A press with another button, and travel with no press, do nothing.
    press(200, track(), 2)
    travel(260)
    release(260)
    expect(player().currentTime).toBe(30)
  })

  it('marks a section with a drag and types its note at the mark', async () => {
    await sheet()
    press(40)
    travel(70)
    // While dragging, the section under the pointer is drawn as a draft and the hint is gone.
    expect(sections()[0]?.style.left).toBe('10%')
    expect(sections()[0]?.style.width).toBe('7.5%')
    expect(sections()[0]?.hasAttribute('data-note-draft')).toBe(true)
    expect(document.querySelector('[data-note-hint]')).toBeNull()
    travel(90)
    release(90)
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('0:04 to 0:09')
    expect(document.querySelector<HTMLElement>('[data-note-editor]')?.style.top).toBe('12px')
    add('Make the drums louder')
    expect(sections()).toHaveLength(1)
    expect(sections()[0]?.getAttribute('data-sound-section')).toBe('1')
    expect(sections()[0]?.hasAttribute('data-note-selected')).toBe(true)
    expect(sections()[0]?.hasAttribute('data-sound-point')).toBe(false)
    expect(sections()[0]?.querySelectorAll('[data-sound-edge]')).toHaveLength(2)
    expect(where()).toEqual(['0:04 to 0:09'])
    // Leaving the waveform mid-drag drops the drag.
    press(200)
    travel(260)
    fireEvent.mouseLeave(track())
    release(260)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
  })

  it('drops a point note with a double-click and with N at the playhead', async () => {
    await sheet()
    fireEvent.doubleClick(track(), { clientX: 120 })
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('at 0:12')
    // The draft shows the second each side that the point stands for; it has no edges to drag.
    expect(sections()[0]?.style.left).toBe('27.5%')
    expect(sections()[0]?.style.width).toBe('5%')
    expect(sections()[0]?.hasAttribute('data-sound-point')).toBe(true)
    expect(sections()[0]?.querySelector('[data-sound-edge]')).toBeNull()
    // With an editor open, a second double-click and N are ignored, and a press on the waveform drops the mark.
    fireEvent.doubleClick(track(), { clientX: 300 })
    fireEvent.keyDown(window, { key: 'N' })
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('at 0:12')
    press(300)
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    release(300)
    fireEvent.doubleClick(track(), { clientX: 120 })
    add('Add a cymbal')
    press(200)
    release(200)
    // Typing an n in a field elsewhere on the page is not the shortcut.
    const field = document.body.appendChild(document.createElement('input'))
    fireEvent.keyDown(field, { key: 'n' })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    field.remove()
    fireEvent.keyDown(window, { key: 'x' })
    fireEvent.keyDown(window, { key: 'N' })
    expect(document.querySelector('[data-note-editor]')?.textContent).toContain('at 0:20')
    expect(document.querySelector<HTMLElement>('[data-note-editor]')?.style.left).toBe('218px')
    fireEvent.keyDown(editorText(), { key: 'Escape' })
    expect(document.querySelector('[data-note-editor]')).toBeNull()
    expect(where()).toEqual(['at 0:12'])
  })

  it('selects a mark, moves it, stretches it by an edge, and deletes it', async () => {
    await sheet({ start: { notes: [{ id: 1, text: 'a', section: { start: 4, end: 9 } }, { id: 2, text: 'b', at: 20 }], nextId: 3 } })
    const [first, second] = sections()
    // The number badge is part of the mark: pressing it holds the whole mark.
    press(50, first!.querySelector('b')!)
    expect(sections()[0]?.hasAttribute('data-note-selected')).toBe(true)
    travel(70)
    release(70)
    expect(where()[0]).toBe('0:06 to 0:11')
    press(110, sections()[0]!.querySelector('[data-sound-edge="end"]')!)
    travel(150)
    release(150)
    expect(where()[0]).toBe('0:06 to 0:15')
    press(60, sections()[0]!.querySelector('[data-sound-edge="start"]')!)
    travel(20)
    release(20)
    expect(where()[0]).toBe('0:02 to 0:15')
    press(200, second)
    travel(300)
    release(300)
    expect(where()[1]).toBe('at 0:30')
    // Picking a note in the list selects it and moves the playhead to its start.
    fireEvent.click(document.querySelector('[data-note="1"]')!)
    expect(player().currentTime).toBe(2)
    expect(sections()[0]?.hasAttribute('data-note-selected')).toBe(true)
    fireEvent.change(document.querySelector('[data-note="2"] textarea')!, { target: { value: 'b, louder' } })
    expect(document.querySelector<HTMLTextAreaElement>('[data-note="2"] textarea')?.value).toBe('b, louder')
    fireEvent.click(document.querySelector('[data-note-delete="1"]')!)
    expect(where()).toEqual(['at 0:30'])
    expect(sections()).toHaveLength(1)
  })

  it('sends the notes as one message, clears them and closes', async () => {
    const { send, close } = await sheet()
    drag(40, 90)
    add('Make the drums louder')
    fireEvent.doubleClick(track(), { clientX: 120 })
    add('Add a cymbal')
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    await waitFor(() => { expect(close).toHaveBeenCalledOnce() })
    expect(send).toHaveBeenCalledWith(soundNotesMessage(
      { reference: 'a1', label: 'Sounds/a1.mp3' },
      [{ id: 1, text: 'Make the drums louder', section: { start: 4, end: 9 } }, { id: 2, text: 'Add a cymbal', at: 12 }],
      40,
    ))
    expect(send.mock.calls[0]![0].endsWith('[notes reference_audio a1, change_only 4 9; 11 13]')).toBe(true)
    expect(sections()).toHaveLength(0)
  })

  it('says when the notes could not be sent and keeps them, and stays quiet once the view has gone', async () => {
    let refuse: (reason: string) => void = () => undefined
    const { close, unmount } = await sheet({ send: () => new Promise<string | null>((resolve) => { refuse = resolve }) })
    drag(40, 90)
    add('Make the drums louder')
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    expect(document.querySelector('[data-notes-send]')?.textContent).toBe('notes.sending')
    await act(async () => { refuse('busy') })
    expect(document.querySelector('[data-notes-failed]')).not.toBeNull()
    expect(sections()).toHaveLength(1)
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    unmount()
    await act(async () => { refuse('busy') })
    expect(close).not.toHaveBeenCalled()
  })

  it('closes on Escape and on the backdrop, and not on a click inside', async () => {
    const { close } = await sheet()
    fireEvent.click(document.querySelector('[data-sound-stage]')!)
    expect(close).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(close).toHaveBeenCalledTimes(1)
    fireEvent.click(document.querySelector('[role="dialog"]')!)
    expect(close).toHaveBeenCalledTimes(2)
  })
})

describe('a sound in the Studio grid', () => {
  const sound: GalleryRow = {
    callId: 'c-audio',
    toolName: 'generate_audio',
    artefactKind: 'audio',
    prompt: 'rain on a tin roof',
    settings: {},
    status: 'done',
    startedAt: 1_700_000_000_000,
    startSeq: 4,
    turn: 1,
    artefacts: [{ id: 'a1', mediaType: 'audio/mpeg', bytes: 4096, relPath: 'Sounds/2026-12-02_a1.mp3', archived: false }],
  }

  function grid(send: GalleryViewProps['send'] = vi.fn(async () => null)) {
    // The grid reads the waveform with the browser's own fetch, which this sound refuses.
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const useSession = (<T,>(selector: (state: { views: { get: (target: string) => unknown } }) => T): T =>
      selector({ views: { get: () => ({ rows: [sound], turns: [] }) } })) as unknown as GalleryViewProps['useSession']
    const props = { useSession, retry: vi.fn(async () => null), setDisposition: vi.fn(async () => null), send, kind: 'audio', t }
    render(<GalleryView {...(props as unknown as GalleryViewProps)} />)
    return send
  }

  it('opens from its prompt or its Add notes action, with its copy, and keeps its notes while shut', async () => {
    const send = grid()
    fireEvent.click(document.querySelector('[data-sound-open="a1"]')!)
    await act(async () => { await Promise.resolve() })
    const dialog = document.querySelector('[data-gallery-enlarged="a1"]')!
    expect(dialog.querySelector('[data-sound-stage]')).not.toBeNull()
    expect(dialog.querySelector('audio')?.getAttribute('src')).toBe(rawUrl('a1'))
    expect(dialog.querySelector('[data-gallery-prompt-fold]')?.hasAttribute('open')).toBe(false)
    expect(dialog.querySelector('[data-gallery-detail="type"]')?.textContent).toBe('audio/mpeg')
    expect(dialog.querySelector('[data-gallery-detail="path"]')?.textContent).toBe('Sounds/2026-12-02_a1.mp3')
    expect(dialog.querySelector('[data-note-layer]')).toBeNull()
    const inside = dialog.querySelector<HTMLAudioElement>('audio')!
    Object.defineProperty(inside, 'duration', { configurable: true, value: 40 })
    fireEvent.loadedMetadata(inside)
    drag(40, 90)
    add('Make the rain heavier')
    fireEvent.click(dialog.querySelector('[data-gallery-close]')!)
    expect(document.querySelector('[data-gallery-enlarged]')).toBeNull()
    fireEvent.click(document.querySelector('[data-gallery-sound="a1"] [data-gallery-open="a1"]')!)
    await act(async () => { await Promise.resolve() })
    expect(where()).toEqual(['0:04 to 0:09'])
    const again = document.querySelector<HTMLAudioElement>('[data-gallery-enlarged] audio')!
    Object.defineProperty(again, 'duration', { configurable: true, value: 40 })
    fireEvent.loadedMetadata(again)
    fireEvent.click(document.querySelector('[data-notes-send]')!)
    await waitFor(() => { expect(document.querySelector('[data-gallery-enlarged]')).toBeNull() })
    expect(send).toHaveBeenCalledWith(soundNotesMessage(
      { reference: 'a1', label: 'Sounds/2026-12-02_a1.mp3' }, [{ id: 1, text: 'Make the rain heavier', section: { start: 4, end: 9 } }], 40,
    ))
  })
})
