/**
 * Proof run (not a vitest spec): boot the REAL Gallery composition — storage,
 * sessions, workspaces, the webserver, `@idealize/artefacts`, the generation
 * seam with `@idealize/gen-fixture`, and `@idealize/gen-tools`' three tools —
 * run the REAL `generate_image` tool through the REAL tool registry, then
 * render the shipped view against the session logs those runs left, headlessly
 * at 1280x840 in both themes.
 *
 * Five sessions in one project, one per proof:
 *   populated  four finished generations
 *   generating the same four plus one still in flight
 *   error      the same four plus one the provider refused
 *   empty      a chat that has generated nothing
 *   media      one image, one video and one sound in the SAME chat, rendered
 *              through both ring entries: Images must show only its image and
 *              Video only its video, which is what makes the two entries one
 *              row source filtered by kind rather than two lists
 *
 * Every artefact is committed by the real tool through `ctx.artefacts`, and
 * every row the page renders is folded from the real session log. Two backends
 * serve the runs: `@idealize/gen-fixture` itself (its 1x1 PNG proves the
 * shipped keyless adapter reaches the grid) and a proof-only backend on the
 * same `ctx.generation` seam that draws a full-size PNG, so the grid shows
 * artwork a reader can judge, plus the never-settling and always-refusing
 * models the in-flight and failure proofs need. The proof backend is a Service
 * Provider like any other; nothing here writes an artefact record by hand.
 *
 * Usage: OUT=.idealize/proof pnpm exec tsx packages/idealize/ui-gallery/proof/gallery-proof.mts
 * The notes proof merges pictures with `ffmpeg`: the one `IDEALIZE_FFMPEG` names, or one on `PATH`.
 */
import { execFile } from 'node:child_process'
import { deflateSync, inflateSync } from 'node:zlib'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// Resolved from pnpm's virtual store: esbuild arrives transitively (vite), so
// the proof reaches it the way it reaches the web e2e browser below.
import { build } from '../../../../node_modules/.pnpm/node_modules/esbuild/lib/main.js'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import SessionStore from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import HttpServer from '@deepseek-ai/dsh-host-webserver'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRegistry from '@deepseek-ai/dsh-tools'
import { CallId } from '@deepseek-ai/dsh-llm/brand'
import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
import ArtefactStore from '@idealize/artefacts'
import GenerationRuntime, { GENERATION_SCHEMA_VERSION, GenerationError } from '@idealize/generate'
import * as GenFixture from '@idealize/gen-fixture'
import * as GenTools from '@idealize/gen-tools/tools'
import { encodePng } from '../../gen-tools/src/keep-outside.ts'
// The brand token sheet, read from the skin package's source (not a workspace
// dependency of this package: the proof borrows it purely to paint the page).
import { SKIN_CSS } from '../../skin/src/skin-css.ts'
// Resolved from apps/web's devDependency: the proof borrows the web e2e browser.
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof'
await mkdir(out, { recursive: true })

const PROOF_BACKEND = 'proof-images'
const PROOF_STILL = 'proof-still'
const PROOF_SLOW = 'proof-slow'
const PROOF_REFUSING = 'proof-refusing'
const PROOF_EDIT = 'proof-edit'
const PROOF_SHAPE = 'proof-shape'
const PROOF_TONE = 'proof-tone'
/** The length, in seconds, of the sound the notes proof marks. */
const TONE_SECONDS = 20
const PROOF_CLIP = 'proof-clip'
/** The length, in seconds, of the clip the notes proof marks. */
const CLIP_SECONDS = 20
/** What the proof's stand-in for `edit_video` names the new version of a marked clip. */
const EDITED_CLIP = 'The brass square, with the field turned green'
const FIXTURE_BACKEND = 'fixture'
const FIXTURE_STILL = 'fixture-still'
const FIXTURE_MOTION = 'fixture-motion'
const FIXTURE_SOUND = 'fixture-sound'

// ── A real PNG encoder, so the grid shows artwork instead of a 1x1 pixel ────
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let c = -1
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** A WxH RGB PNG: a solid ground under a lighter diagonal band, inside a pale border. */
/**
 * A real H.264 clip for the clip notes proof: a brass square crossing a blue
 * field, so each frame of the filmstrip differs from the next. The fixture's
 * own clip is a stub with no frames. `IDEALIZE_FFMPEG` names the program, as
 * it does in the app; `ffmpeg` on the path is used otherwise.
 */
async function movingClip(seconds: number, file: string): Promise<Buffer> {
  const length = `r=24:d=${String(seconds)}`
  const graph = `color=c=0x264e84:s=640x360:${length}[field];color=c=0xd9a441:s=80x80:${length}[square];`
    + '[field][square]overlay=x=\'40+t*24\':y=140,format=yuv420p[v]'
  await new Promise<void>((done, fail) => {
    execFile(process.env.IDEALIZE_FFMPEG ?? 'ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-filter_complex', graph, '-map', '[v]', '-c:v', 'h264_videotoolbox', '-b:v', '600k', file,
    ], (error, _stdout, stderr) => {
      if (error === null) done()
      else fail(new Error(`the clip notes proof needs ffmpeg with an H.264 encoder (set IDEALIZE_FFMPEG): ${stderr}`))
    })
  })
  return await readFile(file)
}

/** A 16-bit mono WAV of a tone that swells and fades four times, so its waveform has a shape to read. */
function toneWav(seconds: number): Buffer {
  const rate = 8000
  const frames = rate * seconds
  const file = Buffer.alloc(44 + frames * 2)
  file.write('RIFF', 0, 'latin1')
  file.writeUInt32LE(36 + frames * 2, 4)
  file.write('WAVEfmt ', 8, 'latin1')
  file.writeUInt32LE(16, 16)
  file.writeUInt16LE(1, 20)
  file.writeUInt16LE(1, 22)
  file.writeUInt32LE(rate, 24)
  file.writeUInt32LE(rate * 2, 28)
  file.writeUInt16LE(2, 32)
  file.writeUInt16LE(16, 34)
  file.write('data', 36, 'latin1')
  file.writeUInt32LE(frames * 2, 40)
  for (let frame = 0; frame < frames; frame += 1) {
    const swell = 0.15 + 0.85 * Math.abs(Math.sin((frame / frames) * Math.PI * 4)) * (0.6 + 0.4 * Math.sin(frame / 37))
    file.writeInt16LE(Math.round(Math.sin((frame / rate) * 2 * Math.PI * 220) * swell * 30000), 44 + frame * 2)
  }
  return file
}

/** Reads a picture {@link drawPng} wrote: 8-bit RGB, every row unfiltered, the pixels in one piece. */
function readDrawn(file: Buffer): { width: number; height: number; data: Uint8Array } {
  const width = file.readUInt32BE(16)
  const height = file.readUInt32BE(20)
  const raw = inflateSync(file.subarray(41, 41 + file.readUInt32BE(33)))
  const data = new Uint8Array(width * height * 4).fill(255)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = y * (width * 3 + 1) + 1 + x * 3
      data.set(raw.subarray(from, from + 3), (y * width + x) * 4)
    }
  }
  return { width, height, data }
}

function drawPng(width: number, height: number, [r, g, b]: readonly [number, number, number]): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  let cursor = 0
  for (let y = 0; y < height; y += 1) {
    raw[cursor] = 0
    cursor += 1
    for (let x = 0; x < width; x += 1) {
      const band = (x + y) % 96 < 34 ? 34 : 0
      const edge = x < 4 || y < 4 || x >= width - 4 || y >= height - 4
      raw[cursor] = edge ? 250 : Math.min(255, r + band)
      raw[cursor + 1] = edge ? 250 : Math.min(255, g + band)
      raw[cursor + 2] = edge ? 250 : Math.min(255, b + band)
      cursor += 3
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** The radius, in pixels, of the thing the shape-following proof model changes. */
const SHAPE_RADIUS = 80

const COLOURS = [[38, 78, 132], [126, 54, 96], [42, 104, 88], [140, 92, 34], [78, 62, 128]] as const

// ── The proof-only Service Provider on ctx.generation ───────────────────────
/** The preset -> model choice the tools read; the run flips the one it uses per call. */
const stored: Record<string, { provider: string; model: string }> = {
  images: { provider: PROOF_BACKEND, model: PROOF_STILL },
  motion: { provider: FIXTURE_BACKEND, model: FIXTURE_MOTION },
  sound: { provider: FIXTURE_BACKEND, model: FIXTURE_SOUND },
}
let drawn = 0

const proofBackendPlugin = {
  name: 'proof-gallery-backend',
  inject: ['generation'],
  apply(ctx: Context) {
    const models = [PROOF_STILL, PROOF_SLOW, PROOF_REFUSING, PROOF_EDIT, PROOF_SHAPE].map(id => ({
      id,
      name: id,
      artefact: 'image' as const,
      // The edit model takes the picture the notes sit on, as an image-to-image model does.
      inputModalities: id === PROOF_EDIT || id === PROOF_SHAPE ? ['text' as const, 'image' as const] : ['text' as const],
      outputMediaTypes: ['image/png'],
    }))
    // One sound with a real length and a shape to draw, for the sound notes proof.
    const tone = { id: PROOF_TONE, name: PROOF_TONE, artefact: 'audio' as const, inputModalities: ['text' as const], outputMediaTypes: ['audio/wav'] }
    // One clip with real frames, for the clip notes proof.
    const clip = { id: PROOF_CLIP, name: PROOF_CLIP, artefact: 'video' as const, inputModalities: ['text' as const], outputMediaTypes: ['video/mp4'] }
    ctx.effect(() => ctx.generation.register({
      id: PROOF_BACKEND,
      describe: () => [{
        operation: 'generate' as const,
        artefact: 'video' as const,
        inputModalities: ['text' as const],
        outputMediaTypes: ['video/mp4'],
        availability: 'available' as const,
        schemaVersion: GENERATION_SCHEMA_VERSION,
      }, {
        operation: 'generate' as const,
        artefact: 'image' as const,
        inputModalities: ['text' as const],
        outputMediaTypes: ['image/png'],
        availability: 'available' as const,
        schemaVersion: GENERATION_SCHEMA_VERSION,
      }, {
        operation: 'generate' as const,
        artefact: 'audio' as const,
        inputModalities: ['text' as const],
        outputMediaTypes: ['audio/wav'],
        availability: 'available' as const,
        schemaVersion: GENERATION_SCHEMA_VERSION,
      }],
      models: () => [...models, tone, clip],
      generate: async (request) => {
        if (request.model.model === PROOF_REFUSING) {
          throw new GenerationError(
            'openrouter: 402 payment required - the image account has no remaining credit, '
            + 'add credit or choose another Images model',
            'PROVIDER_ERROR',
          )
        }
        if (request.model.model === PROOF_SLOW) {
          // Never settles: the call stays in flight for the pending-tile proof.
          return await new Promise<never>(() => {})
        }
        if (request.model.model === PROOF_CLIP) {
          return {
            schemaVersion: GENERATION_SCHEMA_VERSION,
            backend: PROOF_BACKEND,
            model: PROOF_CLIP,
            artefact: 'video' as const,
            outputs: [{ mediaType: 'video/mp4', data: proofClip.toString('base64') }],
            timestamp: Date.now(),
          }
        }
        if (request.model.model === PROOF_TONE) {
          return {
            schemaVersion: GENERATION_SCHEMA_VERSION,
            backend: PROOF_BACKEND,
            model: PROOF_TONE,
            artefact: 'audio' as const,
            outputs: [{ mediaType: 'audio/wav', data: toneWav(TONE_SECONDS).toString('base64') }],
            timestamp: Date.now(),
          }
        }
        if (request.model.model === PROOF_SHAPE) {
          // Changes one thing whose shape runs past the mark that points at it
          // (a disc 80 pixels in radius around a pin whose square reaches 46),
          // and shifts every other colour a little, as a real model does. The
          // delivered change must be the disc: no straight edges, no shift.
          const picture = readDrawn(Buffer.from(request.attachments![0]!.data, 'base64'))
          for (let y = 0; y < picture.height; y += 1) {
            for (let x = 0; x < picture.width; x += 1) {
              const at = (y * picture.width + x) * 4
              const inside = Math.hypot(x - picture.width * 0.25, y - picture.height * 0.3) <= SHAPE_RADIUS
              for (let channel = 0; channel < 3; channel += 1) {
                picture.data[at + channel] = inside ? [236, 72, 153][channel]! : Math.min(255, picture.data[at + channel]! + 3)
              }
            }
          }
          return {
            schemaVersion: GENERATION_SCHEMA_VERSION,
            backend: PROOF_BACKEND,
            model: PROOF_SHAPE,
            artefact: 'image' as const,
            outputs: [{ mediaType: 'image/png', data: encodePng(picture).toString('base64') }],
            timestamp: Date.now(),
          }
        }
        if (request.model.model === PROOF_EDIT) {
          // Re-makes the WHOLE picture in another colour and at another size,
          // the way a model that takes no mask does. Only the merge the tool
          // runs afterwards can keep the original outside the marked areas.
          return {
            schemaVersion: GENERATION_SCHEMA_VERSION,
            backend: PROOF_BACKEND,
            model: PROOF_EDIT,
            artefact: 'image' as const,
            outputs: [{ mediaType: 'image/png', data: drawPng(640, 480, [214, 96, 36]).toString('base64') }],
            timestamp: Date.now(),
          }
        }
        const colour = COLOURS[drawn % COLOURS.length]!
        drawn += 1
        return {
          schemaVersion: GENERATION_SCHEMA_VERSION,
          backend: PROOF_BACKEND,
          model: PROOF_STILL,
          artefact: 'image' as const,
          outputs: [{ mediaType: 'image/png', data: drawPng(512, 384, colour).toString('base64') }],
          timestamp: Date.now(),
        }
      },
    } as never), 'proof-gallery: backend')

    // The tools read the preset -> model choice out of the settings section;
    // the real section needs the settings stack this keyless run does not
    // compose, so the proof provides the one face they read.
    ctx.provide('settings' as never, {
      get: () => ({ models: stored }),
    } as never)
  },
}

// ── Boot the composition ───────────────────────────────────────────────────
const root = await mkdtemp(join(tmpdir(), 'idealize-gallery-proof-'))
const proofClip = await movingClip(CLIP_SECONDS, join(root, 'proof-clip.mp4'))
const projectDir = join(root, 'project')
await mkdir(projectDir, { recursive: true })

const configPath = join(root, 'cordis.yml')
await writeFile(configPath, [
  "- name: '@deepseek-ai/dsh-storage'",
  "- name: '@deepseek-ai/dsh-storage-json'",
  '  config:',
  `    root: ${JSON.stringify(join(root, 'storage'))}`,
  "- name: '@deepseek-ai/dsh-storage-domain'",
  '  config:',
  '    backend: json',
  "- name: '@deepseek-ai/dsh-session'",
  "- name: '@deepseek-ai/dsh-session-persistence-jsonl'",
  '  config:',
  `    root: ${JSON.stringify(join(root, 'sessions'))}`,
  "- name: '@deepseek-ai/dsh-workspace'",
  "- name: '@deepseek-ai/dsh-system-prompt'",
  "- name: '@deepseek-ai/dsh-tools'",
  "- name: '@deepseek-ai/dsh-host-webserver'",
  '  config:',
  "    host: '127.0.0.1'",
  '    port: 0',
  "- name: '@idealize/artefacts'",
  "- name: '@idealize/generate'",
  "- name: '@idealize/gen-fixture'",
  '  config:',
  `    backendId: ${FIXTURE_BACKEND}`,
  '    models:',
  `      - id: ${FIXTURE_STILL}`,
  '        artefact: image',
  `      - id: ${FIXTURE_MOTION}`,
  '        artefact: video',
  `      - id: ${FIXTURE_SOUND}`,
  '        artefact: audio',
  "- name: 'proof-gallery-backend'",
  "- name: '@idealize/gen-tools/tools'",
  '',
].join('\n'))

const context = new Context()
context.baseUrl = pathToFileURL(root).href + '/'
await context.plugin(Loader)
context.loader.builtins.include = Include
const modules = new Map<string, unknown>([
  ['@deepseek-ai/dsh-storage', Storage],
  ['@deepseek-ai/dsh-storage-json', StorageJson],
  ['@deepseek-ai/dsh-storage-domain', StorageDomain],
  ['@deepseek-ai/dsh-session', SessionStore],
  ['@deepseek-ai/dsh-session-persistence-jsonl', JsonlSessionPersistence],
  ['@deepseek-ai/dsh-workspace', WorkspaceRegistry],
  ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
  ['@deepseek-ai/dsh-tools', ToolRegistry],
  ['@deepseek-ai/dsh-host-webserver', HttpServer],
  ['@idealize/artefacts', ArtefactStore],
  ['@idealize/generate', GenerationRuntime],
  ['@idealize/gen-fixture', GenFixture],
  ['@idealize/gen-tools/tools', GenTools],
  ['proof-gallery-backend', proofBackendPlugin],
])
context.loader.internal = {
  version: 'v2',
  async import(specifier: string) {
    if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
    return modules.get(specifier)
  },
} as unknown as NonNullable<typeof context.loader.internal>
await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
await context.loader.await()
const port: number = context.webServer.port

const workspace = await context.workspaceRegistry.create(projectDir)

// ── Run the real tool, wrapped in the envelopes the agent loop writes ───────
let callSeq = 0

/** Which tool a media preset's generations go through. */
const TOOL_OF: Record<string, string> = {
  images: 'generate_image',
  motion: 'generate_video',
  sound: 'generate_audio',
}

/**
 * Dispatch one generation call through the real tool registry, appending the
 * `tool/call` and `tool/result` envelopes the agent loop writes around it.
 */
async function generate(
  session: { append: (type: string, data: unknown, options?: unknown) => { seq: number } },
  args: { prompt: string; aspect?: string; duration_s?: number; reference_image?: string; change_only?: { x: number; y: number; w: number; h: number }[] },
  model: { provider: string; model: string },
  preset = 'images',
): Promise<void> {
  callSeq += 1
  stored[preset] = { provider: model.provider, model: model.model }
  const name = TOOL_OF[preset]!
  const callId = CallId(`proof-call-${String(callSeq)}`)
  const call = session.append('tool/call', {
    turn: 1, step: 1, callId, name, arguments: JSON.stringify(args),
  })
  const result = await context.tools.execute({
    callId,
    name,
    arguments: args,
    agent: { session } as never,
    signal: new AbortController().signal,
  })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId, content: result.content, isError: result.isError }),
    ...result.error?.info ? { error: result.error.info } : {},
  }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
}

/** Open one chat in the project and state what it asked for. */
function chat(title: string, text: string) {
  const session = context.sessions.create(undefined, { meta: { cwd: projectDir, title } })
  session.append('user/message', {
    turn: 1,
    message: {
      id: `proof-user-${title}`,
      role: 'user',
      source: { kind: 'human' },
      content: [{ type: 'text', text }],
    },
  }, { surfaceOp: 'append' })
  return session
}

const PROMPTS = [
  'a small brass fish on a slate table',
  'the same brass fish, lit hard from the left',
  'a brass fish seen from directly above',
  'a brass fish resting on folded linen',
] as const

/** Four finished generations: three drawn, one straight from @idealize/gen-fixture. */
async function fourFinished(session: Parameters<typeof generate>[0]): Promise<void> {
  for (const [index, prompt] of PROMPTS.entries()) {
    await generate(
      session,
      { prompt, aspect: '4:3' },
      index === PROMPTS.length - 1
        ? { provider: FIXTURE_BACKEND, model: FIXTURE_STILL }
        : { provider: PROOF_BACKEND, model: PROOF_STILL },
    )
  }
}

const populated = chat('populated', 'Four studies of a small brass fish, please.')
await fourFinished(populated as never)

const failing = chat('error', 'Four studies, then one in open water.')
await fourFinished(failing as never)
await generate(failing as never, { prompt: 'a brass fish in open water', aspect: '16:9' }, { provider: PROOF_BACKEND, model: PROOF_REFUSING })

const empty = chat('empty', 'Open the gallery.')

// One chat, three kinds. Both ring entries read this one session log, so what
// each shows is decided by its kind and nothing else.
const media = chat('media', 'A still, a clip and a sound of the same brass fish.')
await generate(media as never, { prompt: 'a small brass fish on a slate table', aspect: '4:3' }, { provider: PROOF_BACKEND, model: PROOF_STILL })
await generate(media as never, { prompt: 'the brass fish turning slowly', aspect: '16:9' }, { provider: FIXTURE_BACKEND, model: FIXTURE_MOTION }, 'motion')
await generate(media as never, { prompt: 'water dripping onto brass', duration_s: 5 }, { provider: FIXTURE_BACKEND, model: FIXTURE_SOUND }, 'sound')

// One picture per theme for the notes proof: each run sends notes and so adds a version.
const noted = {
  light: chat('notes-light', 'A brass fish to mark up.'),
  dark: chat('notes-dark', 'A brass fish to mark up.'),
}
for (const session of Object.values(noted)) {
  await generate(session as never, { prompt: 'a small brass fish on a slate table', aspect: '4:3' }, { provider: PROOF_BACKEND, model: PROOF_STILL })
}

// One sound with a real length for the sound notes proof: the fixture's own sound has no frames to mark.
const sounded = chat('sound-notes', 'Water dripping onto brass, to mark up.')
await generate(sounded as never, { prompt: 'water dripping onto brass', duration_s: TONE_SECONDS }, { provider: PROOF_BACKEND, model: PROOF_TONE }, 'sound')

// One clip with real frames for the clip notes proof: the fixture's own clip is a stub.
const clipped = chat('clip-notes', 'A brass square crossing a blue field, to mark up.')
await generate(clipped as never, { prompt: 'a brass square crossing a blue field', duration_s: CLIP_SECONDS }, { provider: PROOF_BACKEND, model: PROOF_CLIP }, 'motion')

// Last, and the only un-awaited call: the never-settling generation reads the
// preset choice after its dispatch returns, so nothing may reroute the choice
// behind it.
const generating = chat('generating', 'Four studies, then one long exposure.')
await fourFinished(generating as never)
void generate(generating as never, { prompt: 'a brass fish, long exposure', aspect: '1:1' }, { provider: PROOF_BACKEND, model: PROOF_SLOW })
// The dispatch has to reach the backend before the page reads the log.
await new Promise(resolve => setTimeout(resolve, 250))

// ── The proof page: real components, real routes, real theme tokens ────────
const bundleDir = join(root, 'bundle')
await build({
  entryPoints: [join(here, 'entry.tsx')],
  outfile: join(bundleDir, 'proof.js'),
  bundle: true,
  format: 'esm',
  jsx: 'automatic',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
  absWorkingDir: repoRoot,
  logLevel: 'warning',
})
const bundleJs = await readFile(join(bundleDir, 'proof.js'), 'utf8')
const bundleCss = await readFile(join(bundleDir, 'proof.css'), 'utf8')
const themeDir = join(repoRoot, 'packages/client/ui-theme/src/styles')
const baseCss = await readFile(join(themeDir, 'base.css'), 'utf8')
const platformCss = await readFile(join(themeDir, 'design-platform.css'), 'utf8')

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Gallery proof</title>
<style>${baseCss}\n${platformCss}\n${SKIN_CSS}\n${bundleCss}
html, body { margin: 0; height: 100%; }
body { font-family: var(--dsw-font-family); background: var(--dsw-alias-bg-base); }
#stage { height: 100vh; }
.page { display: flex; flex-direction: column; height: 100%; }
.body { flex: 1; min-height: 0; }
.dock { flex: none; padding: 8px 20px 16px; border-top: 1px solid var(--dsw-alias-border-l1); }
.draft { margin-top: 6px; padding: 10px 12px; min-height: 20px; font-size: 13px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
</style></head>
<body><div id="stage"></div><script type="module">${bundleJs}</script></body></html>`

context.effect(() => context.webServer.register({
  kind: 'exact',
  path: '/proof',
  handler: (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page)
  },
}), 'gallery-proof: page')

const sessionsById = new Map<string, { events: readonly unknown[] }>()
for (const session of [populated, generating, failing, empty, media, noted.light, noted.dark, sounded, clipped]) {
  sessionsById.set(String(session.header.id), session as never)
}
context.effect(() => context.webServer.register({
  kind: 'exact',
  path: '/proof/events',
  handler: (req, res) => {
    const id = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('session') ?? ''
    const session = sessionsById.get(id)
    if (session === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(session.events))
  },
}), 'gallery-proof: events')

// The notes a person sends arrive as a chat message. No model runs in this
// keyless proof, so the host does the one thing the model is told to do with
// the message's tag: pass its picture and its areas to `generate_image`.
const sentNotes: string[] = []
context.effect(() => context.webServer.register({
  kind: 'exact',
  path: '/proof/notes',
  handler: (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (part: Buffer) => chunks.push(part))
    req.on('end', () => {
      void (async () => {
        const { session: id, text } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { session: string; text: string }
        sentNotes.push(text)
        const tag = /\[notes reference_image (\S+), change_only ([^\]]+)\]\s*$/.exec(text)
        const session = sessionsById.get(id)
        // A sound's or a clip's notes are recorded and accepted: the page proves the message, and each tool has its own proof.
        const clipNotes = /\[notes reference_video (\S+), change_only ([^\]]+)\]\s*$/.exec(text)
        if (clipNotes !== null && session !== undefined) {
          // The new version arrives as `edit_video` stores it: a call, an artefact from the store, a result.
          callSeq += 1
          const callId = CallId(`proof-call-${String(callSeq)}`)
          const change_only = clipNotes[2]!.split(';').map((entry) => {
            const [start, end, x, y, w, h] = entry.trim().split(/\s+/).map(Number)
            return { start: start!, end: end!, prompt: 'as the note says', ...x === undefined ? {} : { area: { x, y: y!, w: w!, h: h! } } }
          })
          const call = (session as unknown as { append: (type: string, data: unknown) => { seq: number } }).append('tool/call', {
            turn: 1, step: 1, callId, name: 'edit_video', arguments: JSON.stringify({ prompt: EDITED_CLIP, reference_video: clipNotes[1]!, change_only }),
          })
          await context.artefacts.create({
            session: session as never,
            mediaType: 'video/mp4',
            bytes: proofClip,
            settings: { prompt: EDITED_CLIP, reference_video: clipNotes[1]!, change_only },
            sourceTask: { turnSeq: 1, callId, toolName: 'edit_video' },
            provenance: { provider: PROOF_BACKEND, model: PROOF_CLIP, workspaceId: workspace.id },
          })
          ;(session as unknown as { append: (type: string, data: unknown, options?: unknown) => unknown }).append('tool/result', {
            turn: 1, step: 1, message: createToolResultMessage({ callId, content: [{ type: 'text', text: 'done' }], isError: false }),
          }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
        }
        if (/\[notes reference_(audio|video) \S+, change_only [^\]]+\]\s*$/.test(text) && session !== undefined) {
          res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
          return
        }
        if (tag === null || session === undefined) {
          res.writeHead(400, { 'content-type': 'application/json' }).end('{}')
          return
        }
        const areas = tag[2]!.split(';').map((area) => {
          const [x, y, w, h] = area.trim().split(/\s+/).map(Number)
          return { x: x!, y: y!, w: w!, h: h! }
        })
        await generate(session as never, { prompt: text.slice(0, tag.index).trim(), reference_image: tag[1]!, change_only: areas }, { provider: PROOF_BACKEND, model: id === String(noted.dark.header.id) ? PROOF_SHAPE : PROOF_EDIT })
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      })()
    })
  },
}), 'gallery-proof: notes')

// ── Capture ────────────────────────────────────────────────────────────────
// PROOF_CHANNEL=chrome borrows the Chrome on this computer when Playwright's own browser is not installed.
const channel = process.env.PROOF_CHANNEL
const browser = await chromium.launch(channel === undefined ? {} : { channel, headless: true })
const browserContext = await browser.newContext({
  viewport: { width: 1280, height: 840 },
  deviceScaleFactor: 2,
  locale: 'en-GB',
})
const capture = await browserContext.newPage()
const errors: string[] = []
capture.on('pageerror', (error: unknown) => errors.push(String(error)))

/** Load one session through one ring entry's kind, in one theme. */
async function open(
  session: { header: { id: unknown } },
  theme: 'light' | 'dark',
  kind: 'image' | 'video' = 'image',
): Promise<void> {
  const url = `http://127.0.0.1:${String(port)}/proof`
    + `?session=${encodeURIComponent(String(session.header.id))}&theme=${theme}&kind=${kind}`
  await capture.goto(url, { waitUntil: 'load' })
  await capture.locator('[data-gallery-root]').waitFor({ timeout: 20_000 })
  await capture.waitForTimeout(400)
}

async function shoot(file: string, theme: 'light' | 'dark'): Promise<void> {
  await capture.screenshot({ path: join(out, `${file}-${theme}.png`) })
  console.log(`  -> ${file}-${theme}.png`)
}

for (const theme of ['light', 'dark'] as const) {
  // 0. Notes on a picture. A click drops a pin, a drag marks an area, each
  // note is typed at its mark, and Send delivers a new version in which every
  // pixel away from the marks is the original's own.
  await open(noted[theme], theme)
  const original = await capture.locator('[data-gallery-open]').first().getAttribute('data-gallery-open')
  await capture.locator('[data-gallery-open]').first().click()
  const layer = capture.locator('[data-note-layer]')
  await layer.waitFor({ timeout: 5_000 })
  await capture.waitForTimeout(300)
  const box = (await layer.boundingBox())!
  // The layer must sit exactly on the drawn picture, or a mark lands off its target.
  const pictureBox = (await capture.locator('[data-note-stage] img').boundingBox())!
  const drift = Math.max(Math.abs(box.x - pictureBox.x), Math.abs(box.y - pictureBox.y), Math.abs(box.width - pictureBox.width), Math.abs(box.height - pictureBox.height))
  console.log(`notes/${theme}: layer ${JSON.stringify(box)} drift=${String(drift)}`)
  if (drift > 0.5) throw new Error(`the notes layer is ${String(drift)}px off the picture`)
  if (Math.abs(box.width / box.height - 512 / 384) > 0.01) throw new Error('the opened picture is not drawn at its own shape')
  const at = (x: number, y: number): [number, number] => [box.x + box.width * x, box.y + box.height * y]
  await capture.mouse.click(...at(0.25, 0.3))
  await capture.locator('[data-note-editor] textarea').fill('Make the fish copper')
  await capture.keyboard.press('Enter')
  await capture.mouse.move(...at(0.6, 0.6))
  await capture.mouse.down()
  await capture.mouse.move(...at(0.75, 0.7), { steps: 4 })
  await capture.mouse.move(...at(0.9, 0.85), { steps: 4 })
  await capture.mouse.up()
  await capture.locator('[data-note-editor] textarea').fill('Warm this corner of the table')
  await shoot('gallery-notes-typing', theme)
  await capture.locator('[data-note-add]').click()
  const marks = await capture.locator('[data-note-mark]').evaluateAll(nodes => nodes.map((node) => {
    const mark = node.getBoundingClientRect()
    return { x: mark.left + mark.width / 2, y: mark.top + mark.height / 2, w: mark.width, h: mark.height }
  }))
  console.log(`notes/${theme}: marks ${JSON.stringify(marks)}`)
  if (marks.length !== 2) throw new Error(`expected two marks, got ${String(marks.length)}`)
  const [pinX, pinY] = at(0.25, 0.3)
  if (Math.abs(marks[0]!.x - pinX) > 1 || Math.abs(marks[0]!.y - pinY) > 1) throw new Error('the pin is not where the click landed')
  if (Math.abs(marks[1]!.w - box.width * 0.3) > 1.5 || Math.abs(marks[1]!.h - box.height * 0.25) > 1.5) throw new Error('the area is not the size of the drag')
  if (await capture.locator('[data-notes] [data-note]').count() !== 2) throw new Error('the notes list does not show both notes')
  // The list sits beside the picture and inside the window, with its Send button in view.
  const sendBox = (await capture.locator('[data-notes-send]').boundingBox())!
  if (sendBox.y + sendBox.height > 840 || sendBox.x < box.x + box.width) throw new Error(`the Send button is out of view or over the picture: ${JSON.stringify(sendBox)}`)
  await shoot('gallery-notes', theme)
  await capture.locator('[data-notes-send]').click()
  await capture.locator('[data-gallery-enlarged]').waitFor({ state: 'detached', timeout: 20_000 })
  const message = sentNotes.at(-1) ?? ''
  console.log(`notes/${theme}: sent ${JSON.stringify(message)}`)
  if (!message.includes('1. top left') || !message.includes('2. bottom right') || !message.includes(`[notes reference_image ${String(original)}, change_only `)) {
    throw new Error('the message does not carry both notes and the tag')
  }
  await capture.locator('[data-gallery-tile="done"]').nth(1).waitFor({ timeout: 20_000 })
  const ids = await capture.locator('[data-gallery-open]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-gallery-open')))
  const version = ids.find(id => id !== original)
  if (version === undefined || version === null) throw new Error('no new version arrived')
  await capture.locator(`[data-gallery-open="${version}"]`).click()
  await capture.locator('[data-gallery-original]').waitFor({ timeout: 5_000 })
  await shoot('gallery-notes-version', theme)
  // The version's prompt is the whole notes message. Folded shut, it leaves the
  // notes and their Send button in view even in a short window.
  await capture.setViewportSize({ width: 1280, height: 600 })
  await capture.waitForTimeout(200)
  const fold = await capture.locator('[data-gallery-prompt-fold]').evaluate(node => ({ open: (node as HTMLDetailsElement).open, height: node.getBoundingClientRect().height }))
  const shortSend = (await capture.locator('[data-notes-send]').boundingBox())!
  const scrolls = await capture.locator('[data-gallery-details]').evaluate(node => node.scrollHeight - node.clientHeight)
  console.log(`notes/${theme}: fold ${JSON.stringify(fold)} send bottom=${String(shortSend.y + shortSend.height)} overflow=${String(scrolls)}`)
  if (fold.open || fold.height > 40) throw new Error('the prompt is not folded to one line')
  if (shortSend.y + shortSend.height > 600 || scrolls > 0) throw new Error('the notes controls are below the fold in a 600px window')
  await shoot('gallery-notes-short-window', theme)
  await capture.locator('[data-gallery-prompt-fold] summary').click()
  const unfolded = await capture.locator('[data-gallery-detail="prompt"]').isVisible()
  if (!unfolded) throw new Error('the prompt does not open')
  await capture.locator('[data-gallery-prompt-fold] summary').click()
  await capture.setViewportSize({ width: 1280, height: 840 })
  await capture.locator('[data-gallery-original]').click()
  const shownOriginal = await capture.locator('[data-note-stage] img').getAttribute('src')
  if (shownOriginal === null || !shownOriginal.includes(String(original))) throw new Error('"Show original" does not show the picture the notes sat on')
  await shoot('gallery-notes-original', theme)
  await capture.keyboard.press('Escape')
  // Measure the delivered picture against the original, pixel by pixel.
  const measured = await capture.evaluate(async ({ before, after, tag, radius }) => {
    // No named helper in here: the bundler's name marker does not exist in the page.
    const [a, b] = await Promise.all([before, after].map(async (id) => {
      const image = new Image()
      image.src = `/idealize/artefacts/raw?id=${encodeURIComponent(id)}`
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context2d = canvas.getContext('2d')!
      context2d.drawImage(image, 0, 0)
      return { width: canvas.width, height: canvas.height, data: context2d.getImageData(0, 0, canvas.width, canvas.height).data }
    })) as [{ width: number; height: number; data: Uint8ClampedArray }, { width: number; height: number; data: Uint8ClampedArray }]
    const areas = tag.split(';').map(area => area.trim().split(/\s+/).map(Number))
    const reach = Math.max(2, Math.round(Math.min(a.width, a.height) * 0.012)) * 6
    let changedOutside = 0
    let changedInside = 0
    let inside = 0
    let outside = 0
    for (let y = 0; y < a.height; y += 1) {
      for (let x = 0; x < a.width; x += 1) {
        let nearest = Infinity
        for (const [ax, ay, aw, ah] of areas) {
          const dx = Math.max(ax! * a.width - x, 0, x - (ax! + aw!) * a.width)
          const dy = Math.max(ay! * a.height - y, 0, y - (ay! + ah!) * a.height)
          nearest = Math.min(nearest, Math.hypot(dx, dy))
        }
        const at = (y * a.width + x) * 4
        const changed = a.data[at] !== b.data[at] || a.data[at + 1] !== b.data[at + 1] || a.data[at + 2] !== b.data[at + 2]
        if (nearest === 0) { inside += 1; if (changed) changedInside += 1 }
        if (nearest > reach) { outside += 1; if (changed) changedOutside += 1 }
      }
    }
    // The shape-following case: a disc around the first note, wider than its mark.
    const cx = a.width * 0.25
    const cy = a.height * 0.3
    let disc = 0
    let changedDisc = 0
    let beyondDisc = 0
    let changedBeyondDisc = 0
    for (let y = 0; y < a.height; y += 1) {
      for (let x = 0; x < a.width; x += 1) {
        const at = (y * a.width + x) * 4
        const changed = a.data[at] !== b.data[at] || a.data[at + 1] !== b.data[at + 1] || a.data[at + 2] !== b.data[at + 2]
        const from = Math.hypot(x - cx, y - cy)
        if (from <= radius - 8) { disc += 1; if (changed) changedDisc += 1 }
        if (from > radius + 12) { beyondDisc += 1; if (changed) changedBeyondDisc += 1 }
      }
    }
    return { size: [a.width, a.height, b.width, b.height], reach, inside, changedInside, outside, changedOutside, disc, changedDisc, beyondDisc, changedBeyondDisc }
  }, { before: String(original), after: version, tag: /change_only ([^\]]+)\]/.exec(message)![1]!, radius: SHAPE_RADIUS })
  console.log(`notes/${theme}: measured ${JSON.stringify(measured)}`)
  if (measured.size[0] !== measured.size[2] || measured.size[1] !== measured.size[3]) throw new Error('the new version is not the original\'s size')
  if (theme === 'dark') {
    // The model changed a disc wider than the mark: the whole disc arrives, and nothing else does,
    // not the second mark's rectangle and not the small shift the model gave every other pixel.
    if (measured.changedDisc < measured.disc * 0.99) throw new Error('the change was cut at the mark instead of following the thing that changed')
    if (measured.changedBeyondDisc !== 0) throw new Error(`${String(measured.changedBeyondDisc)} pixels changed away from the thing the note points at`)
  } else {
    // The model re-made everything, so there is no shape to follow and the marks bound the change.
    if (measured.changedOutside !== 0) throw new Error(`${String(measured.changedOutside)} pixels changed away from the marks`)
    if (measured.changedInside < measured.inside * 0.95) throw new Error('the marked areas did not take the change')
  }

  // 0b. A picture waiting in the chat box. The chat box announces the click on
  // its thumbnail; the Studio strip takes it and opens the picture with notes.
  // The bundler marks named functions with a helper the page does not have.
  await capture.evaluate('globalThis.__name = (fn) => fn')
  const taken = await capture.evaluate((id) => {
    const event = new CustomEvent('idealize:open-picture', {
      cancelable: true,
      detail: {
        src: `/idealize/artefacts/raw?id=${encodeURIComponent(id)}`,
        name: 'sketch.png',
        index: 1,
        send: (text: string) => { (window as unknown as { sentWithPicture?: string }).sentWithPicture = text },
      },
    })
    return !document.dispatchEvent(event)
  }, String(original))
  if (!taken) throw new Error('the Studio strip did not take the click on a chat box picture')
  const attachedLayer = capture.locator('[data-attached-notes] [data-note-layer]')
  await attachedLayer.waitFor({ timeout: 5_000 })
  await capture.waitForTimeout(300)
  const attachedBox = (await attachedLayer.boundingBox())!
  const attachedPicture = (await capture.locator('[data-attached-notes] [data-note-stage] img').boundingBox())!
  if (Math.abs(attachedBox.width - attachedPicture.width) > 0.5 || Math.abs(attachedBox.x - attachedPicture.x) > 0.5) throw new Error('the notes layer is off the chat box picture')
  await capture.mouse.click(attachedBox.x + attachedBox.width * 0.5, attachedBox.y + attachedBox.height * 0.5)
  await capture.locator('[data-note-editor] textarea').fill('Swap the fish for a key')
  await capture.keyboard.press('Enter')
  // The sheet covers the chat box, so nothing under it takes the pointer.
  const covered = await capture.evaluate(() => document.elementFromPoint(60, window.innerHeight - 40)?.closest('[data-attached-notes]') !== null)
  if (!covered) throw new Error('the chat box shows through the notes sheet')
  await shoot('gallery-notes-attached', theme)
  await capture.locator('[data-attached-notes] [data-notes-send]').click()
  const sentWithPicture = await capture.evaluate(() => (window as unknown as { sentWithPicture?: string }).sentWithPicture ?? '')
  console.log(`notes/${theme}: with picture ${JSON.stringify(sentWithPicture)}`)
  if (!sentWithPicture.includes('1. centre') || !sentWithPicture.includes('[notes reference_image attached:1, change_only ')) throw new Error('the chat box picture\'s notes do not name it as attached:1')
  if (await capture.locator('[data-attached-notes]').count() !== 0) throw new Error('the notes sheet stayed open after Send')

  // 0c. Notes on a sound. The sound opens with its waveform read from its own
  // bytes, a drag marks a section, a double-click drops a point note, and Send
  // posts the one message whose tag names the sound and each section in seconds.
  await open(sounded, theme)
  const soundId = await capture.locator('[data-gallery-sound] [data-gallery-open]').first().getAttribute('data-gallery-open')
  await capture.locator('[data-gallery-sound] [data-gallery-open]').first().click()
  await capture.locator('[data-sound-wave="peaks"]').waitFor({ timeout: 10_000 })
  const trackBox = (await capture.locator('[data-sound-track]').boundingBox())!
  const moment = (seconds: number): number => trackBox.x + trackBox.width * (seconds / TONE_SECONDS)
  const middle = trackBox.y + trackBox.height / 2
  await capture.mouse.move(moment(4), middle)
  await capture.mouse.down()
  await capture.mouse.move(moment(6), middle, { steps: 4 })
  await capture.mouse.move(moment(9), middle, { steps: 4 })
  await capture.mouse.up()
  await capture.locator('[data-note-editor] textarea').fill('Make the drips faster here')
  await capture.keyboard.press('Enter')
  await capture.mouse.dblclick(moment(14), middle)
  await capture.locator('[data-note-editor] textarea').fill('Add one loud splash')
  await capture.keyboard.press('Enter')
  const soundMarks = await capture.locator('[data-sound-section]').count()
  const soundWhere = await capture.locator('[data-notes] [data-note]').evaluateAll(nodes => nodes.map(node => node.querySelector('textarea')?.previousElementSibling?.textContent ?? ''))
  console.log(`sound-notes/${theme}: marks=${String(soundMarks)} where=${JSON.stringify(soundWhere)}`)
  if (soundMarks !== 2) throw new Error(`expected 2 marks on the sound, found ${String(soundMarks)}`)
  if (soundWhere.join('|') !== '0:04 to 0:09|at 0:14') throw new Error(`the notes list reads ${JSON.stringify(soundWhere)}`)
  // The whole sheet, Send included, sits inside the window.
  const soundSend = (await capture.locator('[data-notes-send]').boundingBox())!
  if (soundSend.y + soundSend.height > 840) throw new Error('Send sits below the window on an opened sound')
  await shoot('gallery-sound-notes', theme)
  await capture.locator('[data-notes-send]').click()
  await capture.locator('[data-gallery-enlarged]').waitFor({ state: 'detached', timeout: 10_000 })
  const soundMessage = sentNotes.at(-1) ?? ''
  const soundTag = /\[notes reference_audio (\S+), change_only (\d+(?:\.\d{1,2})?) (\d+(?:\.\d{1,2})?); (\d+(?:\.\d{1,2})?) (\d+(?:\.\d{1,2})?)\]$/.exec(soundMessage)
  console.log(`sound-notes/${theme}: sent ${JSON.stringify(soundMessage)}`)
  if (soundTag === null) throw new Error('the sound\'s notes do not end with a well-formed tag')
  if (soundTag[1] !== soundId) throw new Error('the tag does not name the opened sound')
  const sentSeconds = soundTag.slice(2).map(Number)
  for (const [index, expected] of [4, 9, 13, 15].entries()) {
    if (Math.abs(sentSeconds[index]! - expected) > 0.2) throw new Error(`section time ${String(sentSeconds[index])} is not within 0.2 s of ${String(expected)}`)
  }

  // 0d. Notes on a clip. The clip opens with a filmstrip of its own clipFrames, a
  // drag along the filmstrip marks a section, a click on the picture drops a
  // pin at that moment and position, and Send posts the one message whose tag
  // names the clip, each section in seconds and the pin's area.
  await open(clipped, theme, 'video')
  const clipId = await capture.locator('[data-clip-open]').first().getAttribute('data-clip-open')
  const clipsBefore = await capture.locator('[data-clip-open]').count()
  await capture.locator(`[data-gallery-open="${String(clipId)}"]`).click()
  await capture.locator('[data-clip-frame]').nth(9).waitFor({ state: 'attached', timeout: 10_000 })
  await capture.waitForFunction(() => {
    const clipFrames = [...document.querySelectorAll<HTMLVideoElement>('[data-clip-frame]')]
    const player = document.querySelector<HTMLVideoElement>('[data-gallery-player]')
    return player !== null && player.readyState >= 2 && clipFrames.length === 10 && clipFrames.every(frame => frame.readyState >= 2)
  }, undefined, { timeout: 15_000 })
  const clipFrames = await capture.locator('[data-clip-frame]').evaluateAll(nodes => nodes.map((node) => {
    const frame = node as HTMLVideoElement
    return { wanted: Number(frame.getAttribute('data-clip-frame')), at: frame.currentTime, width: frame.videoWidth }
  }))
  console.log(`clip-notes/${theme}: frames=${JSON.stringify(clipFrames.map(frame => frame.at))}`)
  if (clipFrames.some(frame => frame.width === 0 || Math.abs(frame.at - frame.wanted) > 0.1)) throw new Error('the filmstrip is not showing the clip\'s own clipFrames')
  // The clip plays when it opens; the marks below are made on a still frame.
  if (await capture.locator('[data-clip-play]').getAttribute('aria-pressed') === 'true') await capture.locator('[data-clip-play]').click()
  const stripBox = (await capture.locator('[data-clip-track]').boundingBox())!
  const clipMoment = (seconds: clipNumber): clipNumber => stripBox.x + stripBox.width * (seconds / CLIP_SECONDS)
  const stripMiddle = stripBox.y + stripBox.height / 2
  await capture.mouse.move(clipMoment(4), stripMiddle)
  await capture.mouse.down()
  await capture.mouse.move(clipMoment(6), stripMiddle, { steps: 4 })
  await capture.mouse.move(clipMoment(9), stripMiddle, { steps: 4 })
  await capture.mouse.up()
  await capture.locator('[data-note-editor] textarea').fill('Make the square spin through here')
  await capture.keyboard.press('Enter')
  // A click along the filmstrip moves the playhead and lets go of the section.
  await capture.mouse.click(clipMoment(14), stripMiddle)
  await capture.waitForFunction(() => Math.abs((document.querySelector<HTMLVideoElement>('[data-gallery-player]')?.currentTime ?? 0) - 14) < 0.2)
  const clipPictureBox = (await capture.locator('[data-clip-layer]').boundingBox())!
  const clipPinned = { x: 0.25, y: 0.5 }
  await capture.mouse.click(clipPictureBox.x + clipPictureBox.width * clipPinned.x, clipPictureBox.y + clipPictureBox.height * clipPinned.y)
  await capture.locator('[data-note-editor] textarea').fill('Turn the field behind the square green')
  await capture.keyboard.press('Enter')
  const clipMarks = await capture.locator('[data-clip-track] [data-sound-section]').count()
  const clipPins = await capture.locator('[data-clip-pin]').count()
  const clipWhere = await capture.locator('[data-notes] [data-note]').evaluateAll(nodes => nodes.map(node => node.querySelector('textarea')?.previousElementSibling?.textContent ?? ''))
  console.log(`clip-notes/${theme}: marks=${String(clipMarks)} pins=${String(clipPins)} where=${JSON.stringify(clipWhere)}`)
  if (clipMarks !== 2 || clipPins !== 1) throw new Error(`expected 2 marks and 1 pin on the clip, found ${String(clipMarks)} and ${String(clipPins)}`)
  if (clipWhere.join('|') !== '0:04 to 0:09|at 0:14, middle left') throw new Error(`the notes list reads ${JSON.stringify(clipWhere)}`)
  // The clip, its filmstrip, Play and Send all sit inside the window.
  const clipSend = (await capture.locator('[data-notes-send]').boundingBox())!
  const clipBar = (await capture.locator('[data-clip-play]').boundingBox())!
  if (clipSend.y + clipSend.height > 840 || clipBar.y + clipBar.height > 840) throw new Error('Send or Play sits below the window on an opened clip')
  await shoot('gallery-clip-notes', theme)
  await capture.locator('[data-notes-send]').click()
  await capture.locator('[data-gallery-enlarged]').waitFor({ state: 'detached', timeout: 10_000 })
  const clipMessage = sentNotes.at(-1) ?? ''
  const clipNumber = '(\\d+(?:\\.\\d{1,3})?)'
  const clipTag = new RegExp(`\\[notes reference_video (\\S+), change_only ${clipNumber} ${clipNumber}; ${clipNumber} ${clipNumber} ${clipNumber} ${clipNumber} ${clipNumber} ${clipNumber}\\]$`).exec(clipMessage)
  console.log(`clip-notes/${theme}: sent ${JSON.stringify(clipMessage)}`)
  if (clipTag === null) throw new Error('the clip\'s notes do not end with a well-formed tag')
  if (clipTag[1] !== clipId) throw new Error('the tag does not name the opened clip')
  const [sectionStart, sectionEnd, pinStart, pinEnd, areaX, areaY, areaW, areaH] = clipTag.slice(2).map(Number) as [clipNumber, clipNumber, clipNumber, clipNumber, clipNumber, clipNumber, clipNumber, clipNumber]
  for (const [sent, expected] of [[sectionStart, 4], [sectionEnd, 9], [pinStart, 13], [pinEnd, 15]] as const) {
    if (Math.abs(sent - expected) > 0.2) throw new Error(`clip time ${String(sent)} is not within 0.2 s of ${String(expected)}`)
  }
  // The new version is an `edit_video` call's artefact, and the grid shows it beside the original.
  await capture.waitForFunction(wanted => document.querySelectorAll('[data-clip-open]').length === wanted, clipsBefore + 1, { timeout: 10_000 })
  await capture.locator('[data-clip-open]').first().click({ force: true })
  const editedPrompt = await capture.locator('[data-gallery-enlarged] [data-gallery-detail="prompt"]').textContent()
  await capture.locator('[data-gallery-close]').click()
  console.log(`clip-notes/${theme}: new version ${JSON.stringify(editedPrompt)}`)
  if (editedPrompt !== EDITED_CLIP) throw new Error(`the edit_video row is named ${JSON.stringify(editedPrompt)}`)
  if (Math.abs(areaX + areaW / 2 - clipPinned.x) > 0.03 || Math.abs(areaY + areaH / 2 - clipPinned.y) > 0.03) {
    throw new Error(`the pin's area ${JSON.stringify([areaX, areaY, areaW, areaH])} is not centred on the click`)
  }

  // PROOF_ONLY=notes stops here, for a run that proves the notes alone.
  if (process.env.PROOF_ONLY === 'notes') continue

  // 1. The populated grid.
  await open(populated, theme)
  const done = await capture.locator('[data-gallery-tile="done"]').count()
  console.log(`populated/${theme}: ${String(done)} finished tiles`)
  if (done !== 4) throw new Error(`expected four finished tiles, got ${String(done)}`)
  // Every thumbnail must have actually decoded off the artefact raw route.
  const images = await capture.locator('[data-gallery-image]').evaluateAll(nodes =>
    nodes.map((node) => {
      const image = node as HTMLImageElement
      return { src: image.currentSrc, complete: image.complete, width: image.naturalWidth }
    }))
  console.log(`populated/${theme}: images ${JSON.stringify(images)}`)
  if (images.length !== 4) throw new Error(`expected four thumbnails, got ${String(images.length)}`)
  for (const image of images) {
    if (!image.complete || image.width < 1) throw new Error(`a thumbnail never decoded: ${JSON.stringify(image)}`)
    if (!image.src.includes('/idealize/artefacts/raw?id=')) {
      throw new Error(`a thumbnail is not loading from the artefact raw route: ${image.src}`)
    }
  }
  // The composer controls write their tag into the draft.
  await capture.locator('[data-gallery-aspect]').selectOption('16:9')
  await capture.locator('[data-gallery-count]').selectOption('3')
  const draft = await capture.locator('[data-proof-draft]').textContent()
  console.log(`populated/${theme}: draft=${JSON.stringify(draft)}`)
  if (draft !== '[aspect 16:9, 3 images]') throw new Error(`the settings tag is wrong: ${String(draft)}`)
  await shoot('gallery-populated', theme)

  // 1b. Enlarge a tile: the details name the on-disk path under the Images folder.
  await capture.locator('[data-gallery-open]').first().click()
  await capture.locator('[data-gallery-enlarged]').waitFor({ timeout: 5_000 })
  const detailPath = await capture.locator('[data-gallery-detail="path"]').textContent()
  console.log(`populated/${theme}: enlarged path=${JSON.stringify(detailPath)}`)
  if (detailPath === null || !/^Images\/\d{4}-\d{2}-\d{2}_[0-9a-f]{8}\.png$/.test(detailPath)) {
    throw new Error(`the enlarged view does not name the Images-folder path: ${String(detailPath)}`)
  }
  await shoot('gallery-enlarged', theme)
  await capture.keyboard.press('Escape')
  if (await capture.locator('[data-gallery-enlarged]').count() !== 0) throw new Error('Escape did not close the enlarged view')

  // 1c. Archive the first tile through the REAL route: the file moves under
  // Images/Archive, the store appends `artefact/disposition`, the tile drops
  // into the archived fold; Keep brings it back.
  const first = await capture.locator('[data-gallery-open]').first().getAttribute('data-gallery-open')
  await capture.locator(`[data-gallery-tile="done"]:not([data-gallery-archived]) [data-gallery-verdict="archived"]`).first().click({ force: true })
  await capture.locator('[data-gallery-archived-fold="1"]').waitFor({ timeout: 5_000 })
  const archivedOnDisk = (await readdir(join(projectDir, 'Images', 'Archive'))).filter(name => name.startsWith(`${String(detailPath).slice('Images/'.length, -4)}`))
  console.log(`populated/${theme}: archived on disk ${JSON.stringify(archivedOnDisk)}`)
  if (archivedOnDisk.length !== 1) throw new Error('the archived artefact did not move under Images/Archive')
  const shownAfter = await capture.locator('[data-gallery-tile="done"]:not([data-gallery-archived])').count()
  if (shownAfter !== 3) throw new Error(`expected three shown tiles after archiving one, got ${String(shownAfter)}`)
  await capture.locator('[data-gallery-archived-fold]').click()
  await shoot('gallery-archived', theme)
  await capture.locator(`[data-gallery-tile="done"][data-gallery-archived] [data-gallery-verdict="kept"]`).first().click({ force: true })
  await capture.locator('[data-gallery-archived-fold]').waitFor({ state: 'detached', timeout: 5_000 })
  if ((await readdir(join(projectDir, 'Images', 'Archive'))).length !== 0) throw new Error('Keep did not move the file back out of Images/Archive')
  if (first === null || await capture.locator(`[data-gallery-open="${first}"]`).count() !== 1) throw new Error('the kept tile did not return to the grid')

  // 2. A generation in progress.
  await open(generating, theme)
  const running = await capture.locator('[data-gallery-tile="running"]').count()
  console.log(`generating/${theme}: ${String(running)} running tiles`)
  if (running !== 1) throw new Error(`expected one running tile, got ${String(running)}`)
  await shoot('gallery-generating', theme)

  // 3. The error row and its Retry.
  await open(failing, theme)
  const cause = await capture.locator('[data-gallery-cause]').first().textContent()
  const retries = await capture.locator('[data-gallery-retry]').count()
  console.log(`error/${theme}: retry=${String(retries)} cause=${JSON.stringify(cause)}`)
  if (retries !== 1) throw new Error('the failed row offers no Retry')
  if (cause === null || !cause.includes('402 payment required')) {
    throw new Error(`the provider cause is missing from the row: ${String(cause)}`)
  }
  await shoot('gallery-error', theme)

  // 4. The empty state.
  await open(empty, theme)
  if (await capture.locator('[data-gallery-empty]').count() !== 1) {
    throw new Error('the empty state is missing')
  }
  await shoot('gallery-empty', theme)

  // 5. One chat, three generations, two views. Images shows the image and
  // neither the clip nor the sound; Video shows the clip and neither the
  // others; the count control belongs to Images alone, and the Video composer
  // offers the duration the model needs.
  await open(media, theme, 'image')
  const imagesKind = await capture.locator('[data-gallery-root]').getAttribute('data-gallery-kind')
  const imagesShown = await capture.locator('[data-gallery-tile="done"]').count()
  const imagesVideo = await capture.locator('[data-gallery-video]').count()
  const imagesAudio = await capture.locator('[data-gallery-audio]').count()
  console.log(`media/${theme}/images: kind=${String(imagesKind)} tiles=${String(imagesShown)} video=${String(imagesVideo)} audio=${String(imagesAudio)}`)
  if (imagesKind !== 'image') throw new Error(`the Images grid reports kind ${String(imagesKind)}`)
  if (imagesShown !== 1) throw new Error(`Images shows ${String(imagesShown)} tiles; the chat generated one image`)
  if (imagesVideo !== 0 || imagesAudio !== 0) throw new Error('Images is showing another kind\'s artefact')
  if (await capture.locator('[data-gallery-aspect]').count() !== 1 || await capture.locator('[data-gallery-count]').count() !== 1) {
    throw new Error('the Images composer lost its controls')
  }
  await shoot('gallery-media-images', theme)

  await open(media, theme, 'video')
  const videoKind = await capture.locator('[data-gallery-root]').getAttribute('data-gallery-kind')
  const videoShown = await capture.locator('[data-gallery-tile="done"]').count()
  const players = await capture.locator('[data-gallery-video]').evaluateAll(nodes =>
    nodes.map(node => (node as HTMLVideoElement).currentSrc))
  const videoImages = await capture.locator('[data-gallery-image]').count()
  const videoAudio = await capture.locator('[data-gallery-audio]').count()
  console.log(`media/${theme}/video: kind=${String(videoKind)} tiles=${String(videoShown)} players=${JSON.stringify(players)} images=${String(videoImages)} audio=${String(videoAudio)}`)
  if (videoKind !== 'video') throw new Error(`the Video grid reports kind ${String(videoKind)}`)
  if (videoShown !== 1) throw new Error(`Video shows ${String(videoShown)} tiles; the chat generated one clip`)
  if (videoImages !== 0 || videoAudio !== 0) throw new Error('Video is showing another kind\'s artefact')
  if (players.length !== 1 || !players[0]!.includes('/idealize/artefacts/raw?id=')) {
    throw new Error(`the clip is not loading from the artefact raw route: ${JSON.stringify(players)}`)
  }
  // The count states images; a Video chat offers a duration in its place.
  if (await capture.locator('[data-gallery-count]').count() !== 0) {
    throw new Error('the image count followed the composer onto the Video view')
  }
  if (await capture.locator('[data-gen-settings-space="motion"] [data-gen-setting="duration"]').count() !== 1) {
    throw new Error('the Video composer offers no duration')
  }
  await shoot('gallery-media-video', theme)

  // The empty state names the kind, so a Video chat is never told it has no images.
  await open(empty, theme, 'video')
  const emptyVideo = await capture.locator('[data-gallery-empty]').textContent()
  console.log(`empty/${theme}/video: ${JSON.stringify(emptyVideo)}`)
  if (emptyVideo === null || !emptyVideo.includes('No video yet')) {
    throw new Error(`the Video empty state does not name its own kind: ${String(emptyVideo)}`)
  }
}

await browser.close()
await context.fiber.dispose()
await rm(root, { recursive: true, force: true })
if (errors.length > 0) {
  console.error('page errors:', errors)
  process.exit(1)
}
console.log(`wrote Gallery proofs to ${out}`)
