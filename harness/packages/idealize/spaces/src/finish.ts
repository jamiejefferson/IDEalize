/**
 * Finishes (JJ, 14 Dec 2026): a chosen shape painted with materials by Meshy 7
 * retexture, keeping its shape. The sketch is sent from the project's own copy,
 * so a shape can be finished after the provider has deleted its copy, and the
 * sketch is kept beside the finish.
 *
 * Meshy returned the test chair at twice its sketch's size (16 Dec 2026), so
 * each finish is put back on its sketch's box before it is saved.
 * @module @idealize/spaces/finish
 */

import { readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { GENERATION_SCHEMA_VERSION, MEDIA_PRESETS, mediaModelFor, type GenCatalogEntry, type GenerationRequest, type GenModelRef } from '@idealize/generate'
import { matchSize } from './glb-size.ts'
import {
  allowedModels, askFirst, FINISH_TOOL, foldSketches, liveSketch, money, pictureFrom, setLive, sketchFile, sketchPrice, spentLine, turnOf,
  type Finish, type Sketch, type SketchHost,
} from './sketch.ts'

/** The model a finish runs on when the person has chosen none (JJ, 14 Dec 2026): Meshy 7 retexture. */
export const FINISH_DEFAULT: GenModelRef = { backend: 'fal', model: 'meshy/v7/retexture' }

/** The longest style Meshy takes, in characters. */
const MAX_STYLE = 800

/** What a finish asks for beyond the words: 2K pictures with metal, roughness and bumps, at the published price. */
const FINISH_SETTINGS = { texture_resolution: '2k', enable_pbr: true } as const

const FINISH_PRESET = MEDIA_PRESETS.find(preset => preset.id === 'finish')

/**
 * The model a finish runs on: this chat's pick, else the person's default,
 * else Meshy 7, else the first connected painting model.
 */
export function finishModel(host: SketchHost, events: readonly SessionEvent[]): GenCatalogEntry | undefined {
  const generation = host.generation
  if (generation === undefined || FINISH_PRESET === undefined) return undefined
  const usable = generation.compatible(FINISH_PRESET.requiredCapabilities)
  const { model: stored } = mediaModelFor(host.settings, events, 'finish')
  const wanted = stored ?? FINISH_DEFAULT
  const unkeyed = new Set(generation.credentials().filter(row => !row.connected).map(row => row.backend))
  return usable.find(entry => entry.backend === wanted.backend && entry.model.id === wanted.model)
    ?? usable.find(entry => !unkeyed.has(entry.backend) && entry.model.id.startsWith('meshy/'))
    ?? usable.find(entry => !unkeyed.has(entry.backend))
}

/** One finish call. */
export interface FinishCall {
  /** The shape's number in this chat. */
  shape: number
  /** The materials in words. */
  style?: string | undefined
  /** A picture in the project to paint in the style of. */
  picture?: string | undefined
}

/**
 * Paint one shape: check the shape, the words and the key before anything is
 * asked or sent, ask once per model in the chat, then send the saved sketch
 * and save the finish, put back at the sketch's size, beside it. A failed
 * finish is not tried again.
 * @param host - generation, artefacts, workspaces and the stored choice.
 * @param session - the chat.
 * @param call - the shape and its style.
 * @param exec - the tool call's id and abort signal.
 * @param exec.callId - the call.
 * @param exec.signal - stops waiting and cancels the finish.
 * @returns what the chat model reads back.
 */
export async function makeFinish(
  host: SketchHost,
  session: Session,
  call: FinishCall,
  exec: { callId?: unknown; signal?: AbortSignal | undefined },
): Promise<string> {
  const style = call.style?.trim() ?? ''
  const hasPicture = call.picture !== undefined && call.picture !== ''
  if (style === '' && !hasPicture) throw Error('Say what to paint it with (for example "brown leather and walnut"), or give a picture in the project. Nothing was sent.')
  if (style.length > MAX_STYLE) throw Error(`Describe the materials in ${String(MAX_STYLE)} characters or fewer. Nothing was sent.`)
  const { generation, artefacts, workspaces } = host
  if (generation === undefined || artefacts === undefined || workspaces === undefined) throw Error('Finishes are not available in this app.')
  const project = session.header.cwd
  if (project === undefined || project === '') throw Error('This chat has no project folder.')
  // A missing shape, or a shape whose file has gone, stops here, before anything is asked or spent.
  const { sketch, bytes: sketchBytes } = await sketchFile(session, call.shape).catch((error: unknown) => {
    throw Error(`${error instanceof Error ? error.message : String(error)} Nothing was sent or spent. Make one with sketch_model first.`)
  })
  const picture = hasPicture ? await pictureFrom(project, call.picture ?? '') : undefined
  const entry = finishModel(host, session.events)
  if (entry === undefined) throw Error('No painting model is available. Finishes run on a fal key: ask the person to add one under Models.')
  if (generation.credentials().some(row => row.backend === entry.backend && !row.connected)) {
    throw Error(`${entry.model.name} runs on the person's fal key, which is not connected. Ask them to add it under Models. Nothing was sent.`)
  }
  const chat = String(session.header.id)
  const now = liveSketch(chat)
  if (now.asking !== undefined || now.making !== undefined) throw Error('Something is already being made in this chat. Wait for it.')
  const price = sketchPrice(entry)
  const each = money(price)
  const words = style === '' ? 'in the style of the picture' : style

  if (!allowedModels(session.events).has(entry.model.id)) {
    const cost = price === undefined ? 'Its provider publishes no price, so it may charge your fal account.' : `It costs about ${each} on your fal account.`
    await askFirst(session, entry, {
      question: `Finish shape ${String(sketch.shape)} with ${entry.model.name}? ${cost}`,
      model: entry.model.name,
      price: each,
      count: 1,
    }, words, exec.signal)
  }

  const workspace = await workspaces.resolveByPath(project) ?? await workspaces.create(project)
  setLive(chat, { making: { prompt: words, count: 1, done: 0, model: entry.model.name, price: each, finish: sketch.shape } })
  const request: GenerationRequest = {
    schemaVersion: GENERATION_SCHEMA_VERSION,
    taskIntent: FINISH_PRESET?.taskIntent ?? 'generate-model',
    requiredCapabilities: FINISH_PRESET?.requiredCapabilities ?? [],
    model: { backend: entry.backend, model: entry.model.id },
    prompt: style,
    settings: { ...FINISH_SETTINGS },
    // The sketch goes from the project's own copy; the provider's copy may be gone.
    attachments: [{ mediaType: 'model/gltf-binary', data: sketchBytes.toString('base64') }, ...picture === undefined ? [] : [picture]],
    projectPath: workspace.path,
  }
  let saved: { id: string; storage: { relPath: string } }
  let scale = 1
  try {
    const result = await generation.generate(request, undefined, exec.signal)
    const output = result.outputs[0]
    if (output === undefined) throw Error(`${entry.model.name} sent back no model.`)
    const matched = matchSize(new Uint8Array(Buffer.from(output.data, 'base64')), new Uint8Array(sketchBytes))
    scale = matched.scale
    saved = await artefacts.create({
      session,
      mediaType: output.mediaType,
      bytes: matched.bytes,
      settings: {
        shape: sketch.shape, style, modelName: entry.model.name, ...FINISH_SETTINGS,
        ...price === undefined ? {} : { price },
        ...call.picture === undefined || call.picture === '' ? {} : { picture: call.picture },
        ...scale === 1 ? {} : { resized: scale },
      },
      sourceTask: { turnSeq: turnOf(session, exec.callId), callId: exec.callId as never, toolName: FINISH_TOOL },
      provenance: { provider: result.backend, model: result.model, workspaceId: workspace.id as never },
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const failed = { reason, prompt: words, model: entry.model.name, finish: sketch.shape }
    setLive(chat, exec.signal?.aborted === true ? undefined : { failed })
    throw Error(`${entry.model.name} sent back an error, so shape ${String(sketch.shape)} has no finish. Its reason: ${reason}. `
      + 'It was not tried again. Tell the person, and let them decide whether to try again.', { cause: error })
  }
  setLive(chat, undefined)
  return JSON.stringify({
    shape: sketch.shape,
    file: saved.storage.relPath,
    sketch: sketch.path,
    model: entry.model.name,
    ...price === undefined ? {} : { price: each },
    ...scale === 1 ? {} : { resized: `${entry.model.name} sent it at ${String(Math.round(100 / scale))}% of the sketch's size; it was put back at the sketch's size.` },
    spent: spentLine(foldSketches(session.events)),
    next: 'The 3D view compares the sketch and the finish. The grey sketch is kept. place_sketch puts the finish in the room.',
  })
}

/**
 * Read a shape's newest finish from the project.
 * @param session - the chat.
 * @param shape - the shape's number in this chat.
 * @returns the shape, its finish and the finish's file.
 */
export async function finishFile(session: Session, shape: number): Promise<{ sketch: Sketch; finish: Finish; bytes: Buffer }> {
  const sketch = foldSketches(session.events).find(one => one.shape === shape)
  const finish = sketch?.finishes.at(-1)
  const project = session.header.cwd
  if (sketch === undefined || finish === undefined || project === undefined) throw Error(`Shape ${String(shape)} has no finish.`)
  const full = resolve(join(project, finish.path))
  if (relative(project, full).startsWith('..')) throw Error('That finish is outside the project.')
  return { sketch, finish, bytes: await readFile(full) }
}
