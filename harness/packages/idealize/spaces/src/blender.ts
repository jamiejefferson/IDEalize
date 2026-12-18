/** A private request queue connects one 3D session to one editable Blender document. */
import { spawn, execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { Session } from '@deepseek-ai/dsh-session'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { detailId, fetchLight, fetchSurface, LIGHTS, searchLights, searchSurfaces } from './detail.ts'
import { finishFile, finishModel, makeFinish } from './finish.ts'
import { recordSeen, weigh, type Compared } from './measure.ts'
import { foldSpace } from './projection.ts'
import { fetchProp, propThumb, receiptSchema, searchProps, sketchReceiptSchema, type SketchReceipt } from './props.ts'
import {
  answerSketch, clearSketch, foldSketches, liveSketch, makeSketches, MAX_SKETCHES, money, sketchFile, sketchModel, sketchPrice,
  spentLine, type SketchHost,
} from './sketch.ts'

const run = promisify(execFile)
const ACTIVITY_NS = settingsNamespace('idealize-activity-pills')
const vector = z.tuple([z.number(), z.number(), z.number()])
const transform = z.object({ at: vector.optional(), rotate: vector.optional(), scale: vector.optional() })
const frame = z.int().min(1).max(3600)
const part = transform
  .extend({
    name: z.string().min(1).max(60),
    shape: z.enum(['group', 'sphere', 'box', 'cylinder', 'cone', 'torus', 'mesh', 'tube']).optional(),
    size: vector.optional(),
    parent: z.string().optional(),
    delete: z.boolean().optional(),
    spot: z.boolean().optional(),
    colour: z
      .string()
      .regex(/^#?[a-fA-F0-9]{6}$/)
      .optional(),
    metal: z.number().min(0).max(1).optional(),
    rough: z.number().min(0).max(1).optional(),
    bevel: z.number().nonnegative().optional(),
    top: z.number().nonnegative().optional(),
    radius: z.number().positive().optional(),
    points: z.array(vector).min(2).max(10000).optional(),
    faces: z.array(z.array(z.int().nonnegative()).min(3)).optional(),
    keys: z.array(transform.extend({ frame }).strict()).max(1000).optional(),
    /** A surface from search_surfaces, or '' to take it off. */
    surface: z.union([detailId, z.literal('')]).optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (
      ((p.shape === 'tube' || p.shape === 'mesh') && !p.points) ||
      (p.shape === 'mesh' && !p.faces) ||
      p.faces?.some(face => face.some(i => i >= (p.points?.length ?? 0)))
    )
      ctx.addIssue({ code: 'custom', message: 'Provide points and valid zero-based face indices.' })
  })
const sceneSchema = z
  .object({
    parts: z.array(part).max(500).optional(),
    end: frame.optional(),
    fps: z.int().min(1).max(120).optional(),
    camera: z.object({ at: vector, target: vector, lens: z.number().positive().optional() }).strict().optional(),
    /** A light setting from search_light, or '' for the plain studio light. */
    light: z.union([detailId, z.literal('')]).optional(),
  })
  .strict()
type SceneSpec = z.infer<typeof sceneSchema>
/** The stages a version is kept at, simplest first (board 03). */
const stageName = z.enum(['simple', 'furnished', 'detailed'])

/**
 * The scene with each surface and light it names fetched from the library, as files Blender can open.
 * @param scene - the checked scene.
 * @param signal - stops the downloads.
 * @returns what the script inside Blender receives.
 */
async function withDetail(scene: SceneSpec, signal?: AbortSignal): Promise<unknown> {
  const options = signal === undefined ? {} : { signal }
  const parts = await Promise.all((scene.parts ?? []).map(async one =>
    one.surface === undefined || one.surface === '' ? one : { ...one, surface: await fetchSurface(one.surface, options) }))
  const light = scene.light === undefined || scene.light === '' ? scene.light : await fetchLight(scene.light, options)
  return { ...scene, ...scene.parts === undefined ? {} : { parts }, ...light === undefined ? {} : { light } }
}
/** Where the 3D view stands, in Blender's axes (Z up, metres), and its vertical angle in degrees. */
const viewSchema = z.object({ at: vector, target: vector, fov: z.number().gt(1).lt(170) }).strict()
/** A version's name, such as "A-frame". Each version is a scene in the chat's one Blender file. */
const versionName = z.string().trim().min(1).max(40).regex(/^[^~]+$/, 'Leave ~ out of version names.')
/**
 * Where an imported model goes: its part name, the point on the floor under its middle (Blender's axes,
 * metres), its turn about the vertical in degrees, or a spot to fill in place of both.
 */
const placeSchema = z.object({
  name: z.string().trim().min(1).max(60).regex(/^[^~]+$/).optional(),
  at: vector.optional(),
  turn: z.number().min(-3600).max(3600).optional(),
  fit: z.string().min(1).max(60).optional(),
  /** The size the library lists, in metres; a model far from it is scaled to match. */
  expect: z.tuple([z.number().positive(), z.number().positive(), z.number().positive()]).optional(),
  /** A size the person asked for, in metres along the longest side, kept exactly. */
  longest: z.number().positive().max(100).optional(),
  receipt: z.union([receiptSchema, sketchReceiptSchema]).optional(),
}).strict()

const MISSING = 'Blender is not installed. Download it free from blender.org, drag it to Applications, then try again.'
/**
 * Blender in either of the Mac's Applications folders.
 * @param exists - whether a path is there.
 * @returns the program's path, or undefined when Blender is not installed.
 */
export function findBlender(exists: (path: string) => boolean = existsSync): string | undefined {
  return ['', process.env.HOME ?? '']
    .map(root => root + '/Applications/Blender.app/Contents/MacOS/Blender')
    .find(path => exists(path))
}
const script = fileURLToPath(new URL('../assets/blender.py', import.meta.url)).replace(
  '/app.asar/',
  '/app.asar.unpacked/',
)
/** A GLB's image or buffer; `uri` points outside the file. */
interface Linked { uri?: unknown }
/** What the script inside Blender answers. */
interface Reply { error?: string; version?: string; fps?: number; start?: number; camera?: unknown }
/** The files the bridge keeps about a chat's scene: its newest version, and the last render. */
interface Saved { version?: string; file?: string }
const active = new Set<string>()
const environment = { HOME: process.env.HOME, PATH: '/usr/bin:/bin', TMPDIR: process.env.TMPDIR, LANG: 'en_GB.UTF-8' }
function folder(id: string) {
  return dshHomePath('blender', createHash('sha256').update(id).digest('hex'))
}
/** Every chat's version records, so a new place can be compared with all the earlier ones. */
const measures = (): string => dshHomePath('blender', 'measures.jsonl')
/** Versions already in the records, so the status poll reads the log once per version. */
const weighed = new Set<string>()
/** A version's weight beside earlier ones; a version that cannot be measured still saves. */
async function weighVersion(dir: string, version: string): Promise<Compared | undefined> {
  try {
    const compared = await weigh(measures(), dir, version)
    weighed.add(version)
    return compared
  } catch {
    return undefined
  }
}
async function live(dir: string) {
  if (!existsSync(join(dir, 'pid.json'))) return false
  const pid = Number(await readFile(join(dir, 'pid.json'), 'utf8'))
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function openWindow(dir: string) {
  if (await live(dir)) return
  const binary = findBlender()
  if (binary === undefined) throw Error(MISSING)
  const working = join(dir, 'Scene.blend')
  const child = spawn(
    binary,
    [
      '--factory-startup',
      '--disable-autoexec',
      ...(existsSync(working) ? [working] : []),
      '--python',
      script,
      '--',
      dir,
    ],
    { detached: true, stdio: 'ignore', env: environment },
  )
  child.unref()
  let failure: Error | undefined
  child.on('error', (e) => {
    failure = e
  })
  for (let n = 0; n < 300; n++) {
    if (failure || child.exitCode !== null || child.signalCode) throw failure ?? Error('Blender closed during launch.')
    if (await live(dir)) return
    await delay(150)
  }
  throw Error('Blender did not connect. Check its window and try again.')
}

const actions = z.enum(['inspect', 'edit', 'sync', 'still', 'movie', 'import', 'choose', 'stage'])
/** What one Blender call carries besides its action. */
export interface BlenderCall {
  /** For edit, the scene JSON. */
  scene?: string | undefined
  signal?: AbortSignal | undefined
  /** For import, the GLB's bytes. */
  upload?: Buffer | undefined
  /** For still, where the 3D view stands, so the still shows what is on screen. */
  view?: unknown
  /** For edit, the version to change or start; for choose, the version to build on. */
  version?: unknown
  /** For import, where the model goes and where it came from. */
  place?: unknown
  /** For stage, the stage of the version to show: simple, furnished or detailed. */
  stage?: unknown
}
/** Execute an authenticated chat action. Blender only receives validated scene data. */
export async function blender(id: string, command: string, call: BlenderCall = {}) {
  const { scene: input, signal, upload } = call
  const action = actions.parse(command)
  const view = action === 'still' && call.view !== undefined ? viewSchema.parse(call.view) : undefined
  if (action === 'choose' && call.version === undefined) throw Error('Name the version to build on.')
  const version = (action === 'edit' || action === 'choose') && call.version !== undefined && call.version !== ''
    ? versionName.parse(call.version)
    : undefined
  const place = action === 'import' && call.place !== undefined ? placeSchema.parse(call.place) : undefined
  if (action === 'import') {
    if (
      !upload ||
      upload.length > 64 * 1024 * 1024 ||
      upload.toString('ascii', 0, 4) !== 'glTF' ||
      upload.readUInt32LE(4) !== 2 ||
      upload.readUInt32LE(8) !== upload.length ||
      upload.toString('ascii', 16, 20) !== 'JSON'
    )
      throw Error('Select a GLB file up to 64 MB.')
    const data = JSON.parse(upload.toString('utf8', 20, 20 + upload.readUInt32LE(12))) as { images?: Linked[]; buffers?: Linked[] }
    if ([...(data.images ?? []), ...(data.buffers ?? [])].some(item => item.uri !== undefined))
      throw Error('Use a self-contained GLB file.')
  }
  if (action === 'edit' && !input) throw Error('Pass a scene JSON string to edit.')
  if (action === 'stage' && call.stage === undefined) throw Error('Name the stage: simple, furnished or detailed.')
  const stage = action === 'stage' ? stageName.parse(call.stage) : undefined
  const checked = action === 'edit' ? sceneSchema.parse(JSON.parse(input ?? '{}')) : undefined
  // Surfaces and light are fetched before Blender is asked, so a slow download never holds it.
  const scene = checked === undefined ? undefined : await withDetail(checked, signal)
  const dir = folder(id)
  if (active.has(dir)) throw Error('Blender is busy. Wait for the current operation to finish.')
  active.add(dir)
  const base = join(dir, randomUUID())
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await openWindow(dir)
    if (upload) await writeFile(join(dir, 'import.glb'), upload, { mode: 0o600 })
    const expires = Date.now() + 30000
    signal?.throwIfAborted()
    await writeFile(base + '.tmp', JSON.stringify({ action, scene, view, version, place, stage, expires: expires / 1000 }), {
      flag: 'wx',
      mode: 0o600,
    })
    await rename(base + '.tmp', base + '.request')
    while (!existsSync(base + '.reply')) {
      if (!(await live(dir))) throw Error('Blender closed. Retry to reopen the saved scene.')
      if (existsSync(base + '.request')) {
        signal?.throwIfAborted()
        if (Date.now() > expires) throw Error('Blender did not respond. Check the linked window.')
      }
      await delay(250)
    }
    const reply = JSON.parse(await readFile(base + '.reply', 'utf8')) as Reply
    if (reply.error !== undefined) throw Error(reply.error)
    if (action === 'movie' || action === 'still') {
      const out = join(
        dir,
        z
          .string()
          .regex(/^[a-f0-9]{32}$/)
          .parse(reply.version),
      )
      const file = join(out, action === 'movie' ? 'Animation.mp4' : 'Still.png')
      if (action === 'movie') {
        const resources =
          (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ??
          '/Applications/IDEalize V1.app/Contents/Resources'
        await run(
          join(resources, 'ffmpeg/ffmpeg'),
          [
            '-v',
            'error',
            '-framerate',
            String(reply.fps),
            '-start_number',
            String(reply.start),
            '-i',
            join(out, 'frame%04d.png'),
            '-c:v',
            'h264_videotoolbox',
            '-pix_fmt',
            'yuv420p',
            '-b:v',
            '5000k',
            file,
          ],
          { env: environment, signal },
        )
        const { readdir } = await import('node:fs/promises')
        for (const name of await readdir(out)) if (/^frame\d+\.png$/.test(name)) await rm(join(out, name))
      }
      await writeFile(base + '.tmp', JSON.stringify({ file }))
      await rename(base + '.tmp', join(dir, 'output.json'))
      return { file, camera: reply.camera }
    }
    // inspect names no version, so it weighs the one on show.
    const latest = join(dir, 'latest.json')
    const shown = reply.version
      ?? (action === 'inspect' && existsSync(latest) ? (JSON.parse(await readFile(latest, 'utf8')) as Saved).version : undefined)
    if (shown === undefined) return reply
    return { ...reply, weight: await weighVersion(dir, shown) }
  } finally {
    if (upload) await rm(join(dir, 'import.glb'), { force: true })
    active.delete(dir)
    await Promise.all(['.request', '.reply', '.tmp'].map(ext => rm(base + ext, { force: true })))
  }
}

/**
 * Fetch a free model and put it in the scene.
 * @param id - the chat.
 * @param model - the model's id from a search.
 * @param place - where it goes.
 * @param signal - stops the work.
 * @returns Blender's answer, with the receipt.
 */
export async function keepProp(id: string, model: string, place: unknown = {}, signal?: AbortSignal) {
  const placed = placeSchema.parse(place)
  const prop = await fetchProp(model, signal === undefined ? {} : { signal })
  const upload = await readFile(prop.file)
  const reply = await blender(id, 'import', { upload, signal, place: { ...placed, expect: prop.size, receipt: prop.receipt } })
  return { ...reply, receipt: prop.receipt }
}

/**
 * Put a saved shape into the scene, like a free model: it stands on the floor,
 * or fills a spot. A size, in metres along its longest side, corrects a shape
 * made at the wrong scale. A finished shape goes in with its newest finish,
 * unless `plain` asks for the grey sketch.
 */
export async function placeSketch(id: string, session: Session, shape: number, place: unknown = {}, signal?: AbortSignal) {
  const { size, plain, ...rest } = z.object({
    size: z.number().positive().max(100).optional(), plain: z.boolean().optional(),
  }).loose().parse(place)
  const placed = placeSchema.parse(rest)
  const { sketch, bytes: sketchBytes } = await sketchFile(session, shape)
  const finish = plain === true ? undefined : sketch.finishes.at(-1)
  const bytes = finish === undefined ? sketchBytes : (await finishFile(session, shape)).bytes
  // What the shape cost, sketch and finish together, when both prices were per run.
  const paid = [sketch.price, finish?.price].filter(price => price !== undefined)
  const [first] = paid
  const total = first !== undefined && paid.every(price => price.unit === undefined && price.currency === first.currency)
    ? money({ ...first, amount: paid.reduce((sum, price) => sum + price.amount, 0) })
    : null
  const receipt: SketchReceipt = {
    library: 'sketch', id: finish?.id ?? sketch.id, name: `Shape ${String(sketch.shape)}`,
    source: finish === undefined ? `${sketch.modelName} sketch` : `${finish.modelName} finish on a ${sketch.modelName} sketch`,
    file: finish?.path ?? sketch.path, price: total,
  }
  const reply = await blender(id, 'import', { upload: bytes, signal, place: {
    // A shape that fills a spot takes the spot's name, as a free model does.
    ...placed.fit === undefined ? { name: receipt.name } : {}, ...placed, ...size === undefined ? {} : { longest: size }, receipt,
  } })
  return { ...reply, receipt }
}

/**
 * The sketch services as this context composes them, read when used: the
 * generation seam, the artefact store, the workspace registry and the stored
 * model choice.
 */
export function sketchHost(ctx: Context): SketchHost {
  const get = (name: string): unknown => (ctx as unknown as { get(name: string): unknown }).get(name)
  const settings = get('settings') as { get(ns: unknown): unknown } | undefined
  return {
    generation: get('generation') as SketchHost['generation'],
    artefacts: get('artefacts') as SketchHost['artefacts'],
    workspaces: get('workspaceRegistry') as SketchHost['workspaces'],
    settings: settings?.get(ACTIVITY_NS) as SketchHost['settings'],
  }
}

/**
 * The 3D view's sketch requests: the chat's shapes and what is happening now,
 * one shape's file, the answer to the question on screen, and placing a shape.
 * @returns undefined for an action that is not about sketches.
 */
export async function reviewSketch(ctx: Context, session: Session, action: string, asked: Asked): Promise<unknown> {
  const id = String(session.header.id)
  if (action === 'sketches') {
    const shapes = foldSketches(session.events)
    const next = sketchModel(sketchHost(ctx), session.events, false)
    const price = next === undefined ? undefined : sketchPrice(next)
    const finisher = finishModel(sketchHost(ctx), session.events)
    const finishPrice = finisher === undefined ? undefined : sketchPrice(finisher)
    return {
      shapes, live: liveSketch(id), spent: spentLine(shapes) ?? null,
      next: next === undefined ? null : { model: next.model.name, price: price === undefined ? null : money(price) },
      finish: finisher === undefined ? null : { model: finisher.model.name, price: finishPrice === undefined ? null : money(finishPrice) },
    }
  }
  if (action === 'sketch') return (await sketchFile(session, z.int().min(1).parse(Number(asked.name)))).bytes
  if (action === 'finished') return (await finishFile(session, z.int().min(1).parse(Number(asked.name)))).bytes
  if (action === 'answer') return { waiting: answerSketch(id, asked.name === 'allow') }
  if (action === 'clearSketch') {
    clearSketch(id)
    return {}
  }
  if (action === 'placeSketch') return placeSketch(id, session, z.int().min(1).parse(Number(asked.name)), asked.place)
  return undefined
}

/** What the view asks for besides its action. */
export interface Asked {
  version?: unknown
  view?: unknown
  name?: unknown
  place?: unknown
  at?: unknown
  /** For surface, the surface's id from the library. */
  detail?: unknown
  /** For surface, every part that takes it, when there is more than one. */
  parts?: unknown
  /** For measured, what the view measured drawing the version. */
  seen?: unknown
}

/**
 * The edit that puts one library surface on some parts: the named part, or every part listed, in one
 * Blender edit and so one new version. An empty surface takes the surfaces off.
 */
export function surfaceEdit(asked: Asked): string {
  const parts = asked.parts === undefined
    ? [z.string().min(1).max(60).parse(asked.name)]
    : z.array(z.string().min(1).max(60)).min(1).max(40).parse(asked.parts)
  const surface = z.string().parse(asked.detail)
  return JSON.stringify({ parts: parts.map(name => ({ name, surface })) })
}
/** Read the current immutable preview, or reveal a saved output in Finder. */
export async function review(id: string, action: string, asked: Asked = {}) {
  const { view, name } = asked
  const version = typeof asked.version === 'string' ? asked.version : ''
  const dir = folder(id)
  const read = async (name: string): Promise<Saved> =>
    existsSync(join(dir, name)) ? JSON.parse(await readFile(join(dir, name), 'utf8')) as Saved : {}
  if (action === 'import') throw Error('Select a GLB file first.')
  if (action === 'status') {
    const latest = await read('latest.json')
    // A version saved by hand in Blender is measured the first time the view hears of it.
    if (latest.version !== undefined && !weighed.has(latest.version)) void weighVersion(dir, latest.version)
    return { ...latest, ...(await read('output.json')), busy: active.has(dir), installed: findBlender() !== undefined }
  }
  if (action === 'measured') {
    await recordSeen(measures(), version, asked.seen)
    return { ok: true }
  }
  if (action === 'preview')
    return readFile(
      join(
        dir,
        z
          .string()
          .regex(/^[a-f0-9]{32}$/)
          .parse(version),
        'Scene.glb',
      ),
    )
  if (action === 'thumb')
    return readFile(
      join(
        dir,
        z
          .string()
          .regex(/^[a-f0-9]{32}$/)
          .parse(version),
        'Thumb.png',
      ),
    )
  if (action === 'choose') return blender(id, 'choose', { version: name })
  // Free models: find, look at and try in the view, then keep in Blender.
  if (action === 'props') return { results: await searchProps(z.string().max(200).parse(name)) }
  if (action === 'propThumb') return Buffer.from(await propThumb(z.string().parse(name)))
  if (action === 'prop') return readFile((await fetchProp(z.string().parse(name))).file)
  if (action === 'keep') return keepProp(id, z.string().parse(name), asked.place)
  // Surfaces and light (board 03): find them, try the light's picture in the view, and put them on in Blender.
  if (action === 'surfaces') return { results: await searchSurfaces(z.string().max(200).parse(name)) }
  if (action === 'lights') {
    const words = z.string().max(200).parse(name ?? '')
    return { results: words.trim() === '' ? LIGHTS : await searchLights(words) }
  }
  if (action === 'lightFile') return readFile((await fetchLight(z.string().parse(name))).file)
  if (action === 'surface') return blender(id, 'edit', { scene: surfaceEdit(asked) })
  if (action === 'light') return blender(id, 'edit', { scene: JSON.stringify({ light: z.string().parse(name) }) })
  if (action === 'stage') return blender(id, 'stage', { stage: name })
  // A spot dragged in the view: its new place in Blender's axes.
  if (action === 'move') {
    const part = z.string().min(1).max(60).parse(name)
    return blender(id, 'edit', { scene: JSON.stringify({ parts: [{ name: part, at: vector.parse(asked.at) }] }) })
  }
  if (action === 'reveal' || action === 'source') {
    const path = action === 'source' ? join(dir, 'Scene.blend') : (await read('output.json')).file
    if (!path || !path.startsWith(dir + '/')) throw Error('No saved file yet.')
    await run('/usr/bin/open', ['-R', path], { env: environment })
    return {}
  }
  if (action === 'open') {
    await blender(id, 'inspect')
    await run('/usr/bin/open', ['-a', 'Blender'], { env: environment })
    return {}
  }
  if (!['sync', 'still', 'movie'].includes(action)) throw Error('Unknown review action.')
  return blender(id, action, { view })
}

/** Register only in the active 3D agent scope, including after a resumed chat. */
export function installBlender(ctx: Context) {
  const mounted = new WeakMap<object, () => void>()
  function attach(agent: import('@deepseek-ai/dsh-agent').Agent) {
    const current = mounted.get(agent)
    if (foldSpace(agent.session.events) !== '3d') {
      current?.()
      mounted.delete(agent)
    } else if (!current) {
      const dispose = agent.ctx.tools.register(
        defineTool({
          name: 'blender_scene',
          description:
            'Operate the live Blender window for this chat. Inspect before changes. An edit saves the scene and returns an interactive preview automatically. Preserve unrelated parts. Use exact object names from inspect or review notes.',
          parameters: {
            action: {
              type: 'string',
              required: true,
              description:
                'inspect opens Blender and lists parts, the version being worked on, every version, its light and its stages. edit applies scene JSON. choose makes the named version the one being worked on and leaves the others as they are. stage shows one stage of the version (simple, furnished or detailed); edits then change that stage alone. sync publishes manual edits. still renders a PNG and movie renders MP4, each from the scene camera; the reply states the camera position (at), target and lens. Only render on request. inspect and every saved change reply with weight: the triangles, draw calls and picture memory (MB) of the version on show, its frame time once the view has drawn it, and the most any earlier version reached. Nothing is capped; tell the person when they ask how heavy the place is or when it passes every earlier version.',
            },
            scene: {
              type: 'string',
              description:
                'For edit, a JSON string {"parts":[{"name":"Seat","shape":"box","at":[0,0,1],"size":[2,1,0.2],"bevel":0.05,"colour":"#996633"}]}. New shapes: box, sphere, torus, cylinder, cone (top diameter ratio), tube (points XYZ and radius), mesh (points XYZ and faces of zero-based indices), group (empty parent). Z up, metres. Update by name, omit shape. Optional parent name, rotate XYZ degrees, scale XYZ, metal and rough 0..1 with colour, delete:true, spot:true marks a plain block holding the place of an item still to come (it turns light blue unless given a colour; spot:false makes it an ordinary part), keys:[{frame:1,at:[0,0,1],rotate:[0,0,0]},{frame:49,rotate:[0,0,360]}] replaces animation on this part. Include intermediate rotations for spins. surface:"<id from search_surfaces>" lays a free surface on a solid part at its real size, and surface:"" gives back its colour. Top-level end (1..3600), fps, camera:{at:[4,-6,3],target:[0,0,1],lens:45} (only when the person asks for a particular view; a new place is always framed for you, so leave it out when building one) and light:"<id from search_light>" (or "" for plain studio light) are optional. The first surface or light keeps the place as it was as a stage the person can step back to.',
            },
            version: {
              type: 'string',
              description:
                'For edit, the version to change; a new name starts an empty version beside the others, such as "A-frame". Leave it out to change the version being worked on. For choose, the version to build on.',
            },
            stage: { type: 'string', description: 'For stage: simple, furnished or detailed.' },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          presentCall: args => ({ card: 'generic', title: 'Blender · ' + args.action }),
          async execute(args, exec) {
            if (exec.agent !== agent || foldSpace(agent.session.events) !== '3d' || args.action === 'import')
              throw Error('Open a 3D chat first.')
            const call = { scene: args.scene, signal: exec.signal, version: args.version, stage: args.stage }
            return JSON.stringify(await blender(agent.session.header.id, args.action, call))
          },
        }),
      )
      const inThisChat = (exec: { readonly agent?: unknown }): void => {
        if (exec.agent !== agent || foldSpace(agent.session.events) !== '3d') throw Error('Open a 3D chat first.')
      }
      const search = agent.ctx.tools.register(
        defineTool({
          name: 'search_props',
          description:
            'Find free 3D models (furniture, plants, objects) in the Poly Haven library. No account, no cost, and no credit needed. Each result gives an id, name, size in metres (width, depth, height) and licence.',
          parameters: {
            query: { type: 'string', required: true, description: 'Words for the item, such as "coffee table" or "armchair".' },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          presentCall: args => ({ card: 'generic', title: 'Free models · ' + args.query }),
          async execute(args, exec) {
            inThisChat(exec)
            return JSON.stringify(await searchProps(args.query, { signal: exec.signal }))
          },
        }),
      )
      const surfaces = agent.ctx.tools.register(
        defineTool({
          name: 'search_surfaces',
          description:
            'Find free surfaces (wood, plaster, stone, tiles, fabric, grass) in the Poly Haven library. No cost and no credit needed. '
            + 'Each result gives an id, name and the metres one picture covers. Put one on a part with blender_scene edit and surface:"<id>".',
          parameters: {
            query: { type: 'string', required: true, description: 'Words for the surface, such as "old wooden floor" or "white plaster".' },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          presentCall: args => ({ card: 'generic', title: 'Surfaces · ' + args.query }),
          async execute(args, exec) {
            inThisChat(exec)
            return JSON.stringify(await searchSurfaces(args.query, { signal: exec.signal }))
          },
        }),
      )
      const lights = agent.ctx.tools.register(
        defineTool({
          name: 'search_light',
          description:
            'Find free light settings for the whole place (a time of day and sky) in the Poly Haven library. No cost and no credit needed. '
            + `Four to start from: ${LIGHTS.map(one => `${one.name} (${one.id})`).join(', ')}. `
            + 'Put one on with blender_scene edit and light:"<id>".',
          parameters: {
            query: { type: 'string', required: true, description: 'Words for the light, such as "sunrise", "overcast" or "night".' },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          presentCall: args => ({ card: 'generic', title: 'Light · ' + args.query }),
          async execute(args, exec) {
            inThisChat(exec)
            return JSON.stringify(await searchLights(args.query, { signal: exec.signal }))
          },
        }),
      )
      const keep = agent.ctx.tools.register(
        defineTool({
          name: 'import_prop',
          description:
            'Put a free model from search_props into the scene. It stands on the floor at its listed size; a file far from that size is corrected and the reply says so. Fill a spot with place {"fit":"Reading chair"}: the model takes the spot\'s position, direction, size and name, and the blue block goes. Or give place {"name":"Coffee table","at":[0,1,0],"turn":90}: at is the floor point under its middle, turn is degrees about the vertical. The reply carries its receipt: source, makers, licence and any credit line.',
          parameters: {
            id: { type: 'string', required: true, description: 'The model id from search_props.' },
            place: { type: 'string', description: 'A JSON string with fit, or name, at and turn.' },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          presentCall: args => ({ card: 'generic', title: 'Free models · import ' + args.id }),
          async execute(args, exec) {
            inThisChat(exec)
            const place = args.place === undefined || args.place === '' ? {} : JSON.parse(args.place) as unknown
            return JSON.stringify(await keepProp(agent.session.header.id, args.id, place, exec.signal))
          },
        }),
      )
      const sketch = agent.ctx.tools.register(
        defineTool({
          name: 'sketch_model',
          description:
            'Make a plain grey 3D shape from words, or from a picture in the project, with a paid model on the person\'s fal account. '
            + 'Use it when no free model from search_props fits. The person chooses a shape before paying for a surface, so offer a few. '
            + 'The first sketch on a model in this chat asks the person and names the price; if they say no, nothing is sent. '
            + 'Each shape is saved into the project. The reply numbers the shapes and says what this chat has spent; say both.',
          parameters: {
            prompt: { type: 'string', required: true, description: 'The object alone, its shape and proportions: "a low rounded lounge chair on a short swivel base". No room, no colours.' },
            count: { type: 'integer', description: `How many shapes to make at once, 1 to ${String(MAX_SKETCHES)}. Default 1.` },
            picture: { type: 'string', description: 'A picture in the project to start from, as a path. A shape from a picture costs more.' },
            spot: { type: 'string', description: 'The spot the shape is for, by its exact name.' },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          presentCall: args => ({ card: 'generic', title: 'Sketch · ' + (args.prompt.length > 60 ? `${args.prompt.slice(0, 57)}...` : args.prompt) }),
          async execute(args, exec) {
            inThisChat(exec)
            return makeSketches(sketchHost(ctx), agent.session, args, exec)
          },
        }),
      )
      const placeShape = agent.ctx.tools.register(
        defineTool({
          name: 'place_sketch',
          description:
            'Put a shape from sketch_model into the scene by its number. It stands on the floor; place {"fit":"Reading chair"} fills that spot and takes its place, direction and size. '
            + 'Or give place {"name":"Lounge chair","at":[0,1,0],"turn":90,"size":0.9}: at is the floor point under its middle, turn is degrees about the vertical, size is its longest side in metres. '
            + 'A finished shape goes in with its newest finish; add "plain":true for the grey sketch.',
          parameters: {
            shape: { type: 'integer', required: true, description: 'The shape number from sketch_model.' },
            place: { type: 'string', description: 'A JSON string with fit, or name, at, turn and size.' },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          presentCall: args => ({ card: 'generic', title: 'Sketch · place shape ' + String(args.shape) }),
          async execute(args, exec) {
            inThisChat(exec)
            const place = args.place === undefined || args.place === '' ? {} : JSON.parse(args.place) as unknown
            return JSON.stringify(await placeSketch(agent.session.header.id, agent.session, args.shape, place, exec.signal))
          },
        }),
      )
      const finishShape = agent.ctx.tools.register(
        defineTool({
          name: 'finish_model',
          description:
            'Paint a shape from sketch_model with materials, keeping its shape, with a paid model on the person\'s fal account. '
            + 'Use it once the person has chosen a shape and said what it should be made of. '
            + 'The first finish on a model in this chat asks the person and names the price; if they say no, nothing is sent. '
            + 'The finish is saved beside the grey sketch, which is kept. Say what it cost.',
          parameters: {
            shape: { type: 'integer', required: true, description: 'The shape number from sketch_model.' },
            style: { type: 'string', description: 'The materials in words, up to 800 characters: "seat in brown leather, shell in walnut". Needed unless a picture is given.' },
            picture: { type: 'string', description: 'A picture in the project to paint in the style of, as a path.' },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          presentCall: args => ({ card: 'generic', title: 'Finish · shape ' + String(args.shape) }),
          async execute(args, exec) {
            inThisChat(exec)
            return makeFinish(sketchHost(ctx), agent.session, args, exec)
          },
        }),
      )
      mounted.set(agent, () => {
        dispose()
        search()
        surfaces()
        lights()
        keep()
        sketch()
        placeShape()
        finishShape()
      })
    }
  }
  ctx.on('agent/created', ({ agent }) => { attach(agent) })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'idealize/space') return
    const agent = ctx.agents.get(session.header.id)
    if (agent) attach(agent)
  })
  for (const agent of ctx.agents.roots()) attach(agent)
}
