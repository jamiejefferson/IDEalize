/**
 * Sketches (JJ, 14 Dec 2026): a plain grey 3D shape made by a paid model, so
 * the person can choose a shape before paying for a surface. Each one runs on
 * the person's own fal key and is saved into the project as it arrives, so it
 * outlasts the provider's copy.
 *
 * Before the first sketch on each model in a chat, the 3D view asks, naming
 * the model and its price, and nothing is sent until the person allows it.
 * That holds on Full access too (JJ, 14 Dec 2026): the approval service
 * answers every question with no there, so the view asks through its own card.
 * @module @idealize/spaces/sketch
 */

import { readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  GENERATION_SCHEMA_VERSION,
  MEDIA_PRESETS,
  mediaModelFor,
  type ActivityModelsSectionFace,
  type BackendCredentialState,
  type CapabilityRequirement,
  type GenAttachment,
  type GenCatalogEntry,
  type GenerationRequest,
  type GenerationResult,
  type GenModelRef,
} from '@idealize/generate'

/** The model a sketch runs on when the person has chosen none (JJ, 14 Dec 2026): Tripo H3.1, untextured. */
export const SKETCH_DEFAULT: GenModelRef = { backend: 'fal', model: 'tripo3d/h3.1/text-to-3d' }

/** The most shapes one call may make. The 3D view offers one at a time; four leaves room for "a few options". */
export const MAX_SKETCHES = 4

/** The largest picture a sketch may start from. */
const MAX_PICTURE = 20 * 1024 * 1024

const PICTURE_TYPES: Readonly<Record<string, string>> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }

/**
 * What a sketch asks the model for beyond the words: no surface, so only the
 * shape is paid for. Tripo names these inputs; other families take their own
 * defaults.
 */
function plainSettings(model: string): Record<string, boolean> {
  return model.startsWith('tripo3d/') ? { texture: false, pbr: false } : {}
}

/**
 * Prices from the 14 Dec 2026 research, used only while fal's own price list
 * has not been read (it needs the key). Untextured shapes from words and from
 * a picture.
 */
const RESEARCHED: Readonly<Record<string, number>> = {
  'tripo3d/h3.1/text-to-3d': 0.1,
  'tripo3d/h3.1/image-to-3d': 0.2,
  'tripo3d/p1/text-to-3d': 0.3,
  'tripo3d/p2/text-to-3d': 1,
  // A finish at 2K, the size `finish_model` asks for.
  'meshy/v7/retexture': 0.3,
}

/** One shape's price as the person reads it. */
export interface SketchPrice {
  amount: number
  currency: string
  /** Where the figure comes from: fal's own list, or the research while fal's is unread. */
  from: 'listed' | 'researched'
  /** fal's unit, when its list prices something other than one shape ("second"). */
  unit?: string | undefined
}

/**
 * The price of one shape on a model: fal's listed price per model, else its
 * unit price when the unit is one run, else the researched figure.
 * @param entry - the model.
 * @returns the price, or undefined when nothing states one.
 */
export function sketchPrice(entry: GenCatalogEntry): SketchPrice | undefined {
  const price = entry.model.price
  if (price?.perOutput !== undefined) return { amount: price.perOutput.amount, currency: price.currency, from: 'listed' }
  if (price !== undefined) return { amount: price.unitPrice, currency: price.currency, from: 'listed', unit: price.unit }
  const researched = RESEARCHED[entry.model.id]
  return researched === undefined ? undefined : { amount: researched, currency: 'USD', from: 'researched' }
}

/** A price as the buttons show it: `$0.10`. */
export function money(price: SketchPrice | undefined): string {
  if (price === undefined) return ''
  // Below a cent, as fal prices some units, two places would read as nothing.
  const amount = price.amount.toFixed(price.amount > 0 && price.amount < 0.01 ? 4 : 2)
  const figure = price.currency === 'USD' ? `$${amount}` : `${amount} ${price.currency}`
  return price.unit === undefined ? figure : `${figure} per ${price.unit}`
}

/** One finish painted on a shape, as the chat's log records it. */
export interface Finish {
  /** The artefact id. */
  id: string
  /** Where it is saved, relative to the project. */
  path: string
  /** The words it was painted from ("brown leather and walnut"), or empty when a picture guided it. */
  style: string
  /** A picture in the project it was painted from, when there was one. */
  picture?: string | undefined
  model: string
  modelName: string
  price?: SketchPrice | undefined
  made: string
}

/** One saved shape, as the chat's log records it. */
export interface Sketch {
  /** The artefact id. */
  id: string
  /** Its number in this chat, from 1. */
  shape: number
  /** Where it is saved, relative to the project. */
  path: string
  prompt: string
  /** The model that made it, and its name. */
  model: string
  modelName: string
  /** The published price when it was made. */
  price?: SketchPrice | undefined
  /** The spot it was made for, when there was one. */
  spot?: string | undefined
  made: string
  /** Its finishes, oldest first; the newest is the one shown and placed. */
  finishes: Finish[]
}

/** The tool whose shapes these are. */
export const SKETCH_TOOL = 'sketch_model'

/** The tool that paints a shape. */
export const FINISH_TOOL = 'finish_model'

/**
 * Every shape this chat has made, in order, from its `artefact/created` events.
 * @param events - the chat's log.
 * @returns the shapes, numbered from 1.
 */
export function foldSketches(events: readonly SessionEvent[]): Sketch[] {
  const shapes: Sketch[] = []
  for (const event of events as readonly { type: string; data?: unknown }[]) {
    if (event.type !== 'artefact/created') continue
    const record = (event.data as { record?: {
      id?: unknown
      mediaType?: unknown
      storage?: { relPath?: unknown }
      settings?: unknown
      sourceTask?: { toolName?: unknown }
      provenance?: { model?: unknown; createdAt?: unknown }
    } } | undefined)?.record
    const tool = record?.sourceTask?.toolName
    if ((tool !== SKETCH_TOOL && tool !== FINISH_TOOL) || typeof record?.mediaType !== 'string' || !record.mediaType.startsWith('model/')) continue
    const settings = (record.settings ?? {}) as {
      prompt?: unknown
      price?: unknown
      spot?: unknown
      modelName?: unknown
      shape?: unknown
      style?: unknown
      picture?: unknown
    }
    const price = settings.price as SketchPrice | undefined
    if (tool === FINISH_TOOL) {
      shapes.find(one => one.shape === settings.shape)?.finishes.push({
        id: String(record.id),
        path: String(record.storage?.relPath),
        style: typeof settings.style === 'string' ? settings.style : '',
        picture: typeof settings.picture === 'string' ? settings.picture : undefined,
        model: String(record.provenance?.model),
        modelName: typeof settings.modelName === 'string' ? settings.modelName : String(record.provenance?.model),
        price: typeof price?.amount === 'number' ? price : undefined,
        made: String(record.provenance?.createdAt),
      })
      continue
    }
    shapes.push({
      id: String(record.id),
      shape: shapes.length + 1,
      path: String(record.storage?.relPath),
      prompt: typeof settings.prompt === 'string' ? settings.prompt : '',
      model: String(record.provenance?.model),
      modelName: typeof settings.modelName === 'string' ? settings.modelName : String(record.provenance?.model),
      price: typeof price?.amount === 'number' ? price : undefined,
      spot: typeof settings.spot === 'string' ? settings.spot : undefined,
      made: String(record.provenance?.createdAt),
      finishes: [],
    })
  }
  return shapes
}

/**
 * What this chat has spent on shapes and finishes, at the published prices:
 * "3 shapes, about $0.30 so far", "3 shapes and 1 finish, about $0.60 so far".
 * @param shapes - the chat's shapes.
 * @returns the line, or undefined before the first shape.
 */
export function spentLine(shapes: readonly Sketch[]): string | undefined {
  if (shapes.length === 0) return undefined
  const finishes = shapes.flatMap(shape => shape.finishes)
  // A price per second or per unit is not a price per shape, so it is not added up.
  const priced = [...shapes, ...finishes].filter(one => one.price !== undefined && one.price.unit === undefined)
  const total = priced.reduce((sum, one) => sum + (one.price?.amount ?? 0), 0)
  const count = `${String(shapes.length)} ${shapes.length === 1 ? 'shape' : 'shapes'}`
    + (finishes.length === 0 ? '' : ` and ${String(finishes.length)} ${finishes.length === 1 ? 'finish' : 'finishes'}`)
  if (priced.length === 0) return count
  return `${count}, about ${money({ amount: total, currency: priced[0]?.price?.currency ?? 'USD', from: 'listed' })} so far`
}

/** The person's yes to a model in this chat, kept in its log so a resumed chat does not ask again. */
export const ALLOWED_EVENT = 'idealize/sketch-allowed' as const

/** The models this chat has allowed. */
export function allowedModels(events: readonly SessionEvent[]): Set<string> {
  const allowed = new Set<string>()
  for (const event of events as readonly { type: string; data?: unknown }[]) {
    const model = (event.data as { model?: unknown } | undefined)?.model
    if (event.type === ALLOWED_EVENT && typeof model === 'string') allowed.add(model)
  }
  return allowed
}

/** A question on screen, waiting for Allow or Don't allow. */
export interface Asking {
  question: string
  model: string
  price: string
  count: number
}

/** What is happening with sketches in one chat right now. A finish names its shape. */
export interface Live {
  asking?: Asking | undefined
  making?: { prompt: string; count: number; done: number; model: string; price: string; finish?: number | undefined } | undefined
  failed?: { reason: string; prompt: string; model: string; finish?: number | undefined } | undefined
  /** The person said no to the last question. */
  refused?: { prompt: string } | undefined
}

const live = new Map<string, Live>()
const answers = new Map<string, (yes: boolean) => void>()

/**
 * The live state of one chat's sketches.
 * @param chat - the chat id.
 * @returns what is waiting, being made or went wrong.
 */
export function liveSketch(chat: string): Live {
  return live.get(chat) ?? {}
}

/**
 * The person answered the question on screen.
 * @param chat - the chat id.
 * @param yes - Allow, or Don't allow.
 * @returns whether a question was waiting.
 */
export function answerSketch(chat: string, yes: boolean): boolean {
  const answer = answers.get(chat)
  if (answer === undefined) return false
  answer(yes)
  return true
}

/** Forget a chat's last failure or refusal once the view has shown it and the person moved on. */
export function clearSketch(chat: string): void {
  const now = live.get(chat)
  if (now?.asking === undefined && now?.making === undefined) live.delete(chat)
}

/** The services a sketch reads, structurally, so this package composes without them. */
export interface SketchHost {
  generation?: {
    compatible(requirements: readonly CapabilityRequirement[]): GenCatalogEntry[]
    credentials(): BackendCredentialState[]
    generate(request: GenerationRequest, onProgress?: undefined, signal?: AbortSignal): Promise<GenerationResult>
  } | undefined
  artefacts?: {
    create(request: {
      session: Session
      mediaType: string
      bytes: Uint8Array
      settings: Record<string, unknown>
      sourceTask: { turnSeq: number; callId: never; toolName: string }
      provenance: { provider: string; model: string; workspaceId: never }
    }): Promise<{ id: string; storage: { relPath: string } }>
  } | undefined
  workspaces?: {
    resolveByPath(path: string): Promise<{ id: unknown; path: string } | undefined>
    create(path: string): Promise<{ id: unknown; path: string }>
  } | undefined
  settings?: ActivityModelsSectionFace | undefined
}

/** One sketch call. */
export interface SketchCall {
  prompt: string
  count?: number | undefined
  /** A picture in the project to start from. */
  picture?: string | undefined
  /** The spot the shape is for. */
  spot?: string | undefined
}

const SKETCH_PRESET = MEDIA_PRESETS.find(preset => preset.id === 'sketch')

/**
 * The model a call runs on: this chat's pick, else the person's default, else
 * Tripo H3.1, else the first connected 3D model. A call from a picture runs on
 * the picture sibling of that model.
 */
export function sketchModel(host: SketchHost, events: readonly SessionEvent[], picture: boolean): GenCatalogEntry | undefined {
  const generation = host.generation
  if (generation === undefined || SKETCH_PRESET === undefined) return undefined
  const every = generation.compatible(picture
    ? [{ operation: 'generate', artefact: 'model', inputModalities: ['text', 'image'] }]
    : SKETCH_PRESET.requiredCapabilities)
  const usable = picture ? every : every.filter(entry => (entry.model.requiredInputs ?? []).length === 0)
  const { model: stored } = mediaModelFor(host.settings, events, 'sketch')
  const wanted = stored ?? SKETCH_DEFAULT
  const id = picture ? wanted.model.replace(/text-to-3d$/, 'image-to-3d') : wanted.model
  const unkeyed = new Set(generation.credentials().filter(row => !row.connected).map(row => row.backend))
  return usable.find(entry => entry.backend === wanted.backend && entry.model.id === id)
    ?? usable.find(entry => !unkeyed.has(entry.backend) && entry.model.id.startsWith('tripo3d/'))
    ?? usable.find(entry => !unkeyed.has(entry.backend))
}

/**
 * Ask once before the first call on a paid model in this chat, and wait for
 * the answer. A yes is kept in the chat's log; a no, or a stop, sends nothing.
 * @param session - the chat.
 * @param entry - the model.
 * @param asking - the question as the card shows it.
 * @param prompt - the words of the request, kept with a refusal.
 * @param signal - the tool call's stop.
 */
export async function askFirst(
  session: Session, entry: GenCatalogEntry, asking: Asking, prompt: string, signal: AbortSignal | undefined,
): Promise<void> {
  const chat = String(session.header.id)
  live.set(chat, { asking })
  const yes = await new Promise<boolean>((done) => {
    const finish = (answer: boolean): void => {
      answers.delete(chat)
      signal?.removeEventListener('abort', stop)
      done(answer)
    }
    const stop = (): void => { finish(false) }
    answers.set(chat, finish)
    if (signal?.aborted === true) stop()
    else signal?.addEventListener('abort', stop, { once: true })
  })
  if (!yes) {
    live.set(chat, signal?.aborted === true ? {} : { refused: { prompt } })
    throw Error(`The person did not allow ${entry.model.name}. Nothing was sent or spent. `
      + 'Offer a free model from search_props, or build a simple one in Blender with blender_scene.')
  }
  session.append(ALLOWED_EVENT, { model: entry.model.id }, { ignorable: true })
}

/** Set what is happening in one chat. */
export function setLive(chat: string, next: Live | undefined): void {
  if (next === undefined) live.delete(chat)
  else live.set(chat, next)
}

/** Read a picture in the project as an attachment. */
export async function pictureFrom(project: string, path: string): Promise<GenAttachment> {
  const full = isAbsolute(path) ? resolve(path) : resolve(project, path)
  if (relative(project, full).startsWith('..')) throw Error('The picture must be inside the project.')
  const type = PICTURE_TYPES[extname(full).toLowerCase()]
  if (type === undefined) throw Error('Start from a PNG, JPEG or WebP picture.')
  if ((await stat(full)).size > MAX_PICTURE) throw Error('That picture is over 20 MB.')
  return { mediaType: type, data: (await readFile(full)).toString('base64') }
}

/** The turn a call ran in, read from its own `tool/call` event. */
export function turnOf(session: Session, callId: unknown): number {
  for (let index = session.events.length - 1; index >= 0; index -= 1) {
    const event = session.events[index] as { type: string; data?: { callId?: unknown; turn?: unknown } } | undefined
    const data = event?.data
    if (event?.type !== 'tool/call' || data === undefined) continue
    if (data.callId === callId && typeof data.turn === 'number') return data.turn
  }
  return 0
}

/**
 * Make shapes for one chat: check the caps and the key, ask once per model in
 * the chat, then make every shape at once and save each into the project as
 * it arrives. A failed shape is not tried again.
 * @param host - generation, artefacts, workspaces and the stored choice.
 * @param session - the chat.
 * @param call - the words, how many, and any picture or spot.
 * @param exec - the tool call's id and abort signal.
 * @param exec.callId - the call.
 * @param exec.signal - stops waiting and cancels the shapes still being made.
 * @returns what the chat model reads back.
 */
export async function makeSketches(
  host: SketchHost,
  session: Session,
  call: SketchCall,
  exec: { callId?: unknown; signal?: AbortSignal | undefined },
): Promise<string> {
  const count = call.count ?? 1
  if (!Number.isInteger(count) || count < 1 || count > MAX_SKETCHES) {
    throw Error(`sketch_model makes 1 to ${String(MAX_SKETCHES)} shapes in one call, and this asked for ${String(count)}. `
      + 'Ask for fewer. If the person wants more, tell them why you stopped and let them decide.')
  }
  const prompt = call.prompt.trim()
  if (prompt === '' || prompt.length > 1000) throw Error('Describe the shape in 1 to 1000 characters.')
  const { generation, artefacts, workspaces } = host
  if (generation === undefined || artefacts === undefined || workspaces === undefined) throw Error('Sketches are not available in this app.')
  const project = session.header.cwd
  if (project === undefined || project === '') throw Error('This chat has no project folder to save shapes in.')
  const picture = call.picture === undefined || call.picture === '' ? undefined : await pictureFrom(project, call.picture)
  const entry = sketchModel(host, session.events, picture !== undefined)
  if (entry === undefined) {
    throw Error('No 3D model is available. Sketches run on a fal key: ask the person to add one under Models.')
  }
  if (generation.credentials().some(row => row.backend === entry.backend && !row.connected)) {
    throw Error(`${entry.model.name} runs on the person's fal key, which is not connected. Ask them to add it under Models. Nothing was sent.`)
  }
  const chat = String(session.header.id)
  if (live.get(chat)?.asking !== undefined || live.get(chat)?.making !== undefined) throw Error('Shapes are already being made in this chat. Wait for them.')
  const price = sketchPrice(entry)
  const each = money(price)

  if (!allowedModels(session.events).has(entry.model.id)) {
    const cost = price === undefined
      ? 'Its provider publishes no price, so it may charge your fal account.'
      : count === 1
        ? `It costs about ${each} a shape on your fal account.`
        : `They cost about ${money({ ...price, amount: price.amount * count })} on your fal account, ${each} each.`
    await askFirst(session, entry, {
      question: `${count === 1 ? 'Sketch this' : `Sketch ${String(count)} shapes`} with ${entry.model.name}? ${cost}`,
      model: entry.model.name,
      price: each,
      count,
    }, prompt, exec.signal)
  }

  const workspace = await workspaces.resolveByPath(project) ?? await workspaces.create(project)
  live.set(chat, { making: { prompt, count, done: 0, model: entry.model.name, price: each } })
  const request: GenerationRequest = {
    schemaVersion: GENERATION_SCHEMA_VERSION,
    taskIntent: SKETCH_PRESET?.taskIntent ?? 'generate-model',
    requiredCapabilities: SKETCH_PRESET?.requiredCapabilities ?? [],
    model: { backend: entry.backend, model: entry.model.id },
    prompt,
    settings: plainSettings(entry.model.id),
    ...picture === undefined ? {} : { attachments: [picture] },
    projectPath: workspace.path,
  }
  const sourceTask = { turnSeq: turnOf(session, exec.callId), callId: exec.callId as never, toolName: SKETCH_TOOL }
  const made: { path: string; id: string }[] = []
  const runs = await Promise.allSettled(Array.from({ length: count }, async () => {
    const result = await generation.generate(request, undefined, exec.signal)
    const output = result.outputs[0]
    if (output === undefined) throw Error(`${entry.model.name} sent back no model.`)
    const record = await artefacts.create({
      session,
      mediaType: output.mediaType,
      bytes: Buffer.from(output.data, 'base64'),
      settings: {
        prompt, modelName: entry.model.name, ...plainSettings(entry.model.id),
        ...price === undefined ? {} : { price },
        ...call.spot === undefined ? {} : { spot: call.spot },
        ...call.picture === undefined ? {} : { picture: call.picture },
      },
      sourceTask,
      provenance: { provider: result.backend, model: result.model, workspaceId: workspace.id as never },
    })
    made.push({ path: record.storage.relPath, id: record.id })
    const now = live.get(chat)?.making
    if (now !== undefined) live.set(chat, { making: { ...now, done: now.done + 1 } })
  }))
  const failures = runs.flatMap(run => run.status === 'rejected' ? [run.reason instanceof Error ? run.reason.message : String(run.reason)] : [])
  const shapes = foldSketches(session.events)
  if (made.length === 0) {
    live.set(chat, exec.signal?.aborted === true ? {} : { failed: { reason: failures[0] ?? 'unknown', prompt, model: entry.model.name } })
    throw Error(`${entry.model.name} sent back an error, so there is no new shape. Its reason: ${failures[0] ?? 'unknown'}. `
      + 'It was not tried again. Tell the person, and let them decide whether to try again.')
  }
  live.delete(chat)
  const numbered = shapes.filter(shape => made.some(one => one.id === shape.id))
  return JSON.stringify({
    shapes: numbered.map(shape => ({ shape: shape.shape, file: shape.path })),
    model: entry.model.name,
    ...price === undefined ? {} : { each },
    spent: spentLine(shapes),
    ...failures.length === 0 ? {} : { failed: failures.length, reason: failures[0] },
    next: 'The 3D view shows each shape. Ask which one to keep; place_sketch puts one in the room.',
  })
}

/**
 * Read a saved shape from the project.
 * @param session - the chat.
 * @param shape - the shape's number in this chat.
 * @returns its file and record.
 */
export async function sketchFile(session: Session, shape: number): Promise<{ sketch: Sketch; bytes: Buffer }> {
  const sketch = foldSketches(session.events).find(one => one.shape === shape)
  const project = session.header.cwd
  if (sketch === undefined || project === undefined) throw Error(`There is no shape ${String(shape)} in this chat.`)
  const full = resolve(join(project, sketch.path))
  if (relative(project, full).startsWith('..')) throw Error('That shape is outside the project.')
  return { sketch, bytes: await readFile(full) }
}
