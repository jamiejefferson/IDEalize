/**
 * finish_model (stage 5, board 07): a chosen shape painted by Meshy 7, kept at
 * its sketch's size, with the grey sketch kept beside it.
 */
import { mkdirSync, mkdtempSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Session } from '@deepseek-ai/dsh-session'
import type { CapabilityRequirement, GenCatalogEntry, GenerationRequest } from '@idealize/generate'
import { describe, expect, it, vi } from 'vitest'
import { finishFile, makeFinish } from '../src/finish.ts'
import { glbBox } from '../src/glb-size.ts'
import { ALLOWED_EVENT, answerSketch, foldSketches, liveSketch, spentLine, SKETCH_TOOL, type SketchHost } from '../src/sketch.ts'
import { glb } from './glb-fixture.ts'

/** The sketch, 1 m wide, and the finish Meshy sends back at twice its size, as it did on 16 Dec 2026. */
const SKETCH = glb([-0.5, -0.37, -0.46], [0.5, 0.37, 0.46])
const DOUBLED = glb([-1, -0.74, -0.92], [1, 0.74, 0.92])

function entry(id: string, name: string, extra: Partial<GenCatalogEntry['model']> = {}): GenCatalogEntry {
  return {
    backend: 'fal',
    model: { id, name, artefact: 'model', inputModalities: ['text', 'model'], requiredInputs: ['model'], outputMediaTypes: ['model/gltf-binary'], ...extra },
  } as GenCatalogEntry
}

const CATALOGUE = [
  entry('fal-ai/trellis-2/retexture', 'Trellis 2 Retexture'),
  entry('meshy/v7/retexture', 'Meshy 7 Retexture', { price: { unitPrice: 0.3, unit: 'requests', currency: 'USD', perOutput: { amount: 0.3, output: 'model' } } }),
]

let chats = 0
/** A chat in a fresh project folder with shape 1 already sketched and saved. */
async function chat(): Promise<{ session: Session; project: string; id: string }> {
  const project = mkdtempSync(join(tmpdir(), 'finish-'))
  const id = `finish-chat-${String(chats += 1)}`
  const events: { type: string; data: unknown; time: number }[] = []
  const session = {
    header: { id, cwd: project },
    events,
    append(type: string, data: unknown) { events.push({ type, data, time: Date.now() }) },
  } as unknown as Session
  mkdirSync(join(project, 'Models'), { recursive: true })
  await writeFile(join(project, 'Models/shape1.glb'), SKETCH)
  events.push({ type: 'artefact/created', time: 0, data: { record: {
    id: 'sketch-1', mediaType: 'model/gltf-binary', storage: { relPath: 'Models/shape1.glb' },
    settings: { prompt: 'a swivel lounge chair', modelName: 'Tripo H3.1', price: { amount: 0.1, currency: 'USD', from: 'listed' } },
    sourceTask: { toolName: SKETCH_TOOL }, provenance: { model: 'tripo3d/h3.1/text-to-3d', createdAt: '2026-12-16T12:00:00.000Z' },
  } } })
  return { session, project, id }
}

/** A pretend fal that records each request and sends back the doubled finish, or fails. */
function host(options: { connected?: boolean; fail?: boolean } = {}) {
  const sent: GenerationRequest[] = []
  let made = 0
  const services: SketchHost = {
    generation: {
      compatible: (requirements: readonly CapabilityRequirement[]) => CATALOGUE.filter(one =>
        requirements.every(need => need.inputModalities.every(modality => one.model.inputModalities.includes(modality)))),
      credentials: () => [{ backend: 'fal', displayName: 'fal.ai', env: 'FAL_KEY', connected: options.connected ?? true, artefacts: ['model'] }],
      generate: (request: GenerationRequest) => {
        sent.push(request)
        if (options.fail === true) return Promise.reject(Error('Meshy could not read the model'))
        return Promise.resolve({
          schemaVersion: 1, backend: 'fal', model: request.model.model, artefact: 'model' as const,
          outputs: [{ mediaType: 'model/gltf-binary', data: Buffer.from(DOUBLED).toString('base64') }], timestamp: 0,
        })
      },
    },
    artefacts: {
      create: async (request) => {
        made += 1
        const relPath = `Models/2026-12-16_finish${String(made)}.glb`
        const project = (request.session.header as { cwd: string }).cwd
        mkdirSync(dirname(join(project, relPath)), { recursive: true })
        await writeFile(join(project, relPath), request.bytes)
        const record = {
          id: `finish-${String(made)}`, mediaType: request.mediaType, storage: { relPath }, settings: request.settings,
          sourceTask: request.sourceTask, provenance: { ...request.provenance, createdAt: '2026-12-16T14:20:00.000Z' },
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

describe('finish_model', () => {
  it('refuses a shape that does not exist, or no style, before anything is asked or sent', async () => {
    const { session, id } = await chat()
    const { services, sent } = host()
    await expect(makeFinish(services, session, { shape: 2, style: 'walnut' }, {})).rejects.toThrow('Nothing was sent or spent. Make one with sketch_model first.')
    await expect(makeFinish(services, session, { shape: 1 }, {})).rejects.toThrow('Say what to paint it with')
    await expect(makeFinish(services, session, { shape: 1, style: 'x'.repeat(801) }, {})).rejects.toThrow('800 characters or fewer')
    await expect(makeFinish(host({ connected: false }).services, session, { shape: 1, style: 'walnut' }, {})).rejects.toThrow('not connected')
    expect(liveSketch(id)).toEqual({})
    expect(sent).toEqual([])
  })

  it('asks first, naming Meshy 7 and its price, and sends nothing when the person says no', async () => {
    const { session, id } = await chat()
    const { services, sent } = host()
    const settled = makeFinish(services, session, { shape: 1, style: 'brown leather and walnut' }, {}).catch((error: unknown) => error)
    expect(await answer(id, false)).toBe('Finish shape 1 with Meshy 7 Retexture? It costs about $0.30 on your fal account.')
    expect(String(await settled)).toContain('Nothing was sent or spent')
    expect(sent).toEqual([])
    expect(foldSketches(session.events)[0]?.finishes).toEqual([])
  })

  it('sends the saved sketch, saves the finish at the sketch\'s size beside it, and asks once in the chat', async () => {
    const { session, id, project } = await chat()
    const { services, sent } = host()
    const call = makeFinish(services, session, { shape: 1, style: 'brown leather and walnut' }, {})
    await vi.waitFor(() => { expect(liveSketch(id).asking).toBeDefined() })
    expect(answerSketch(id, true)).toBe(true)
    const reply = JSON.parse(await call) as { file: string; sketch: string; price: string; spent: string; resized: string }

    // The project's own copy of the sketch goes to Meshy with the words, at 2K with PBR maps.
    expect(sent).toHaveLength(1)
    expect(sent[0]?.model).toEqual({ backend: 'fal', model: 'meshy/v7/retexture' })
    expect(sent[0]?.prompt).toBe('brown leather and walnut')
    expect(sent[0]?.settings).toEqual({ texture_resolution: '2k', enable_pbr: true })
    expect(sent[0]?.attachments).toEqual([{ mediaType: 'model/gltf-binary', data: Buffer.from(SKETCH).toString('base64') }])

    // The finish stands in the sketch's box, and the sketch file is still there.
    const saved = new Uint8Array(await readFile(join(project, reply.file)))
    expect(glbBox(saved)?.min.map(value => Math.round(value * 1e6) / 1e6)).toEqual([-0.5, -0.37, -0.46])
    expect(new Uint8Array(await readFile(join(project, 'Models/shape1.glb')))).toEqual(SKETCH)
    expect(reply.sketch).toBe('Models/shape1.glb')
    expect(reply.resized).toContain('200%')
    expect(reply.price).toBe('$0.30')
    expect(reply.spent).toBe('1 shape and 1 finish, about $0.40 so far')

    const [shape] = foldSketches(session.events)
    expect(shape?.finishes.map(one => [one.style, one.modelName, one.price?.amount])).toEqual([['brown leather and walnut', 'Meshy 7 Retexture', 0.3]])
    expect((await finishFile(session, 1)).finish.id).toBe('finish-1')
    expect(liveSketch(id)).toEqual({})

    // A second finish on the same model runs without asking; the newest is the one shown.
    await makeFinish(services, session, { shape: 1, style: 'cream boucle and oak' }, {})
    expect(session.events.filter(event => event.type === ALLOWED_EVENT)).toHaveLength(1)
    expect((await finishFile(session, 1)).finish.style).toBe('cream boucle and oak')
    expect(spentLine(foldSketches(session.events))).toBe('1 shape and 2 finishes, about $0.70 so far')
  })

  it('sends a style picture with the sketch', async () => {
    const { session, id, project } = await chat()
    await writeFile(join(project, 'swatch.png'), 'PNGBYTES')
    session.append(ALLOWED_EVENT, { model: 'meshy/v7/retexture' })
    const { services, sent } = host()
    await makeFinish(services, session, { shape: 1, picture: 'swatch.png' }, {})
    expect(sent[0]?.attachments?.map(one => one.mediaType)).toEqual(['model/gltf-binary', 'image/png'])
    expect(foldSketches(session.events)[0]?.finishes[0]?.picture).toBe('swatch.png')
    expect(liveSketch(id)).toEqual({})
  })

  it('does not try a failed finish again, and shows why', async () => {
    const { session, id } = await chat()
    session.append(ALLOWED_EVENT, { model: 'meshy/v7/retexture' })
    const { services, sent } = host({ fail: true })
    await expect(makeFinish(services, session, { shape: 1, style: 'walnut' }, {})).rejects.toThrow('It was not tried again')
    expect(sent).toHaveLength(1)
    expect(liveSketch(id).failed).toMatchObject({ reason: 'Meshy could not read the model', finish: 1, model: 'Meshy 7 Retexture' })
    expect(foldSketches(session.events)[0]?.finishes).toEqual([])
  })
})
