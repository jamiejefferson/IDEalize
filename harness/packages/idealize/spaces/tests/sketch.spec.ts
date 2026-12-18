import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Session } from '@deepseek-ai/dsh-session'
import type { CapabilityRequirement, GenCatalogEntry, GenerationRequest } from '@idealize/generate'
import { describe, expect, it, vi } from 'vitest'
import {
  ALLOWED_EVENT, answerSketch, foldSketches, liveSketch, makeSketches, sketchFile, spentLine, type SketchHost,
} from '../src/sketch.ts'

/** A 384-byte binary glTF holding one triangle. */
const GLB = Buffer.from('Z2xURgIAAACAAQAAQAEAAEpTT057ImFzc2V0Ijp7InZlcnNpb24iOiIyLjAifX0=', 'base64')
const LISTED = { unitPrice: 0.1, unit: 'requests', currency: 'USD', perOutput: { amount: 0.1, output: 'model' as const } }

function entry(id: string, name: string, extra: Partial<GenCatalogEntry['model']> = {}): GenCatalogEntry {
  return {
    backend: 'fal',
    model: { id, name, artefact: 'model', inputModalities: ['text'], outputMediaTypes: ['model/gltf-binary'], ...extra },
  } as GenCatalogEntry
}

const CATALOGUE = [
  entry('tripo3d/p2/text-to-3d', 'Tripo P2', { price: { ...LISTED, unitPrice: 1, perOutput: { amount: 1, output: 'model' } } }),
  entry('tripo3d/h3.1/text-to-3d', 'Tripo H3.1', { price: LISTED }),
  entry('tripo3d/h3.1/image-to-3d', 'Tripo H3.1', { inputModalities: ['text', 'image'], requiredInputs: ['image'] }),
]

let chats = 0
/** A chat in a fresh project folder, with a log the sketch code appends to. */
function chat(): { session: Session; project: string; id: string } {
  const project = mkdtempSync(join(tmpdir(), 'sketch-'))
  const id = `chat-${String(chats += 1)}`
  const events: { type: string; data: unknown; time: number }[] = []
  const session = {
    header: { id, cwd: project },
    events,
    append(type: string, data: unknown) { events.push({ type, data, time: Date.now() }) },
  } as unknown as Session
  return { session, project, id }
}

/** The host services: a pretend fal that records each request, an artefact store that writes into the project. */
function host(options: { connected?: boolean; fail?: (call: number) => boolean; catalogue?: GenCatalogEntry[] } = {}) {
  const sent: GenerationRequest[] = []
  const catalogue = options.catalogue ?? CATALOGUE
  let made = 0
  const services: SketchHost = {
    generation: {
      compatible: (requirements: readonly CapabilityRequirement[]) => catalogue.filter(one =>
        requirements.every(need => need.inputModalities.every(modality => one.model.inputModalities.includes(modality)))),
      credentials: () => [{ backend: 'fal', displayName: 'fal.ai', env: 'FAL_KEY', connected: options.connected ?? true, artefacts: ['model'] }],
      generate: (request: GenerationRequest) => {
        sent.push(request)
        if (options.fail?.(sent.length) === true) return Promise.reject(Error('Tripo refused the prompt'))
        return Promise.resolve({
          schemaVersion: 1, backend: 'fal', model: request.model.model, artefact: 'model' as const,
          outputs: [{ mediaType: 'model/gltf-binary', data: GLB.toString('base64') }], timestamp: 0,
        })
      },
    },
    artefacts: {
      create: async (request) => {
        made += 1
        const relPath = `Models/2026-12-16_shape${String(made)}.glb`
        const project = (request.session.header as { cwd: string }).cwd
        mkdirSync(dirname(join(project, relPath)), { recursive: true })
        await writeFile(join(project, relPath), request.bytes)
        const record = {
          id: `artefact-${String(made)}`, mediaType: request.mediaType, storage: { relPath }, settings: request.settings,
          sourceTask: request.sourceTask, provenance: { ...request.provenance, createdAt: '2026-12-16T12:00:00.000Z' },
        }
        ;(request.session as unknown as { append(type: string, data: unknown): void }).append('artefact/created', { record })
        return record
      },
    },
    workspaces: {
      resolveByPath: (path: string) => Promise.resolve({ id: 'project', path }),
      create: (path: string) => Promise.resolve({ id: 'project', path }),
    },
  }
  return { services, sent }
}

/** Wait for the question card, then answer it. */
async function answer(id: string, yes: boolean): Promise<string> {
  let question = ''
  await vi.waitFor(() => {
    const asking = liveSketch(id).asking
    if (asking === undefined) throw Error('no question yet')
    question = asking.question
  })
  expect(answerSketch(id, yes)).toBe(true)
  return question
}

describe('sketch_model', () => {
  it('refuses more than four shapes in one call before anything is asked or sent', async () => {
    const { session, id } = chat()
    const { services, sent } = host()
    await expect(makeSketches(services, session, { prompt: 'a chair', count: 5 }, {})).rejects.toThrow('1 to 4 shapes')
    await expect(makeSketches(services, session, { prompt: 'a chair', count: 0 }, {})).rejects.toThrow('1 to 4 shapes')
    expect(liveSketch(id)).toEqual({})
    expect(sent).toEqual([])
  })

  it('asks first, naming the model and its price, and sends nothing when the person says no', async () => {
    const { session, id, project } = chat()
    const { services, sent } = host()
    const call = makeSketches(services, session, { prompt: 'a deep reading chair that swivels' }, {})
    const settled = call.catch((error: unknown) => error)
    expect(await answer(id, false)).toBe('Sketch this with Tripo H3.1? It costs about $0.10 a shape on your fal account.')
    expect(String(await settled)).toContain('Nothing was sent or spent')
    expect(sent).toEqual([])
    expect(foldSketches(session.events)).toEqual([])
    expect(session.events.some(event => event.type === ALLOWED_EVENT)).toBe(false)
    expect(liveSketch(id)).toEqual({ refused: { prompt: 'a deep reading chair that swivels' } })
    await expect(readFile(join(project, 'Models'))).rejects.toThrow()
  })

  it('makes every shape once allowed, saves each into the project, and asks once per model in the chat', async () => {
    const { session, id, project } = chat()
    const { services, sent } = host()
    const call = makeSketches(services, session, { prompt: 'a lounge chair', count: 3, spot: 'Reading chair' }, {})
    expect(await answer(id, true)).toBe('Sketch 3 shapes with Tripo H3.1? They cost about $0.30 on your fal account, $0.10 each.')
    const reply = JSON.parse(await call) as { shapes: { shape: number; file: string }[]; each: string; spent: string }
    expect(reply.shapes.map(shape => shape.shape).sort()).toEqual([1, 2, 3])
    expect(reply.each).toBe('$0.10')
    expect(reply.spent).toBe('3 shapes, about $0.30 so far')
    // Untextured, so only the shape is paid for.
    expect(sent.map(request => [request.model.model, request.settings])).toEqual(Array(3).fill(['tripo3d/h3.1/text-to-3d', { texture: false, pbr: false }]))
    for (const shape of reply.shapes) expect(await readFile(join(project, shape.file))).toEqual(GLB)
    const saved = foldSketches(session.events)
    expect(saved.map(shape => [shape.shape, shape.spot, shape.price?.amount, shape.price?.from])).toEqual([
      [1, 'Reading chair', 0.1, 'listed'], [2, 'Reading chair', 0.1, 'listed'], [3, 'Reading chair', 0.1, 'listed'],
    ])
    expect(liveSketch(id)).toEqual({})

    // The second call on the same model runs without asking.
    const again = JSON.parse(await makeSketches(services, session, { prompt: 'a lounge chair, lower' }, {})) as { spent: string }
    expect(again.spent).toBe('4 shapes, about $0.40 so far')
    expect(sent).toHaveLength(4)
  })

  it('keeps a saved shape readable from the project after the provider has gone', async () => {
    const { session, id } = chat()
    const { services } = host()
    const call = makeSketches(services, session, { prompt: 'a stool' }, {})
    await answer(id, true)
    await call
    // fal no longer answers; the shape is read from the project, not fetched.
    services.generation = undefined
    const { sketch, bytes } = await sketchFile(session, 1)
    expect(bytes).toEqual(GLB)
    expect(sketch.modelName).toBe('Tripo H3.1')
    await expect(sketchFile(session, 2)).rejects.toThrow('There is no shape 2')
  })

  it('does not try a failed shape again, and says so when none came back', async () => {
    const some = chat()
    const partly = host({ fail: call => call === 2 })
    const call = makeSketches(partly.services, some.session, { prompt: 'a lamp', count: 2 }, {})
    await answer(some.id, true)
    expect(JSON.parse(await call)).toMatchObject({ failed: 1, reason: 'Tripo refused the prompt' })
    expect(partly.sent).toHaveLength(2)

    const none = chat()
    const failing = host({ fail: () => true })
    const lost = makeSketches(failing.services, none.session, { prompt: 'a lamp' }, {}).catch((error: unknown) => error)
    await answer(none.id, true)
    expect(String(await lost)).toContain('It was not tried again')
    expect(failing.sent).toHaveLength(1)
    expect(liveSketch(none.id).failed).toEqual({ reason: 'Tripo refused the prompt', prompt: 'a lamp', model: 'Tripo H3.1' })
  })

  it('stops waiting when the turn is stopped, and sends nothing', async () => {
    const { session, id } = chat()
    const { services, sent } = host()
    const stop = new AbortController()
    const call = makeSketches(services, session, { prompt: 'a chair' }, { signal: stop.signal }).catch((error: unknown) => error)
    await vi.waitFor(() => { if (liveSketch(id).asking === undefined) throw Error('no question yet') })
    stop.abort()
    expect(String(await call)).toContain('did not allow')
    expect(sent).toEqual([])
    expect(liveSketch(id)).toEqual({})
  })

  it('says the key is missing before asking anything', async () => {
    const { session, id } = chat()
    const { services, sent } = host({ connected: false })
    await expect(makeSketches(services, session, { prompt: 'a chair' }, {})).rejects.toThrow('not connected')
    expect(liveSketch(id)).toEqual({})
    expect(sent).toEqual([])
  })

  it('starts from a picture in the project on the picture model of the same family', async () => {
    const { session, id, project } = chat()
    writeFileSync(join(project, 'chair.png'), Buffer.from('PNGBYTES'))
    const { services, sent } = host()
    await expect(makeSketches(services, session, { prompt: 'this chair', picture: '../outside.png' }, {})).rejects.toThrow('inside the project')
    const call = makeSketches(services, session, { prompt: 'this chair', picture: 'chair.png' }, {})
    // No listed price yet: the research figure for a shape from a picture.
    expect(await answer(id, true)).toBe('Sketch this with Tripo H3.1? It costs about $0.20 a shape on your fal account.')
    await call
    expect(sent[0]?.model.model).toBe('tripo3d/h3.1/image-to-3d')
    expect(sent[0]?.attachments).toEqual([{ mediaType: 'image/png', data: Buffer.from('PNGBYTES').toString('base64') }])
    expect(foldSketches(session.events)[0]?.price).toEqual({ amount: 0.2, currency: 'USD', from: 'researched' })
  })

  it('adds up only prices per shape', () => {
    const shape = { id: 'a', path: 'p', prompt: '', model: 'm', modelName: 'M', made: '', finishes: [] }
    expect(spentLine([])).toBeUndefined()
    expect(spentLine([{ ...shape, shape: 1 }])).toBe('1 shape')
    expect(spentLine([
      { ...shape, shape: 1, price: { amount: 0.1, currency: 'USD', from: 'listed' } },
      { ...shape, shape: 2, price: { amount: 0.02, currency: 'USD', from: 'listed', unit: 'second' } },
    ])).toBe('2 shapes, about $0.10 so far')
  })
})
