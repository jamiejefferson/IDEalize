// @vitest-environment jsdom
/**
 * The 3D view beside a stage that stands in for the graphics: a new chat's
 * start, the scene once Blender has one, a note from a press to the message
 * box, the working state with its Stop, and the actions that wait while notes
 * are unsent.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComposerEnclosure } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { GalleryTurn } from '../src/client/contract.ts'
import type { StageOptions } from '../src/client/model-stage.ts'

const stage = vi.hoisted(() => ({
  options: undefined as unknown, duration: 0,
  seek: vi.fn(), look: vi.fn(), choose: vi.fn(), reset: vi.fn(), dispose: vi.fn(),
}))
vi.mock('../src/client/model-stage.ts', () => ({
  mountModel: (_host: HTMLElement, _file: File, options: unknown) => {
    stage.options = options
    return Promise.resolve({
      ...stage, hash: 'abc', pause: vi.fn(), play: vi.fn(), reframe: vi.fn(),
      pose: () => ({ direction: [0, 0, 1], zoom: 1 }), camera: () => [1, 2, 3], place: () => ({ x: 0.5, y: 0.5, behind: false }),
    })
  },
}))
const { ModelView } = await import('../src/client/ModelView.tsx')

const t = (key: string): string => key
const bonnet = { part: 'Bonnet · 1', at: { point: [0, 0, 0], normal: [0, 1, 0] } } as const
let blender: { version?: string; busy: boolean; installed?: boolean }
let asked: string[]
let chats = 0

beforeEach(() => {
  blender = { busy: false }
  asked = []
  stage.duration = 0
  vi.stubGlobal('fetch', vi.fn((_url: string, init: { body: string }) => {
    const { action } = JSON.parse(init.body) as { action: string }
    asked.push(action)
    return Promise.resolve(action === 'preview' ? new Response('glb') : Response.json(blender))
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** The view of a chat of its own, with the message box it writes to. */
function open(turns: GalleryTurn[] = []) {
  let enclosure: ComposerEnclosure | null = null
  const stop = vi.fn()
  const props = {
    chatId: `chat-${String(++chats)}`, stop, t,
    useSession: (selector: (state: unknown) => unknown) => selector({ views: new Map([['gallery', { rows: [], turns }]]) }),
    inputActions: { enclose: (next: ComposerEnclosure | null) => { enclosure = next } },
  } as unknown as Parameters<typeof ModelView>[0]
  const view = render(<ModelView {...props} />)
  return { stop, box: () => enclosure, again: () => { view.rerender(<ModelView {...props} />) } }
}
const press = (hit: typeof bonnet | null): void => { act(() => { (stage.options as StageOptions).onPick(hit) }) }
const write = (text: string): void => { fireEvent.change(screen.getByRole('textbox', { name: 'model.note' }), { target: { value: text } }) }

it('starts a new chat by asking for a model', async () => {
  const { box } = open()
  expect(screen.getByRole('heading', { name: 'model.start' })).toBeTruthy()
  await waitFor(() => { expect(box()?.placeholder).toBe('model.ask.new') })
  expect(box()?.sends).toBe(false)
  expect(box()?.wrap('Make a chair')).toBe('Make a chair')
})

it('points to Blender when the Mac does not have it', async () => {
  blender = { busy: false, installed: false }
  open()
  expect((await screen.findByRole('link', { name: 'model.action.getBlender' })).getAttribute('href')).toBe('https://www.blender.org/download/')
  expect(screen.queryByText('model.action.openFile')).toBeNull()
})

it('carries a note from the part to the message box, and clears it once sent', async () => {
  blender = { version: 'v1', busy: false }
  const { box } = open()
  await screen.findByText('model.state.matches')
  await screen.findByText('model.hint')
  press(bonnet)
  expect(screen.getByText('Bonnet')).toBeTruthy()
  write('Widen it')
  fireEvent.click(screen.getByRole('button', { name: 'model.note.save' }))
  await waitFor(() => { expect(box()?.sends).toBe(true) })
  expect(document.querySelectorAll('[data-model-at]')).toHaveLength(1)
  expect(box()?.wrap('')).toMatch(/^1\. Bonnet: Widen it\n\n\[3D notes /)
  act(() => { box()?.sent() })
  await waitFor(() => { expect(box()?.sends).toBe(false) })
  expect(document.querySelectorAll('[data-model-at]')).toHaveLength(0)
})

it('keeps typed text when another part is pressed, and drops an empty note', async () => {
  blender = { version: 'v1', busy: false }
  const { box } = open()
  await screen.findByText('model.hint')
  press(bonnet)
  write('Widen it')
  press({ ...bonnet, part: 'Door · 2' } as unknown as typeof bonnet)
  press(null)
  await waitFor(() => { expect(box()?.wrap('')).toContain('1. Bonnet: Widen it') })
  expect(box()?.wrap('')).not.toContain('2. ')
})

it('holds the actions that would replace the model while notes are unsent', async () => {
  blender = { version: 'v1', busy: false }
  open()
  await screen.findByText('model.hint')
  press(bonnet)
  write('Widen it')
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'model.note' }), { key: 'Enter' })
  fireEvent.click(screen.getByRole('button', { name: 'model.more' }))
  expect((document.querySelector('[data-model-action="sync"]') as HTMLButtonElement).disabled).toBe(true)
  expect((document.querySelector('[data-model-action="source"]') as HTMLButtonElement).disabled).toBe(false)
})

it('says it is working, offers Stop, and takes no presses until the reply ends', async () => {
  blender = { version: 'v1', busy: true }
  const turns: GalleryTurn[] = [{ turn: 1, startSeq: 1, startedAt: 1, prompt: 'Longer', phase: 'thinking', callIds: [], reply: '' }]
  const { stop } = open(turns)
  await screen.findByText('model.working')
  fireEvent.click(screen.getByRole('button', { name: 'model.stop' }))
  expect(stop).toHaveBeenCalledOnce()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'model.action.open' }).disabled).toBe(true)
  await screen.findByText('model.hint')
  press(bonnet)
  expect(screen.queryByRole('textbox', { name: 'model.note' })).toBeNull()
})

it('saves a still and shows it in Finder, and offers a film only for an animated model', async () => {
  blender = { version: 'v1', busy: false }
  open()
  await screen.findByText('model.hint')
  fireEvent.click(screen.getByRole('button', { name: 'model.render' }))
  expect((document.querySelector('[data-model-action="movie"]') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(document.querySelector('[data-model-action="still"]')!)
  await waitFor(() => { expect(asked.filter(action => action === 'still' || action === 'reveal')).toEqual(['still', 'reveal']) })
})

it('gives an animated model a timeline', async () => {
  blender = { version: 'v1', busy: false }
  stage.duration = 4
  open()
  const time = await screen.findByRole('slider', { name: 'model.time' })
  fireEvent.change(time, { target: { value: '2.5' } })
  expect(stage.seek).toHaveBeenCalledWith(2.5)
  expect(screen.queryByText('model.hint')).toBeNull()
})
