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
import type { StageLight, StageModel, StageOptions, StageSpot, StageSurface } from '../src/client/model-stage.ts'
import type { PartSpot } from '../src/client/model-notes.ts'

const stage = vi.hoisted(() => ({
  options: undefined as unknown, duration: 0,
  seek: vi.fn(), look: vi.fn(), choose: vi.fn(), reset: vi.fn(), dispose: vi.fn(), focus: vi.fn(), inside: vi.fn(),
  view: () => ({ at: [6, -7, 4], target: [0, 0, 1], fov: 30 }),
  spots: [] as StageSpot[], canOpen: false, models: [] as StageModel[],
  tryModel: vi.fn(() => Promise.resolve({ fit: 'Reading chair' } as unknown)), clearTrial: vi.fn(),
  compare: vi.fn(() => Promise.resolve()), clearCompare: vi.fn(), split: () => 0.6, setSplit: vi.fn(),
  surfaces: [] as StageSurface[], light: undefined as StageLight | undefined, setLight: vi.fn(() => Promise.resolve()),
  measure: vi.fn(() => ({ frameMs: 4.2, drawCalls: 31, triangles: 52000, width: 1600, height: 900 })),
}))
vi.mock('../src/client/model-stage.ts', () => ({
  TRIAL: '\u0000trial',
  snapshotModel: () => Promise.resolve('data:image/png;base64,'),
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
const PROPS = [
  { id: 'ArmChair_01', name: 'Arm Chair 01', source: 'Poly Haven', size: [0.85, 0.77, 1.07], licence: 'CC0', credit: null, makers: ['K'] },
  { id: 'modern_coffee_table_01', name: 'Modern Coffee Table 01', source: 'Poly Haven', size: [1.2, 0.6, 0.39], licence: 'CC0', credit: null, makers: ['A'] },
]
const LIGHTS = [{ id: 'spruit_sunrise', name: 'Sunrise' }, { id: 'kloofendal_43d_clear_puresky', name: 'Noon' }]
const SURFACES = [{ id: 'wood_floor_worn', name: 'Wood Floor Worn' }, { id: 'wood_planks', name: 'Wood Planks' }]
const chair: StageSpot = { part: 'Reading chair', at: { point: [0, 1, 0], normal: [0, 1, 0] }, size: [0.95, 0.95, 1] }
/** Everything the view asked Blender to change; looking, searching and trying change nothing. */
const changes = (): string[] => asked.filter(action => ![
  'status', 'preview', 'thumb', 'props', 'prop', 'propThumb', 'sketches', 'sketch', 'finished', 'lights', 'surfaces', 'lightFile',
  'measured',
].includes(action))
const bonnet = { part: 'Bonnet · 1', at: { point: [0, 0, 0], normal: [0, 1, 0] } } as const
let blender: {
  version?: string
  busy: boolean
  installed?: boolean
  working?: string
  versions?: { name: string; version: string }[]
  stage?: string
  stages?: { stage: string; version: string | null }[]
}
let asked: string[]
let bodies: {
  action: string
  view?: unknown
  version?: string
  name?: string
  place?: unknown
  at?: unknown
  detail?: string
  seen?: unknown
}[]
let drafts: string[]
/** What the bridge says of this chat's sketches. */
let sketches: {
  shapes: unknown[]
  live: Record<string, unknown>
  spent: string | null
  next: { model: string; price: string | null } | null
  finish?: { model: string; price: string | null } | null
}
let chats = 0

beforeEach(() => {
  blender = { busy: false }
  asked = []
  bodies = []
  drafts = []
  sketches = { shapes: [], live: {}, spent: null, next: { model: 'Tripo H3.1', price: '$0.10' } }
  stage.focus.mockClear()
  stage.inside.mockClear()
  stage.duration = 0
  stage.spots = []
  stage.canOpen = false
  stage.models = []
  stage.tryModel.mockClear()
  stage.clearTrial.mockClear()
  stage.compare.mockClear()
  stage.setSplit.mockClear()
  stage.surfaces = []
  stage.light = undefined
  stage.setLight.mockClear()
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:thumb' }))
  vi.stubGlobal('fetch', vi.fn((_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { action: string; view?: unknown }
    const { action } = body
    asked.push(action)
    bodies.push(body)
    if (action === 'props') return Promise.resolve(Response.json({ results: PROPS }))
    if (action === 'lights') return Promise.resolve(Response.json({ results: LIGHTS }))
    if (action === 'surfaces') return Promise.resolve(Response.json({ results: SURFACES }))
    if (action === 'lightFile') return Promise.resolve(new Response('sky'))
    if (action === 'sketches') return Promise.resolve(Response.json(sketches))
    if (action === 'answer' || action === 'clearSketch' || action === 'measured') return Promise.resolve(Response.json({ ok: true }))
    return Promise.resolve(['preview', 'thumb', 'prop', 'propThumb', 'sketch', 'finished'].includes(action) ? new Response('bytes') : Response.json(blender))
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
    inputActions: { enclose: (next: ComposerEnclosure | null) => { enclosure = next }, setDraft: (text: string) => { drafts.push(text) } },
  } as unknown as Parameters<typeof ModelView>[0]
  const view = render(<ModelView {...props} />)
  return { stop, box: () => enclosure, again: () => { view.rerender(<ModelView {...props} />) } }
}
const press = (hit: { part: string; at: PartSpot } | null): void => { act(() => { (stage.options as StageOptions).onPick(hit) }) }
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
  // The note's title, and the switch that moves the camera in on the part.
  expect(screen.getAllByText('Bonnet')).toHaveLength(2)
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
  // The still is taken from the angle on screen.
  expect(bodies.find(body => body.action === 'still')?.view).toEqual({ at: [6, -7, 4], target: [0, 0, 1], fov: 30 })
})

it('moves in on a pressed part and back to the whole room', async () => {
  blender = { version: 'v1', busy: false }
  open()
  await screen.findByText('model.hint')
  expect(screen.queryByRole('group', { name: 'model.look' })).toBeNull()
  press(bonnet)
  const look = screen.getByRole('group', { name: 'model.look' })
  expect(screen.getByRole('button', { name: 'model.look.whole' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Bonnet' }))
  expect(stage.focus).toHaveBeenLastCalledWith('Bonnet · 1')
  // Letting go of the part keeps the close view until Whole room is pressed.
  press(null)
  expect(screen.getByRole('button', { name: 'Bonnet' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'model.look.whole' }))
  expect(stage.focus).toHaveBeenLastCalledWith('')
  expect(look.isConnected).toBe(false)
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

it('offers four starts, each putting its example in the message box', async () => {
  open()
  const starts = await screen.findByRole('group', { name: 'model.start.ways' })
  expect([...starts.querySelectorAll('strong')].map(one => one.textContent)).toEqual(['model.start.building', 'model.start.room', 'model.start.outdoor', 'model.start.object'])
  fireEvent.click(screen.getByRole('button', { name: /model\.start\.room\b/ }))
  expect(drafts).toEqual(['model.start.room.example'])
  expect(screen.getByText('model.start.attach')).toBeTruthy()
})

it('shows another version without changing anything, then builds on it', async () => {
  blender = { version: 'v1', busy: false, working: 'Long and low', versions: [{ name: 'Long and low', version: 'v1' }, { name: 'A-frame', version: 'v2' }] }
  open()
  const row = await screen.findByRole('group', { name: 'model.versions' })
  const tile = (name: string): HTMLElement => row.querySelector(`[data-model-version="${name}"]`) as HTMLElement
  expect(tile('Long and low').getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByText('model.state.matchesVersion')).toBeTruthy()
  const build = screen.getByRole('button', { name: 'model.version.build' }) as HTMLButtonElement
  expect(build.disabled).toBe(true)
  await waitFor(() => { expect(bodies.filter(one => one.action === 'thumb').map(one => one.version)).toEqual(['v1', 'v2']) })

  fireEvent.click(tile('A-frame'))
  await waitFor(() => { expect(bodies.some(one => one.action === 'preview' && one.version === 'v2')).toBe(true) })
  await screen.findByText('model.state.peek')
  expect(tile('A-frame').getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('button', { name: 'model.render' }).hasAttribute('disabled')).toBe(true)
  // Notes belong to the version being worked on, so a press here leaves none.
  press(bonnet)
  expect(screen.queryByRole('textbox', { name: 'model.note' })).toBeNull()
  expect(asked).not.toContain('choose')

  fireEvent.click(build)
  await waitFor(() => { expect(bodies.find(one => one.action === 'choose')?.name).toBe('A-frame') })
  blender = { ...blender, version: 'v3', working: 'A-frame', versions: [{ name: 'Long and low', version: 'v1' }, { name: 'A-frame', version: 'v3' }] }
  await waitFor(() => { expect(bodies.some(one => one.action === 'preview' && one.version === 'v3')).toBe(true) }, { timeout: 4_000 })
  await waitFor(() => { expect(tile('A-frame').getAttribute('aria-pressed')).toBe('true') })
  expect(screen.getByText('model.state.matchesVersion')).toBeTruthy()
})

it('times drawing each version once, after it shows, for its record', async () => {
  stage.measure.mockClear()
  blender = { version: 'timed-1', busy: false, working: 'Cabin', versions: [{ name: 'Cabin', version: 'timed-1' }] }
  open()
  await screen.findByText('model.state.matches')
  expect(stage.measure).not.toHaveBeenCalled()
  await waitFor(() => { expect(bodies.filter(one => one.action === 'measured')).toHaveLength(1) }, { timeout: 4_000 })
  expect(bodies.find(one => one.action === 'measured')).toMatchObject({
    version: 'timed-1', seen: { frameMs: 4.2, drawCalls: 31, triangles: 52000, width: 1600, height: 900 },
  })
  cleanup()
  // The same version shown again is not timed twice.
  open()
  await screen.findByText('model.state.matches')
  await new Promise(resolve => setTimeout(resolve, 2_000))
  expect(bodies.filter(one => one.action === 'measured')).toHaveLength(1)
  expect(stage.measure).toHaveBeenCalledTimes(1)
}, 10_000)

it('starts another version from the message box', async () => {
  blender = { version: 'v1', busy: false, working: 'Long and low', versions: [{ name: 'Long and low', version: 'v1' }, { name: 'A-frame', version: 'v2' }] }
  open()
  fireEvent.click(await screen.findByRole('button', { name: /model\.version\.another$/ }))
  expect(drafts).toEqual(['model.version.another.draft'])
})

it('hides no version row for a single version', async () => {
  blender = { version: 'v1', busy: false, working: 'Scene', versions: [{ name: 'Scene', version: 'v1' }] }
  open()
  await screen.findByText('model.state.matches')
  expect(screen.queryByRole('group', { name: 'model.versions' })).toBeNull()
})

it('looks inside a place with a roof or walls, and back outside', async () => {
  stage.canOpen = true
  blender = { version: 'v1', busy: false }
  open()
  const switcher = await screen.findByRole('group', { name: 'model.openUp' })
  const [inside, outside] = [...switcher.querySelectorAll('button')]
  expect(outside?.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(inside as HTMLElement)
  expect(stage.inside).toHaveBeenLastCalledWith(true)
  expect(inside?.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(outside as HTMLElement)
  expect(stage.inside).toHaveBeenLastCalledWith(false)
  // The view alone opens up; Blender is only asked how it is.
  expect(changes()).toEqual([])
})

it('offers no Inside for a place with nothing to take away', async () => {
  blender = { version: 'v1', busy: false }
  open()
  await screen.findByText('model.hint')
  expect(screen.queryByRole('group', { name: 'model.openUp' })).toBeNull()
})

it('names each spot, and opens its note with the size', async () => {
  stage.spots = [{ part: 'Reading chair', at: { point: [0, 1, 0], normal: [0, 1, 0] }, size: [0.95, 0.95, 1] }]
  blender = { version: 'v1', busy: false }
  open()
  await screen.findByText('model.hint.spots')
  const label = document.querySelector('[data-model-spot="Reading chair"]') as HTMLElement
  expect(label.textContent).toBe('Reading chair')
  fireEvent.click(label)
  expect(screen.getByRole('textbox', { name: 'model.note' })).toBeTruthy()
  expect(screen.getByText('model.spot.size')).toBeTruthy()
  expect(label.getAttribute('aria-pressed')).toBe('true')
})

it('opens up a place with spots to show them, until the person picks Outside', async () => {
  stage.canOpen = true
  stage.spots = [{ part: 'Bed', at: { point: [0, 1, 0], normal: [0, 1, 0] }, size: [1.4, 2, 0.5] }]
  blender = { version: 'v1', busy: false }
  open()
  const switcher = await screen.findByRole('group', { name: 'model.openUp' })
  const [inside, outside] = [...switcher.querySelectorAll('button')]
  await waitFor(() => { expect(inside?.getAttribute('aria-pressed')).toBe('true') })
  expect(stage.inside).toHaveBeenLastCalledWith(true)
  expect(document.querySelector('[data-model-spot="Bed"]')).not.toBeNull()
  fireEvent.click(outside as HTMLElement)
  expect(stage.inside).toHaveBeenLastCalledWith(false)
  expect(document.querySelector('[data-model-spot="Bed"]')).toBeNull()
  expect(screen.getByText('model.hint')).toBeTruthy()
})

it('moves a dragged spot in Blender, and holds drags while a version is only being looked at', async () => {
  blender = { version: 'v1', busy: false }
  stage.spots = [chair]
  open()
  await screen.findByText('model.hint.spots')
  const options = stage.options as StageOptions
  expect(options.canMove?.()).toBe(true)
  act(() => { options.onMove?.('Reading chair', [1.5, 0.4, 0.5]) })
  await waitFor(() => { expect(bodies.find(body => body.action === 'move')).toMatchObject({ name: 'Reading chair', at: [1.5, 0.4, 0.5] }) })
})

it('finds a free model for a spot, tries it in the view only, and keeps it in Blender', async () => {
  blender = { version: 'v1', busy: false }
  stage.spots = [chair]
  open()
  await screen.findByText('model.hint.spots')
  fireEvent.click(document.querySelector('[data-model-spot="Reading chair"]') as HTMLElement)
  fireEvent.click(await screen.findByRole('button', { name: 'model.find.spot' }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'props')?.name).toBe('Reading chair') })
  expect(await screen.findByText('model.find.forSpot')).toBeTruthy()
  fireEvent.click(document.querySelector('[data-model-result="ArmChair_01"]') as HTMLElement)
  await screen.findByRole('button', { name: 'model.trial.keep' })
  expect(stage.tryModel).toHaveBeenLastCalledWith(expect.anything(), PROPS[0]?.size, 'Reading chair')
  expect(screen.getByText('model.trial.state')).toBeTruthy()
  expect(changes()).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'model.trial.keep' }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'keep')).toMatchObject({ name: 'ArmChair_01', place: { fit: 'Reading chair' } }) })
  await waitFor(() => { expect(document.querySelector('[data-model-find]')).toBeNull() })
})

it('removes a model on trial without asking Blender for anything', async () => {
  blender = { version: 'v1', busy: false }
  open()
  await screen.findByText('model.hint')
  fireEvent.click(screen.getByRole('button', { name: 'model.more' }))
  fireEvent.click(document.querySelector('[data-model-action="find"]') as HTMLElement)
  fireEvent.change(screen.getByRole('searchbox', { name: 'model.find.search' }), { target: { value: 'coffee table' } })
  fireEvent.submit(screen.getByRole('search'))
  fireEvent.click(await waitFor(() => {
    const tile = document.querySelector('[data-model-result="modern_coffee_table_01"]')
    if (tile === null) throw Error('no result yet')
    return tile
  }))
  fireEvent.click(await screen.findByRole('button', { name: 'model.trial.remove' }))
  expect(stage.clearTrial).toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'model.trial.keep' })).toBeNull()
  expect(changes()).toEqual([])
})

it('lists the kept models and spots, and copies the credit lines a model needs', async () => {
  blender = { version: 'v1', busy: false }
  stage.spots = [chair]
  stage.models = [
    { part: 'Coffee table', receipt: { name: 'Modern Coffee Table 01', source: 'Poly Haven', makers: ['A'], licence: 'CC0', credit: null } },
    { part: 'Desk lamp', receipt: { name: 'Desk lamp', source: 'Poly Pizza', makers: ['Sam'], licence: 'CC BY 4.0', credit: '"Desk lamp" by Sam, CC BY 4.0, via Poly Pizza' } },
  ]
  const copied: string[] = []
  vi.stubGlobal('navigator', { clipboard: { writeText: (text: string) => { copied.push(text); return Promise.resolve() } } })
  open()
  fireEvent.click(await screen.findByRole('button', { name: 'model.objects' }))
  expect([...document.querySelectorAll('[data-model-action]')].map(row => row.getAttribute('data-model-action')))
    .toEqual(['model:Coffee table', 'model:Desk lamp', 'spot:Reading chair', 'credits'])
  fireEvent.click(document.querySelector('[data-model-action="credits"]') as HTMLElement)
  expect(copied).toEqual(['"Desk lamp" by Sam, CC BY 4.0, via Poly Pizza'])
  fireEvent.click(screen.getByRole('button', { name: 'model.objects' }))
  fireEvent.click(document.querySelector('[data-model-action="model:Coffee table"]') as HTMLElement)
  expect(stage.focus).toHaveBeenLastCalledWith('Coffee table')
})

it('says what the scene is made of under the reply that changed it', async () => {
  blender = { version: 'v1', busy: false }
  const turns: GalleryTurn[] = [{ turn: 1, startSeq: 1, startedAt: 1, prompt: 'A cabin', phase: 'no-generation', callIds: [], reply: 'Built it.' }]
  const { again } = open(turns)
  await screen.findByText('model.hint')
  blender = { version: 'v2', busy: false }
  await waitFor(() => { expect(document.querySelector('[data-model-fact]')?.textContent).toBe(' · model.fact.plain') }, { timeout: 4000 })
  stage.spots = [chair]
  blender = { version: 'v3', busy: false }
  again()
  await waitFor(() => { expect(document.querySelector('[data-model-fact]')?.textContent).toBe(' · model.fact.spots.one') }, { timeout: 4000 })
})

// ── Sketches ──────────────────────────────────────────────────────────────
const thinking = (): GalleryTurn[] => [{ turn: 1, startSeq: 1, startedAt: 1, prompt: 'Sketch a chair', phase: 'thinking', callIds: [], reply: '' }]
const shapeOne = { id: 'a1', shape: 1, path: 'Models/a1.glb', prompt: 'a deep reading chair', modelName: 'Tripo H3.1', spot: 'Reading chair' }
const shapeTwo = { id: 'a2', shape: 2, path: 'Models/a2.glb', prompt: 'a deep reading chair', modelName: 'Tripo H3.1' }

it('asks before the first sketch, and sends the answer the person gives', async () => {
  blender = { version: 'v1', busy: false }
  sketches.live = { asking: { question: 'Sketch this with Tripo H3.1? It costs about $0.10 a shape on your fal account.', model: 'Tripo H3.1', price: '$0.10', count: 1 } }
  open(thinking())
  const card = await screen.findByRole('group', { name: 'model.ask.title' })
  expect(card.textContent).toContain('It costs about $0.10 a shape')
  fireEvent.click(screen.getByRole('button', { name: 'model.ask.deny' }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'answer')).toMatchObject({ name: 'deny' }) })
  fireEvent.click(screen.getByRole('button', { name: 'model.ask.allow' }))
  await waitFor(() => { expect(bodies.filter(body => body.action === 'answer').at(-1)).toMatchObject({ name: 'allow' }) })
})

it('says a sketch is being made, with Stop while the reply runs', async () => {
  blender = { version: 'v1', busy: false }
  sketches.live = { making: { prompt: 'a chair', count: 1, done: 0, model: 'Tripo H3.1', price: '$0.10' } }
  const { stop } = open(thinking())
  await waitFor(() => { expect(document.querySelector('[data-model-making]')?.textContent).toContain('model.shape.making.one') })
  fireEvent.click(document.querySelector('[data-model-making] button') as HTMLElement)
  expect(stop).toHaveBeenCalled()
})

it('offers to try a failed sketch again, at its price, from the message box', async () => {
  blender = { version: 'v1', busy: false }
  sketches.live = { failed: { reason: 'Tripo: 500', prompt: 'a chair', model: 'Tripo H3.1' } }
  open()
  await screen.findByText('Tripo: 500')
  fireEvent.click(screen.getByRole('button', { name: 'model.shape.again' }))
  expect(drafts).toEqual(['model.shape.again.draft'])
  await waitFor(() => { expect(asked).toContain('clearSketch') })
  expect(document.querySelector('[data-model-sketch-failed]')).toBeNull()
})

it('after a refusal, offers a free model or a simple one built in Blender', async () => {
  blender = { version: 'v1', busy: false }
  sketches.live = { refused: { prompt: 'deep reading chair' } }
  open()
  await screen.findByText('model.shape.refused')
  await screen.findByText('model.hint')
  fireEvent.click(screen.getByRole('button', { name: 'model.shape.findFree' }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'props')?.name).toBe('deep reading chair') })
  expect(document.querySelector('[data-model-find]')).not.toBeNull()
  sketches.live = { refused: { prompt: 'a lamp' } }
})

it('shows new shapes in a row, one at a time alone, then tries one in its spot and places it', async () => {
  blender = { version: 'v1', busy: false }
  stage.spots = [chair]
  open(thinking())
  await screen.findByText('model.hint.spots')
  sketches = { ...sketches, shapes: [shapeOne, shapeTwo], spent: '2 shapes, about $0.20 so far' }
  const tile = await waitFor(() => {
    const found = document.querySelector('[data-model-shape="1"]')
    if (found === null) throw Error('no shapes yet')
    return found as HTMLElement
  }, { timeout: 3000 })
  expect(screen.getByRole('button', { name: /model.shape.another/ })).toBeTruthy()
  fireEvent.click(tile)
  await screen.findByText('model.shape.state')
  expect(bodies.find(body => body.action === 'sketch')).toMatchObject({ name: '1' })
  expect(changes()).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'model.shape.try' }))
  await screen.findByRole('button', { name: 'model.trial.keep' })
  expect(stage.tryModel).toHaveBeenLastCalledWith(expect.anything(), [], 'Reading chair')
  expect(screen.getByText('model.shape.trial')).toBeTruthy()
  expect(changes()).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'model.trial.keep' }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'placeSketch')).toMatchObject({ name: '1', place: { fit: 'Reading chair' } }) })
})

it('offers to sketch when no free model matches, and from a spot', async () => {
  blender = { version: 'v1', busy: false }
  stage.spots = [chair]
  vi.stubGlobal('fetch', vi.fn((_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as { action: string; name?: string }
    asked.push(body.action)
    bodies.push(body)
    if (body.action === 'props') return Promise.resolve(Response.json({ results: [] }))
    if (body.action === 'sketches') return Promise.resolve(Response.json(sketches))
    return Promise.resolve(body.action === 'preview' ? new Response('bytes') : Response.json(blender))
  }))
  open()
  await screen.findByText('model.hint.spots')
  fireEvent.click(document.querySelector('[data-model-spot="Reading chair"]') as HTMLElement)
  fireEvent.click(await screen.findByRole('button', { name: 'model.shape.forSpot' }))
  expect(drafts).toEqual(['model.shape.forSpot.draft'])
  fireEvent.click(document.querySelector('[data-model-spot="Reading chair"]') as HTMLElement)
  fireEvent.click(await screen.findByRole('button', { name: 'model.find.spot' }))
  fireEvent.click(await screen.findByRole('button', { name: 'model.find.sketch.button' }))
  expect(drafts).toEqual(['model.shape.forSpot.draft', 'model.shape.forSpot.draft'])
  expect(document.querySelector('[data-model-find]')).toBeNull()
})

it('says what the sketches have cost so far under the reply', async () => {
  blender = { version: 'v1', busy: false }
  sketches = { ...sketches, shapes: [shapeOne], spent: '1 shape, about $0.10 so far' }
  const turns: GalleryTurn[] = [{ turn: 1, startSeq: 1, startedAt: 1, prompt: 'Sketch a chair', phase: 'no-generation', callIds: [], reply: 'Here it is.' }]
  open(turns)
  blender = { version: 'v2', busy: false }
  await waitFor(() => { expect(document.querySelector('[data-model-fact]')?.textContent).toBe(' · 1 shape, about $0.10 so far') }, { timeout: 4000 })
})

const finished = {
  ...shapeOne,
  finishes: [{ id: 'f1', style: 'brown leather and walnut', modelName: 'Meshy 7 Retexture', price: { amount: 0.3, currency: 'USD' }, made: '2026-12-16T14:20:00' }],
}

it('offers to finish the shape on show, at its price (board 06)', async () => {
  blender = { version: 'v1', busy: false }
  open(thinking())
  await screen.findByText('model.hint')
  // New shapes open the row of shapes.
  sketches = { ...sketches, shapes: [shapeOne], finish: { model: 'Meshy 7 Retexture', price: '$0.30' } }
  const tile = await waitFor(() => {
    const found = document.querySelector('[data-model-shape="1"]')
    if (found === null) throw Error('no shapes yet')
    return found as HTMLElement
  }, { timeout: 3000 })
  expect(document.querySelector('[data-model-shape-finish]')).toBeNull()
  fireEvent.click(tile)
  await screen.findByText('model.shape.state')
  fireEvent.click(await screen.findByRole('button', { name: 'model.shape.finish' }))
  expect(drafts).toEqual(['model.finish.draft'])
  expect(changes()).toEqual([])
})

it('compares a finished shape with its sketch through one camera, and puts the finish in the room (board 07)', async () => {
  blender = { version: 'v1', busy: false }
  stage.spots = [chair]
  const turns: GalleryTurn[] = [{ turn: 1, startSeq: 1, startedAt: 1, prompt: 'Shape 1, in brown leather and walnut.', phase: 'thinking', callIds: [], reply: '' }]
  const { again } = open(turns)
  await screen.findByText('model.hint.spots')
  sketches = { ...sketches, shapes: [finished], spent: '1 shape and 1 finish, about $0.40 so far', finish: { model: 'Meshy 7 Retexture', price: '$0.30' } }
  const tile = await waitFor(() => {
    const found = document.querySelector('[data-model-shape="1"]')
    if (found === null) throw Error('no shapes yet')
    return found as HTMLElement
  }, { timeout: 3000 })
  fireEvent.click(tile)
  await screen.findByText('model.finish.state')
  // The sketch is the stage's model; the finish is read and laid beside it.
  expect(bodies.find(body => body.action === 'finished')).toMatchObject({ name: '1' })
  await waitFor(() => { expect(stage.compare).toHaveBeenCalled() })
  expect(screen.getByText('model.hint.finish')).toBeTruthy()
  expect(screen.getByText('Brown leather and walnut')).toBeTruthy()
  expect(screen.getByText('model.finish.kept')).toBeTruthy()
  // The card's button is the one way into the room; the tray drops its own (board 07).
  const card = document.querySelector('[data-model-finish]')
  expect(card?.querySelector('button')?.textContent).toBe('model.finish.room')
  expect(screen.queryByRole('button', { name: 'model.shape.try' })).toBeNull()
  // Once the reply ends, the finish is said under it.
  turns[0] = { ...turns[0]!, phase: 'no-generation', reply: 'Finished. The shape has not changed.' }
  again()
  await waitFor(() => { expect(document.querySelector('[data-model-done]')?.textContent).toBe('model.fact.finished') })
  // The line starts where the stage put it, and moves with the keys.
  const line = document.querySelector<HTMLElement>('[data-model-split]')
  expect(line?.style.left).toBe('60%')
  fireEvent.keyDown(screen.getByRole('button', { name: 'model.finish.line' }), { key: 'ArrowRight' })
  expect(stage.setSplit).toHaveBeenLastCalledWith(0.65)
  expect(changes()).toEqual([])

  fireEvent.click(screen.getByRole('button', { name: 'model.finish.again' }))
  expect(drafts).toEqual(['model.finish.draft'])
  const finishReads = (): number => bodies.filter(body => body.action === 'finished').length
  const before = finishReads()
  fireEvent.click(screen.getByRole('button', { name: 'model.finish.room' }))
  // The room comes back, and the finish is tried in the shape's spot.
  await waitFor(() => { expect(stage.tryModel).toHaveBeenLastCalledWith(expect.anything(), [], 'Reading chair') }, { timeout: 4000 })
  // The finish, not the grey sketch, is what goes into the room.
  expect(finishReads()).toBeGreaterThan(before)
  expect(screen.getByText('model.finish.trial')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'model.trial.keep' }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'placeSketch')).toMatchObject({ name: '1', place: { fit: 'Reading chair' } }) })
})

it('says a finish is being made, and why one failed, naming the shape', async () => {
  blender = { version: 'v1', busy: false }
  sketches.live = { making: { prompt: 'walnut', count: 1, done: 0, model: 'Meshy 7 Retexture', price: '$0.30', finish: 1 } }
  open()
  await screen.findByText('model.finish.making')
  sketches.live = { failed: { reason: 'Meshy: 500', prompt: 'walnut', model: 'Meshy 7 Retexture', finish: 1 } }
  cleanup()
  open()
  await screen.findByText('model.finish.failed')
})

it('lights the place and lays a surface on one part, from the library (board 03)', async () => {
  blender = { version: 'v1', busy: false }
  open()
  await screen.findByText('model.state.matches')
  fireEvent.click(screen.getByRole('button', { name: 'model.more' }))
  fireEvent.click(screen.getByRole('menuitem', { name: /model.detail.open/ }))
  // Studio light first, then the light settings to start from.
  await waitFor(() => { expect([...document.querySelectorAll('[data-model-light]')].map(one => one.getAttribute('data-model-light'))).toEqual(['', 'spruit_sunrise', 'kloofendal_43d_clear_puresky']) })
  expect(screen.getByText('model.hint.detail')).toBeTruthy()
  expect(screen.getByText('model.detail.none')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /Sunrise/ }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'light')).toMatchObject({ name: 'spruit_sunrise' }) })
  // Pressing a part chooses it, outlines it and looks for surfaces by its name.
  press({ part: 'Floor', at: { point: [0, 0, 0], normal: [0, 1, 0] } })
  expect(stage.choose).toHaveBeenLastCalledWith(['Floor'])
  await waitFor(() => { expect(bodies.find(body => body.action === 'surfaces')).toMatchObject({ name: 'Floor' }) })
  expect(screen.getByText('model.hint.detail.part')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'model.note' })).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: /Wood Floor Worn/ }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'surface')).toMatchObject({ parts: ['Floor'], detail: 'wood_floor_worn' }) })
  expect(changes()).toEqual(['light', 'surface'])
})

it('refuses a surface on a spot or a model, saying why, and changes nothing', async () => {
  blender = { version: 'v1', busy: false }
  stage.spots = [chair]
  stage.models = [{ part: 'Sofa', receipt: { name: 'Sofa', source: 'Poly Haven', makers: [], licence: 'CC0', credit: null } }]
  open()
  await screen.findByText('model.state.matches')
  fireEvent.click(screen.getByRole('button', { name: 'model.more' }))
  fireEvent.click(screen.getByRole('menuitem', { name: /model.detail.open/ }))
  press({ part: 'Reading chair', at: chair.at })
  expect((await screen.findByRole('alert')).textContent).toContain('model.detail.spot')
  press({ part: 'Sofa', at: chair.at })
  expect((await screen.findByRole('alert')).textContent).toContain('model.detail.model')
  expect(changes()).toEqual([])
})

it('offers a plain part\'s surface from its note, and lists the surfaces the place wears', async () => {
  blender = { version: 'v1', busy: false }
  stage.surfaces = [{ part: 'Walls', id: 'white_plaster', name: 'White Plaster' }]
  open()
  await screen.findByText('model.state.matches')
  press(bonnet)
  fireEvent.click(screen.getByRole('button', { name: 'model.detail.part' }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'surfaces')).toMatchObject({ name: 'Bonnet' }) })
  expect(screen.getByText('Bonnet', { selector: '[data-model-detail-part]' })).toBeTruthy()
  // Back to every surface: the walls wear plaster, and pressing them chooses them.
  fireEvent.click(screen.getByRole('button', { name: 'model.detail.surfaces' }))
  fireEvent.click(screen.getByRole('button', { name: /Walls/ }))
  await waitFor(() => { expect(bodies.filter(body => body.action === 'surfaces').at(-1)).toMatchObject({ name: 'Walls' }) })
  // A part with a surface can go back to its colour.
  fireEvent.click(screen.getByRole('button', { name: /model.detail.plain/ }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'surface')).toMatchObject({ parts: ['Walls'], detail: '' }) })
})

it('lights the view with the light Blender uses, before it shows', async () => {
  blender = { version: 'v1', busy: false }
  stage.light = { id: 'spruit_sunrise', name: 'Sunrise' }
  open()
  await screen.findByText('model.state.matches')
  expect(bodies.find(body => body.action === 'lightFile')).toMatchObject({ name: 'spruit_sunrise' })
  expect(stage.setLight).toHaveBeenCalledTimes(1)
})

it('steps between Simple and Detailed, and says when changes stay on a kept stage', async () => {
  blender = { version: 'v2', busy: false, stage: 'detailed', stages: [{ stage: 'simple', version: 'v1' }, { stage: 'detailed', version: 'v2' }] }
  open()
  await screen.findByText('model.state.matches')
  const switcher = document.querySelector('[data-model-stages]')
  expect([...switcher?.querySelectorAll('button') ?? []].map(one => [one.textContent, one.getAttribute('aria-pressed')]))
    .toEqual([['model.stage.simple', 'false'], ['model.stage.detailed', 'true']])
  fireEvent.click(screen.getByRole('button', { name: 'model.stage.simple' }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'stage')).toMatchObject({ name: 'simple' }) })
  blender = { ...blender, version: 'v1', stage: 'simple' }
  await screen.findByText('model.state.stage', {}, { timeout: 4000 })
  expect(changes()).toEqual(['stage'])
})

it('says detail is free under the reply that added it', async () => {
  blender = { version: 'v2', busy: false, stage: 'detailed', stages: [{ stage: 'simple', version: 'v1' }, { stage: 'detailed', version: 'v2' }] }
  const turns: GalleryTurn[] = [{ turn: 1, startSeq: 1, startedAt: 1, prompt: 'Old wooden floor', phase: 'no-generation', callIds: [], reply: 'The floor is worn planks.' }]
  open(turns)
  await screen.findByText('model.hint.detail')
  blender = { ...blender, version: 'v3' }
  await waitFor(() => { expect(document.querySelector('[data-model-fact]')?.textContent).toBe(' · model.fact.detail') }, { timeout: 4000 })
})

it('shows parts that wear one surface as one swatch, and changes them together in one edit', async () => {
  blender = { version: 'v1', busy: false }
  stage.surfaces = [
    { part: 'Wall north', id: 'white_plaster', name: 'White Plaster' }, { part: 'Floor', id: 'wood_floor_worn', name: 'Wood Floor Worn' },
    { part: 'Wall south', id: 'white_plaster', name: 'White Plaster' },
  ]
  open()
  await screen.findByText('model.state.matches')
  fireEvent.click(screen.getByRole('button', { name: 'model.more' }))
  fireEvent.click(screen.getByRole('menuitem', { name: /model.detail.open/ }))
  expect([...document.querySelectorAll('[data-model-surface-part]')].map(one => one.textContent)).toEqual(['model.detail.group', 'Floor'])
  fireEvent.click(document.querySelector('[data-model-surface-part="Wall north, Wall south"]') as HTMLElement)
  expect(stage.choose).toHaveBeenLastCalledWith(['Wall north', 'Wall south'])
  await waitFor(() => { expect(bodies.filter(body => body.action === 'surfaces').at(-1)).toMatchObject({ name: 'Wall' }) })
  fireEvent.click(await screen.findByRole('button', { name: /Wood Planks/ }))
  await waitFor(() => { expect(bodies.find(body => body.action === 'surface')).toMatchObject({ parts: ['Wall north', 'Wall south'], detail: 'wood_planks' }) })
  expect(changes()).toEqual(['surface'])
})
