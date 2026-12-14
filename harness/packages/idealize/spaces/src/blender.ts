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
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { foldSpace } from './projection.ts'

const run = promisify(execFile)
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
  })
  .strict()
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
interface Reply { error?: string; version?: string; fps?: number; start?: number }
/** The files the bridge keeps about a chat's scene: its newest version, and the last render. */
interface Saved { version?: string; file?: string }
const active = new Set<string>()
const environment = { HOME: process.env.HOME, PATH: '/usr/bin:/bin', TMPDIR: process.env.TMPDIR, LANG: 'en_GB.UTF-8' }
function folder(id: string) {
  return dshHomePath('blender', createHash('sha256').update(id).digest('hex'))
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

const actions = z.enum(['inspect', 'edit', 'sync', 'still', 'movie', 'import'])
/** Execute an authenticated chat action. Blender only receives validated scene data. */
export async function blender(id: string, command: string, input?: string, signal?: AbortSignal, upload?: Buffer) {
  const action = actions.parse(command)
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
  const scene = action === 'edit' ? sceneSchema.parse(JSON.parse(input ?? '{}')) : undefined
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
    await writeFile(base + '.tmp', JSON.stringify({ action, scene, expires: expires / 1000 }), {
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
      return { file }
    }
    return reply
  } finally {
    if (upload) await rm(join(dir, 'import.glb'), { force: true })
    active.delete(dir)
    await Promise.all(['.request', '.reply', '.tmp'].map(ext => rm(base + ext, { force: true })))
  }
}

/** Read the current immutable preview, or reveal a saved output in Finder. */
export async function review(id: string, action: string, version: string) {
  const dir = folder(id)
  const read = async (name: string): Promise<Saved> =>
    existsSync(join(dir, name)) ? JSON.parse(await readFile(join(dir, name), 'utf8')) as Saved : {}
  if (action === 'import') throw Error('Select a GLB file first.')
  if (action === 'status')
    return { ...(await read('latest.json')), ...(await read('output.json')), busy: active.has(dir), installed: findBlender() !== undefined }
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
  return blender(id, action)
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
                'inspect opens Blender and lists parts. edit applies scene JSON. sync publishes manual edits. still renders a PNG. movie renders MP4. Only render on request.',
            },
            scene: {
              type: 'string',
              description:
                'For edit, a JSON string {"parts":[{"name":"Seat","shape":"box","at":[0,0,1],"size":[2,1,0.2],"bevel":0.05,"colour":"#996633"}]}. New shapes: box, sphere, torus, cylinder, cone (top diameter ratio), tube (points XYZ and radius), mesh (points XYZ and faces of zero-based indices), group (empty parent). Z up, metres. Update by name, omit shape. Optional parent name, rotate XYZ degrees, scale XYZ, metal and rough 0..1 with colour, delete:true, keys:[{frame:1,at:[0,0,1],rotate:[0,0,0]},{frame:49,rotate:[0,0,360]}] replaces animation on this part. Include intermediate rotations for spins. Top-level end (1..3600), fps and camera:{at:[4,-6,3],target:[0,0,1],lens:45} are optional.',
            },
          },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          presentCall: args => ({ card: 'generic', title: 'Blender · ' + args.action }),
          async execute(args, exec) {
            if (exec.agent !== agent || foldSpace(agent.session.events) !== '3d' || args.action === 'import')
              throw Error('Open a 3D chat first.')
            return JSON.stringify(await blender(agent.session.header.id, args.action, args.scene, exec.signal))
          },
        }),
      )
      mounted.set(agent, dispose)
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
