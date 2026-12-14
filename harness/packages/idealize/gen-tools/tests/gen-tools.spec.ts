/**
 * REAL-composition coverage: a test-only cordis.yml booted through the
 * vendored Loader mounts storage, sessions, workspaces, the tool registry,
 * settings, the generation seam, the artefact store, the fixture backend, and
 * the `@idealize/gen-tools/tools` plugin. Assertions observe the durable
 * artefact record, the bytes on disk, the session log (artefact/created,
 * generation/rerouted, artefact/failed), the BRN-09 unavailable path against
 * the shipped OpenRouter catalogue, and the media agent preset seeding. The
 * chat node the client folds from `artefact/created` is proved over the
 * assembled headless run's committed log in
 * `tests/artefact-chat-node.client.spec.ts`.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load } from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import z from '@deepseek-ai/schemastery'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import SessionStore from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import SettingsFile from '@deepseek-ai/dsh-settings-file'
import AgentPresets from '@deepseek-ai/dsh-agent-presets'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { GEN_TOOLS_NS, GenToolsSettings } from '../src/approved.ts'
import { CallId } from '@deepseek-ai/dsh-llm/brand'
import type { Session } from '@deepseek-ai/dsh-session'
import GenerationRuntime, { GENERATION_SCHEMA_VERSION, GenerationError, isGenerationError } from '@idealize/generate'
import type { GenAttachment, GenCatalogEntry, GenerationBackend, GenerationRequest, GenModelInfo } from '@idealize/generate'
import * as GenFixture from '@idealize/gen-fixture'
import { createImagesBackend } from '@idealize/services'
import ArtefactStore, { ArtefactId } from '@idealize/artefacts'
import { speaks } from '../src/sound-purpose.ts'
import * as GenToolsTools from '../src/tools.ts'
import { MEDIA_AGENTS, seedMediaAgents } from '../src/index.ts'
import { decodePng, encodePng } from '../src/keep-outside.ts'

const ACTIVITY_NS = settingsNamespace('idealize-activity-pills')

/** The activity section schema as the tests register it (activity-pills owns the real one). */
const sectionSchema = z.object({
  models: z.dict(z.object({
    provider: z.string().required(),
    model: z.string().required(),
  })).default({}),
})

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Boot the generation-tools composition through the real Loader over a temp root. */
async function loadComposition(options: { presets?: boolean } = {}): Promise<{ ctx: Context; projectDir: string; presetRoot: string }> {
  root = await mkdtemp(join(tmpdir(), 'idealize-gen-tools-'))
  const projectDir = join(root, 'project')
  const presetRoot = join(root, 'presets')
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
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-settings-file'",
    '  config:',
    `    path: ${JSON.stringify(join(root, 'settings.yaml'))}`,
    '    watch: false',
    ...options.presets === true ? [
      "- name: '@deepseek-ai/dsh-agent-presets'",
      '  config:',
      '    default: standard',
      '    includeUserRoot: false',
      '    roots:',
      `      - path: ${JSON.stringify(presetRoot)}`,
    ] : [],
    "- name: '@idealize/generate'",
    "- name: '@idealize/artefacts'",
    "- name: '@idealize/gen-fixture'",
    '  config:',
    '    models:',
    '      - id: fixture-still',
    '        artefact: image',
    '      - id: fixture-tone',
    '        artefact: audio',
    '      - id: fixture-noise',
    '        artefact: audio',
    "- name: '@idealize/gen-tools/tools'",
    '',
  ].join('\n'))

  context = new Context()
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
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-settings-file', SettingsFile],
    ['@deepseek-ai/dsh-agent-presets', AgentPresets],
    ['@idealize/generate', GenerationRuntime],
    ['@idealize/artefacts', ArtefactStore],
    ['@idealize/gen-fixture', GenFixture],
    ['@idealize/gen-tools/tools', GenToolsTools],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  return { ctx: context, projectDir, presetRoot }
}

/** Build the tool set over the booted composition and pick one tool by name. */
function toolNamed(ctx: Context, name: string, config: GenToolsTools.Config = {}): ToolDefinition {
  const tool = GenToolsTools.createGenerationTools(ctx, config).find(candidate => candidate.name === name)
  if (tool === undefined) throw new Error(`tool ${name} was not created`)
  return tool
}

/** A tool execution context bound to a session (the loop normally supplies it). */
function execFor(session: Session, callId = 'call-1'): never {
  return {
    agent: { session },
    callId: CallId(callId),
    signal: new AbortController().signal,
  } as never
}

interface ForegroundValue {
  kind: string
  provider: string
  model: string
  notice?: string
  check?: { guide: string; sheets: { attachmentId: string; mediaType: string }[] }
  artefacts: { id: string; mediaType: string; path: string; relPath: string; bytes: number; sha256: string }[]
}

describe('@idealize/gen-tools composition', () => {
  it('refuses a call over the caps, and holds the first use of a paid model until the person answers', async () => {
    const { ctx, projectDir } = await loadComposition()
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const tool = toolNamed(ctx, 'generate_image')
    await expect(tool.execute({ prompt: 'a fish', count: 1000 }, execFor(session))).rejects.toThrow(/at most 8/)

    ctx.settings.register(GEN_TOOLS_NS, GenToolsSettings, { base: { approved: {} } })
    const asked: { reason?: string }[] = []
    ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide('approval', {
      request: (request: { reason?: string }) => {
        asked.push(request)
        return Promise.resolve(asked.length === 1 ? 'rejected' : 'allowed-once')
      },
    })
    await expect(tool.execute({ prompt: 'a fish' }, execFor(session))).rejects.toThrow(/did not allow/)
    expect((await tool.execute({ prompt: 'a fish' }, execFor(session)) as ForegroundValue).artefacts).toHaveLength(1)
    await tool.execute({ prompt: 'a fish' }, execFor(session))
    expect(asked).toHaveLength(2)
    expect(asked[0]?.reason).toContain('fixture-still')
    expect(Object.keys((ctx.settings.get(GEN_TOOLS_NS) as { approved: Record<string, string> }).approved)).toHaveLength(1)
  })

  it('generate_image commits an artefact: durable record, bytes on disk, artefact/created', async () => {
    const { ctx, projectDir } = await loadComposition()
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const tool = toolNamed(ctx, 'generate_image')

    const value = await tool.execute({ prompt: 'a fish', aspect: '1:1' }, execFor(session)) as ForegroundValue
    expect(value.kind).toBe('foreground')
    expect(value.provider).toBe('fixture')
    expect(value.model).toBe('fixture-still')
    expect(value.notice).toBeUndefined()
    expect(value.artefacts).toHaveLength(1)
    const [artefact] = value.artefacts
    if (artefact === undefined) throw new Error('no artefact reported')
    expect(artefact.mediaType).toBe('image/png')

    const record = ctx.artefacts.get(ArtefactId(artefact.id))
    expect(record).toBeDefined()
    expect(record?.settings).toEqual({ prompt: 'a fish', aspect: '1:1' })
    expect(record?.sourceTask.toolName).toBe('generate_image')
    expect(String(record?.sourceTask.callId)).toBe('call-1')

    const stored = await readFile(artefact.path)
    expect(stored.byteLength).toBe(artefact.bytes)
    expect(createHash('sha256').update(stored).digest('hex')).toBe(artefact.sha256)
    expect(artefact.relPath).toMatch(/^Images\/\d{4}-\d{2}-\d{2}_[0-9a-f]{8}\.png$/)

    const event = session.events.find(candidate => candidate.type === 'artefact/created')
    expect(event?.ignorable).toBe(true)
    if (event?.type !== 'artefact/created') throw new Error('no artefact/created event')

    // Model-visible ⟺ logged: the whole record travels in the event, so the
    // chat node the client folds from it (proved over this same assembled log
    // in tests/artefact-chat-node.client.spec.ts) needs nothing else.
    expect(event.data.record).toEqual(record)
  })

  it('runs on the model picked in this chat over the default, and lets nothing move it', async () => {
    const { ctx, projectDir } = await loadComposition()
    const ran: string[] = []
    for (const id of ['plain', 'chosen', 'rated']) {
      ctx.generation.register({
        id,
        describe: () => [],
        models: () => [{ id: 'still', name: id, artefact: 'image', inputModalities: ['text'], outputMediaTypes: ['image/png'] }],
        generate: (request: { model: { backend: string } }) => {
          ran.push(request.model.backend)
          return Promise.resolve({ schemaVersion: GENERATION_SCHEMA_VERSION, backend: id, model: 'still', outputs: [{ mediaType: 'image/png', data: 'AAAA' }] })
        },
      } as never)
    }
    ctx.settings.register(ACTIVITY_NS, sectionSchema, { base: { models: { images: { provider: 'plain', model: 'still' } } } })
    // The router's part: it would move every picture to the model the person rated highest.
    ctx.on('generation/choose-model', choice => Promise.resolve(choice.candidates.find(entry => entry.backend === 'rated')!))
    const make = async (session: ReturnType<typeof ctx.sessions.create>, call: string): Promise<void> => {
      await toolNamed(ctx, 'generate_image').execute({ prompt: 'a fish' }, execFor(session, call))
    }
    const mine = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const other = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    mine.append('generation/model-pick', { slot: 'images', scope: 'chat', model: { backend: 'chosen', model: 'still' } }, { ignorable: true })
    await make(mine, 'call-mine')
    await make(other, 'call-other')
    mine.append('generation/model-pick', { slot: 'images', scope: 'default', model: null }, { ignorable: true })
    await make(mine, 'call-back')
    expect(ran).toEqual(['chosen', 'rated', 'rated'])
  })

  it('routes around an unavailable stored model and honours a compatible one', async () => {
    const { ctx, projectDir } = await loadComposition()
    ctx.settings.register(ACTIVITY_NS, sectionSchema, {
      base: {
        models: {
          images: { provider: 'fixture', model: 'gone-model' },
          sound: { provider: 'fixture', model: 'fixture-noise' },
        },
      },
    })
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })

    // Stored image model is not in the catalogue: first compatible + notice.
    const image = await toolNamed(ctx, 'generate_image')
      .execute({ prompt: 'a fish' }, execFor(session, 'call-img')) as ForegroundValue
    expect(image.model).toBe('fixture-still')
    expect(image.notice).toContain('gone-model')
    expect(image.notice).toContain('fixture/fixture-still')
    const rerouted = session.events.find(candidate => candidate.type === 'generation/rerouted')
    expect(rerouted?.ignorable).toBe(true)
    expect(rerouted?.data).toMatchObject({
      presetId: 'images',
      stored: { backend: 'fixture', model: 'gone-model' },
      used: { backend: 'fixture', model: 'fixture-still' },
    })

    // Stored audio model is compatible: honoured, no notice, no reroute event.
    const audio = await toolNamed(ctx, 'generate_audio')
      .execute({ prompt: 'a hum' }, execFor(session, 'call-audio')) as ForegroundValue
    expect(audio.model).toBe('fixture-noise')
    expect(audio.notice).toBeUndefined()
    const audioReroutes = session.events.filter(candidate =>
      candidate.type === 'generation/rerouted' && (candidate.data as { presetId: string }).presetId === 'sound')
    expect(audioReroutes).toHaveLength(0)
  })

  it('passes over a model that starts from a picture when the call carries none, and swaps one chosen for it', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: string[] = []
    const backend = (id: string, model: string, requiredInputs?: readonly ('image')[]): GenerationBackend => ({
      id,
      describe: () => [],
      models: () => [{
        id: model, name: model === 'animate' ? 'Animate' : model, artefact: 'video', inputModalities: ['text', 'image'], outputMediaTypes: ['video/mp4'],
        ...requiredInputs === undefined ? {} : { requiredInputs },
      }],
      generate: (request) => {
        seen.push(`${id}/${request.model.model}:${String(request.attachments?.length ?? 0)}`)
        return Promise.resolve({
          schemaVersion: GENERATION_SCHEMA_VERSION, backend: id, model, artefact: 'video',
          outputs: [{ mediaType: 'video/mp4', data: Buffer.from('MP4').toString('base64') }], timestamp: 1,
        })
      },
    })
    // The picture-only model registers first, so it heads the catalogue.
    ctx.generation.register(backend('pic', 'animate', ['image']))
    ctx.generation.register(backend('txt', 'clip'))
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const video = toolNamed(ctx, 'generate_video')

    // No reference: the first model that runs on a prompt alone serves.
    const plain = await video.execute({ prompt: 'a kite' }, execFor(session, 'call-plain')) as ForegroundValue
    expect(plain.model).toBe('clip')

    // With a reference, the picture-only model is runnable and heads the list.
    const still = await toolNamed(ctx, 'generate_image').execute({ prompt: 'a kite' }, execFor(session, 'call-still')) as ForegroundValue
    const moved = await video.execute({ prompt: 'it flies', reference_image: still.artefacts[0]!.id }, execFor(session, 'call-moved')) as ForegroundValue
    expect(moved.model).toBe('animate')

    // Chosen under Brains but called without a picture: swapped, and the card says why.
    ctx.settings.register(ACTIVITY_NS, sectionSchema, { base: { models: { motion: { provider: 'pic', model: 'animate' } } } })
    const swapped = await video.execute({ prompt: 'a kite' }, execFor(session, 'call-swapped')) as ForegroundValue
    expect(swapped.model).toBe('clip')
    expect(swapped.notice).toBe('Animate needs a starting picture, and this has none. Changed to clip, which starts from a prompt.')
    const moved2 = session.events.filter(event => event.type === 'generation/rerouted').at(-1)?.data as { callId?: string; reason?: string }
    expect(moved2.callId).toBe('call-swapped')
    expect(seen).toEqual(['txt/clip:0', 'pic/animate:1', 'txt/clip:0'])
  })

  it('sends a picture edit to the family\'s edit model, past the ones that do a single operation', async () => {
    const entry = (id: string, backend = 'fal'): GenCatalogEntry => ({
      backend, model: { id, name: id, artefact: 'image', inputModalities: ['text', 'image'], outputMediaTypes: ['image/png'] },
    })
    const closest = (failed: GenCatalogEntry, pool: GenCatalogEntry[]): string | undefined =>
      GenToolsTools.closestModel(failed, pool)?.model.id
    // fal's own order on 14 Dec 2026: the cut-out endpoint heads the family.
    const family = ['segment', 'layer-decomposition', 'dense-perception', 'upsample', 'edit', 'svg-layering'].map(one => entry(`google/nano-banana-3/${one}`))
    const older = entry('google/nano-banana-2.1/edit')
    const elsewhere = entry('fal-ai/flux/dev/image-to-image')
    expect(closest(entry('google/nano-banana-3'), [older, elsewhere, ...family])).toBe('google/nano-banana-3/edit')
    expect(closest(entry('fal-ai/flux/dev'), [older, ...family, elsewhere])).toBe('fal-ai/flux/dev/image-to-image')
    // The edit model itself refused: its older sibling edits too, and a cut-out tool does not.
    const left = family.filter(one => !one.model.id.endsWith('/edit'))
    expect(closest(entry('google/nano-banana-3/edit'), [...left, elsewhere, older])).toBe('google/nano-banana-2.1/edit')
    // Only single operations are left: the nearest still answers.
    expect(closest(entry('google/nano-banana-3'), left)).toBe('google/nano-banana-3/segment')
    expect(closest(entry('x'), [])).toBeUndefined()
    expect(GenToolsTools.editRank('google/gemini-3-pro-image')).toBe(1)
    expect(GenToolsTools.editRank('layerwise/model')).toBe(1)

    // Through the tool: Nano Banana 3 chosen, a picture given. With no choice, the cut-out heads the list and is passed over.
    const { ctx, projectDir } = await loadComposition()
    const ran: string[] = []
    const fal = (models: GenModelInfo[]): GenerationBackend => ({
      id: 'fal', describe: () => [], models: () => models,
      generate: (request) => {
        ran.push(request.model.model)
        return Promise.resolve({
          schemaVersion: GENERATION_SCHEMA_VERSION, backend: 'fal', model: request.model.model, artefact: 'image',
          outputs: [{ mediaType: 'image/png', data: Buffer.from('PNG').toString('base64') }], timestamp: 1,
        })
      },
    })
    const prompt: GenModelInfo = { ...entry('google/nano-banana-3').model, name: 'Nano Banana 3', inputModalities: ['text'] }
    ctx.generation.register(fal([prompt, ...family.map(one => ({ ...one.model, requiredInputs: ['image'] as const }))]))
    await mkdir(join(projectDir, 'Images'), { recursive: true })
    await writeFile(join(projectDir, 'Images', 'wall.png'), Buffer.from('PNG'))
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const image = toolNamed(ctx, 'generate_image')
    ctx.settings.register(ACTIVITY_NS, sectionSchema, { base: { models: { images: { provider: 'fal', model: 'google/nano-banana-3' } } } })
    await image.execute({ prompt: 'make it dusk', reference_image: 'Images/wall.png' }, execFor(session, 'call-edit'))
    expect(ran).toEqual(['google/nano-banana-3/edit'])
  })

  it('hands a refused task to the next model and stays silent about nothing', async () => {
    const { ctx, projectDir } = await loadComposition()
    const backend = (id: string, fails?: string): GenerationBackend => ({
      id,
      describe: () => [],
      models: () => [{ id: `${id}-model`, name: id, artefact: 'video', inputModalities: ['text'], outputMediaTypes: ['video/mp4'] }],
      generate: () => fails !== undefined
        ? Promise.reject(new GenerationError('refused (422): resolution', fails as never, { status: 422 }))
        : Promise.resolve({
          schemaVersion: GENERATION_SCHEMA_VERSION, backend: id, model: `${id}-model`, artefact: 'video',
          outputs: [{ mediaType: 'video/mp4', data: Buffer.from('MP4').toString('base64') }], timestamp: 1,
        }),
    })
    ctx.generation.register(backend('first', 'INVALID_REQUEST'))
    ctx.generation.register(backend('second'))
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const done = await toolNamed(ctx, 'generate_video').execute({ prompt: 'a kite' }, execFor(session, 'call-moves')) as ForegroundValue
    expect(done.provider).toBe('second')
    expect(done.notice).toBe('first cannot take this request. Changed to second.')
    expect(session.events.some(event => event.type === 'artefact/failed')).toBe(false)
  })

  it('never sends music or sound effects to a model that reads its prompt aloud', async () => {
    const { ctx, projectDir } = await loadComposition()
    const calls: string[] = []
    const backend = (id: string, model: string, name: string, fails = false): GenerationBackend => ({
      id,
      describe: () => [],
      models: () => [{ id: model, name, artefact: 'audio', inputModalities: ['text'], outputMediaTypes: ['audio/mpeg'] }],
      generate: () => {
        calls.push(id)
        return fails
          ? Promise.reject(new GenerationError('refused (422): prompt too long', 'INVALID_REQUEST', { status: 422 }))
          : Promise.resolve({
            schemaVersion: GENERATION_SCHEMA_VERSION, backend: id, model, artefact: 'audio',
            outputs: [{ mediaType: 'audio/mpeg', data: Buffer.from('MP3').toString('base64') }], timestamp: 1,
          })
      },
    })
    ctx.generation.register(backend('voice', 'fal-ai/elevenlabs/tts/eleven-v3', 'Elevenlabs Tts Eleven V3'))
    ctx.generation.register(backend('band', 'minimax/music-3', 'MiniMax Music 3', true))
    ctx.settings.register(ACTIVITY_NS, sectionSchema, { base: { models: { sound: { provider: 'band', model: 'minimax/music-3' } } } })
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const audio = toolNamed(ctx, 'generate_audio')

    // The refused music model hands on to another sound model, and the refusal is kept.
    const track = await audio.execute({ prompt: 'a synth cue, no speech', kind: 'music' }, execFor(session, 'call-track')) as ForegroundValue
    expect(track.provider).not.toBe('voice')
    expect(calls).toEqual(['band'])
    const moved = session.events.filter(event => event.type === 'generation/rerouted').at(-1)?.data as { cause?: string }
    expect(moved.cause).toContain('prompt too long')

    // A call that names no kind follows the person's choice, a music model.
    await audio.execute({ prompt: 'a door creaks' }, execFor(session, 'call-plain'))
    expect(calls).not.toContain('voice')

    // Speech goes to the speech model, and the card says why the chosen model was passed over.
    const line = await audio.execute({ prompt: 'Welcome aboard.', kind: 'speech' }, execFor(session, 'call-line')) as ForegroundValue
    expect(line.provider).toBe('voice')
    expect(line.notice).toBe('MiniMax Music 3 does not make speech. Changed to Elevenlabs Tts Eleven V3 for this speech.')
  })

  it('tells speech models from music and sound-effect models by what the catalogue says', () => {
    const row = (id: string, tags: string[] = [], description = '') => ({ id, name: id, tags, description })
    for (const one of [
      row('fal-ai/elevenlabs/tts/eleven-v3', ['audio']), row('fal-ai/gemini-tts'), row('fal-ai/kokoro/british-english', ['speech']),
      row('fal-ai/elevenlabs/text-to-dialogue/eleven-v3', ['audio']), row('fal-ai/csm-1b', ['conversational', 'text to speech']),
      row('fal-ai/zonos', ['voice cloning']), row('mureka/api/generate/podcast'), row('bytedance/seed-tts/v3'),
    ]) expect(speaks(one), one.id).toBe(true)
    for (const one of [
      row('minimax/music-3', ['sfx', 'audio', 'effects']), row('google/lyria-3.5', ['music', 'text-to-music', 'speech']),
      row('fal-ai/stable-audio', ['music']), row('fal-ai/elevenlabs/sound-effects/v2', ['sound']), row('mirelo-ai/sfx1.6/text-to-audio'),
      row('fal-ai/ace-step', ['text-to-music']), row('fal-ai/lyria3/pro', ['audio', 'sfx'], 'Lyria 3 Pro is the latest music model from Google'),
      row('bytedance/seed-audio-1.0'),
    ]) expect(speaks(one), one.id).toBe(false)
  })

  it('leaves a timeout on its model, because the provider may have charged for it', async () => {
    const { ctx, projectDir } = await loadComposition()
    const calls: string[] = []
    const backend = (id: string): GenerationBackend => ({
      id,
      describe: () => [],
      models: () => [{ id: `${id}-model`, name: id, artefact: 'video', inputModalities: ['text'], outputMediaTypes: ['video/mp4'] }],
      generate: () => {
        calls.push(id)
        return Promise.reject(new GenerationError('took too long', 'TIMEOUT'))
      },
    })
    ctx.generation.register(backend('first'))
    ctx.generation.register(backend('second'))
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    await expect(toolNamed(ctx, 'generate_video').execute({ prompt: 'a kite' }, execFor(session, 'call-slow'))).rejects.toThrow('took too long')
    expect(calls).toEqual(['first'])
  })

  it('generate_audio advertises lyrics and carries them into the generation settings', async () => {
    const { ctx, projectDir } = await loadComposition()
    const tool = toolNamed(ctx, 'generate_audio')
    const parameters = tool.parameters as { properties: Record<string, { type: string; description: string }>; required?: string[] }
    expect(parameters.properties['lyrics']).toEqual({
      type: 'string',
      description: 'Lyrics to sing, for music models that take them; structure tags such as [verse] and [chorus] are allowed. Leave it out for instrumental audio.',
    })
    expect(parameters.required ?? []).not.toContain('lyrics')
    expect(Object.keys(parameters.properties)).toEqual(['prompt', 'kind', 'duration_s', 'lyrics', 'options', 'run_in_background'])

    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const value = await tool.execute({ prompt: 'a sea shanty', lyrics: '[verse] salt on the wind' }, execFor(session)) as ForegroundValue
    const [artefact] = value.artefacts
    if (artefact === undefined) throw new Error('no artefact reported')
    expect(ctx.artefacts.get(ArtefactId(artefact.id))?.settings).toEqual({ prompt: 'a sea shanty', lyrics: '[verse] salt on the wind' })

    // Left out, the setting is absent rather than empty, so the adapter's default can apply.
    const plain = await tool.execute({ prompt: 'a hum' }, execFor(session, 'call-2')) as ForegroundValue
    const [hum] = plain.artefacts
    if (hum === undefined) throw new Error('no artefact reported')
    expect(ctx.artefacts.get(ArtefactId(hum.id))?.settings).toEqual({ prompt: 'a hum' })
  })

  it('every tool takes options by the model\'s own input names and carries them into the settings under a named parameter', async () => {
    const { ctx, projectDir } = await loadComposition()
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    for (const name of ['generate_image', 'generate_video', 'generate_audio']) {
      const tool = toolNamed(ctx, name)
      const parameters = tool.parameters as {
        properties: Record<string, { type: string; additionalProperties?: boolean; description: string }>
      }
      expect(parameters.properties['options']).toMatchObject({ type: 'object', additionalProperties: true })
      expect(parameters.properties['options']!.description).toContain('resolution "1080p"')
      expect(tool.description).toContain('[aspect 16:9, duration 8, resolution 1080p, generate_audio false]')
      expect(tool.description).toContain('a numeric value as a number and `true`/`false` as a boolean')
      expect(tool.description).toContain('`options.name`')
    }
    const image = toolNamed(ctx, 'generate_image')
    expect(image.description).toContain('`[N images]` tag maps to `count`')
    expect((image.parameters as { properties: Record<string, { type: string }> }).properties['count']).toMatchObject({ type: 'integer' })
    expect(toolNamed(ctx, 'generate_video').description).not.toContain('[N images]')

    const value = await image.execute(
      { prompt: 'a fish', aspect: '16:9', count: 2, options: { resolution: '1080p', duration: 8, camera_fixed: true, aspect: 'ignored' } },
      execFor(session),
    ) as ForegroundValue
    const [artefact] = value.artefacts
    if (artefact === undefined) throw new Error('no artefact reported')
    expect(ctx.artefacts.get(ArtefactId(artefact.id))?.settings).toEqual({
      prompt: 'a fish', aspect: '16:9', count: 2, resolution: '1080p', duration: 8, camera_fixed: true,
    })

    // A nested option is refused at the model boundary, before any generation.
    await expect(image.execute({ prompt: 'a fish', options: { size: { w: 1 } } }, execFor(session, 'call-bad')))
      .rejects.toThrow('generate_image: options.size must be a string, number or boolean')
    expect(GenToolsTools.scalarOptions('generate_video', undefined)).toEqual({})
  })

  it('attaches a reference image by artefact id or project path, refusing a path outside the project', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    const capture: GenerationBackend = {
      id: 'capture',
      describe: () => [],
      models: () => [{
        id: 'capture-clip', name: 'capture-clip', artefact: 'video', inputModalities: ['text', 'image'], outputMediaTypes: ['video/mp4'],
      }],
      generate: (request) => {
        seen.push(request)
        return Promise.resolve({
          schemaVersion: GENERATION_SCHEMA_VERSION, backend: 'capture', model: 'capture-clip', artefact: 'video',
          outputs: [{ mediaType: 'video/mp4', data: Buffer.from('MP4').toString('base64') }], timestamp: 1,
        })
      },
    }
    ctx.generation.register(capture)
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const video = toolNamed(ctx, 'generate_video')
    const parameters = video.parameters as { properties: Record<string, { type: string; description: string }> }
    expect(parameters.properties['reference_image']?.description).toContain('an artefact id from a previous generation')
    expect(parameters.properties['reference_image']?.description).toContain('a path under the project')
    expect((toolNamed(ctx, 'generate_image').parameters as { properties: Record<string, unknown> }).properties['reference_image']).toBeDefined()
    expect((toolNamed(ctx, 'generate_audio').parameters as { properties: Record<string, unknown> }).properties['reference_image']).toBeUndefined()

    // An image another chat made: its id resolves through the artefact store.
    const still = await toolNamed(ctx, 'generate_image').execute({ prompt: 'a fish' }, execFor(session, 'call-still')) as ForegroundValue
    const stillId = still.artefacts[0]!.id
    const stillBytes = await readFile(still.artefacts[0]!.path)
    const byId = await video.execute({ prompt: 'the fish swims', reference_image: stillId }, execFor(session, 'call-by-id')) as ForegroundValue
    expect(seen).toHaveLength(1)
    expect(seen[0]!.attachments).toEqual([{ mediaType: 'image/png', data: stillBytes.toString('base64') }])
    // The provider sees no reference setting; the record keeps it.
    expect(seen[0]!.settings).toEqual({ prompt: 'the fish swims' })
    expect(ctx.artefacts.get(ArtefactId(byId.artefacts[0]!.id))?.settings).toEqual({ prompt: 'the fish swims', reference_image: stillId })

    // A file dropped into the project, by its relative path.
    await mkdir(join(projectDir, 'Images'), { recursive: true })
    await writeFile(join(projectDir, 'Images', 'sketch.JPG'), Buffer.from('JPEGBYTES'))
    await video.execute({ prompt: 'the sketch moves', reference_image: 'Images/sketch.JPG' }, execFor(session, 'call-by-path'))
    expect(seen[1]!.attachments).toEqual([{ mediaType: 'image/jpeg', data: Buffer.from('JPEGBYTES').toString('base64') }])
    // Or its absolute path, still inside the project.
    await video.execute({ prompt: 'again', reference_image: join(projectDir, 'Images', 'sketch.JPG') }, execFor(session, 'call-by-abs'))
    expect(seen[2]!.attachments?.[0]?.mediaType).toBe('image/jpeg')
    // An empty reference is no reference.
    await video.execute({ prompt: 'plain', reference_image: '' }, execFor(session, 'call-empty'))
    expect(seen[3]!.attachments).toBeUndefined()

    // Refused before any generation: a path leaving the project, a missing file, a non-image, a non-image artefact.
    await expect(video.execute({ prompt: 'x', reference_image: '../outside.png' }, execFor(session, 'call-out')))
      .rejects.toThrow('reference_image must be "attached", an artefact id or a path inside the project')
    await expect(video.execute({ prompt: 'x', reference_image: '/etc/hosts.png' }, execFor(session, 'call-abs-out')))
      .rejects.toThrow('inside the project')
    await expect(video.execute({ prompt: 'x', reference_image: '.' }, execFor(session, 'call-dot')))
      .rejects.toThrow('inside the project')
    await expect(video.execute({ prompt: 'x', reference_image: 'Images/missing.png' }, execFor(session, 'call-missing')))
      .rejects.toThrow('could not be read')
    await expect(video.execute({ prompt: 'x', reference_image: 'Images/notes.txt' }, execFor(session, 'call-txt')))
      .rejects.toThrow('is not a png, jpeg, webp or gif file')
    const sound = await toolNamed(ctx, 'generate_audio').execute({ prompt: 'a hum' }, execFor(session, 'call-hum')) as ForegroundValue
    await expect(video.execute({ prompt: 'x', reference_image: sound.artefacts[0]!.id }, execFor(session, 'call-audio-ref')))
      .rejects.toThrow('not an image')
    expect(seen).toHaveLength(4)

    // The picture renamed by hand: its id still reaches it, and so does the path it had before.
    const before = still.artefacts[0]!.path
    await rename(before, join(before, '..', 'db2bg.png'))
    await video.execute({ prompt: 'by old path', reference_image: still.artefacts[0]!.relPath }, execFor(session, 'call-old-path'))
    await video.execute({ prompt: 'by id', reference_image: stillId }, execFor(session, 'call-renamed'))
    expect(seen.slice(4).map(one => one.attachments?.[0]?.data)).toEqual([stillBytes.toString('base64'), stillBytes.toString('base64')])
    await rm(join(before, '..', 'db2bg.png'))
    await expect(video.execute({ prompt: 'x', reference_image: stillId }, execFor(session, 'call-deleted')))
      .rejects.toThrow('Images/db2bg.png is gone')
  })

  it('keeps a marked picture\'s change inside its areas, and stores the merged picture', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    let refuse = false
    const editor: GenerationBackend = {
      id: 'editor',
      describe: () => [],
      models: () => [{
        id: 'editor-still', name: 'editor-still', artefact: 'image', inputModalities: ['text', 'image'], requiredInputs: ['image'], outputMediaTypes: ['image/jpeg'],
      }],
      generate: (request) => {
        seen.push(request)
        return Promise.resolve({
          schemaVersion: GENERATION_SCHEMA_VERSION, backend: 'editor', model: 'editor-still', artefact: 'image',
          outputs: [{ mediaType: 'image/jpeg', data: Buffer.from('REMADE').toString('base64') }], timestamp: 1,
        })
      },
    }
    ctx.generation.register(editor)
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const still = await toolNamed(ctx, 'generate_image').execute({ prompt: 'a card' }, execFor(session, 'call-still')) as ForegroundValue
    const stillId = still.artefacts[0]!.id
    const runs: (readonly string[])[] = []
    let skipped = false
    let program: string | undefined = '/opt/tools/ffmpeg'
    const image = GenToolsTools.createGenerationTools(ctx, {}, {
      findFfmpeg: () => Promise.resolve(program),
      describe: () => Promise.resolve('  Stream #0:0: Video: png, rgb24(pc), 400x200 [SAR 1:1 DAR 2:1]'),
      run: async (_program, args) => {
        if (refuse) throw new Error('Invalid data found when processing input')
        runs.push(args)
        // Stands in for ffmpeg: the original is grey and the model re-made everything red.
        const pixels = (value: number): Buffer => encodePng({
          width: 4,
          height: 2,
          data: Uint8Array.from({ length: 32 }, (_unused, index) => index % 4 === 3 ? 255 : index % 4 === 0 ? value : 100),
        })
        for (const file of args.filter(arg => arg.endsWith('.png') && arg.includes('-'))) await writeFile(file, pixels(file.includes('remade-') && !skipped ? 250 : 100))
      },
    }).find(tool => tool.name === 'generate_image')!
    const parameters = image.parameters as { properties: Record<string, { description: string }> }
    expect(parameters.properties['change_only']?.description).toContain('Each area is a pointer, not a boundary')
    expect(image.description).toContain('[notes reference_image ID, change_only X Y W H; X Y W H]')
    expect((toolNamed(ctx, 'generate_video').parameters as { properties: Record<string, unknown> }).properties['change_only']).toBeUndefined()

    const areas = [{ x: 0.1, y: 0.2, w: 0.3, h: 0.4 }]
    const value = await image.execute({ prompt: 'remove the button, top left', reference_image: stillId, change_only: areas }, execFor(session, 'call-notes')) as ForegroundValue
    // The model re-made the whole picture from the original; the stored result is the merge.
    expect(seen).toHaveLength(1)
    expect(seen[0]!.attachments).toHaveLength(1)
    expect(seen[0]!.settings).toEqual({ prompt: 'remove the button, top left' })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.join(' ')).toContain('[1:v]scale=400:200:flags=lanczos,format=rgba,split[r][r2]')
    expect(value.artefacts[0]!.mediaType).toBe('image/png')
    const stored = decodePng(await readFile(value.artefacts[0]!.path))
    expect([stored.width, stored.height, stored.data[0]]).toEqual([4, 2, 250])
    expect(ctx.artefacts.get(ArtefactId(value.artefacts[0]!.id))?.settings).toEqual({ prompt: 'remove the button, top left', reference_image: stillId, change_only: areas })
    expect(value.notice ?? '').not.toContain('no visible change')

    // The model returned the picture as it was: the result says the note was not made.
    skipped = true
    const undone = await image.execute({ prompt: 'add a robot', reference_image: stillId, change_only: areas }, execFor(session, 'call-skipped')) as ForegroundValue
    expect(undone.notice).toContain('Area 1 of 1 came back with no visible change')
    skipped = false
    // This chat's model is not known to see pictures, so no sheet was made for it.
    expect(value.check).toBeUndefined()
    type Block = { type: string; text?: string; attachment?: unknown }
    const render = (a: unknown, v: unknown): Block[] => (image.output as { render(a: unknown, v: unknown): Block[] }).render(a, v)
    expect(render({}, value)).toHaveLength(1)

    // A model that sees pictures is handed the result beside the original, and told to check each note and mend a missed one.
    let sees = true
    const savedSheets: { mediaType: string; name: string; bytes: number }[] = []
    let full = false
    const provide = (name: string, service: unknown): void => {
      ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide(name, service)
    }
    provide('llm', { resolveModelInfo: () => Promise.resolve({ inputModalities: sees ? ['text', 'image'] : ['text'] }) })
    provide('attachments', {
      saveImage: (input: { data: Uint8Array; mediaType: string; name: string }) => {
        if (full) return Promise.reject(new Error('disk full'))
        savedSheets.push({ mediaType: input.mediaType, name: input.name, bytes: input.data.byteLength })
        return Promise.resolve({ attachmentId: `sheet-${String(savedSheets.length)}`, mediaType: input.mediaType, bytes: input.data.byteLength, width: 664, height: 200, extra: 'dropped' })
      },
    })
    const seeing = (callId: string): never => ({ ...(execFor(session, callId) as object), agent: { session, options: { provider: 'p', model: 'm' } } }) as never
    const checked = await image.execute({ prompt: 'add a robot', reference_image: stillId, change_only: areas }, seeing('call-checked')) as ForegroundValue
    expect(savedSheets).toEqual([{ mediaType: 'image/png', name: 'notes-check.png', bytes: savedSheets[0]!.bytes }])
    expect(checked.check?.sheets).toEqual([{ attachmentId: 'sheet-1', mediaType: 'image/png', bytes: savedSheets[0]!.bytes, width: 664, height: 200 }])
    expect(checked.check?.guide).toContain('one row for the marked area')
    const blocks = render({}, checked)
    expect(blocks.map(block => block.type)).toEqual(['text', 'image'])
    expect(blocks[0]!.text).toContain('Never report a note as made unless its row shows it')
    expect(blocks[1]!.attachment).toEqual(checked.check?.sheets[0])
    // A model that takes no pictures, and a sheet that cannot be stored, leave the result without one.
    sees = false
    expect((await image.execute({ prompt: 'x', reference_image: stillId, change_only: areas }, seeing('call-blind')) as ForegroundValue).check).toBeUndefined()
    sees = true
    full = true
    expect((await image.execute({ prompt: 'x', reference_image: stillId, change_only: areas }, seeing('call-full')) as ForegroundValue).check).toBeUndefined()
    // A picture made with no marks has nothing to check.
    expect((await toolNamed(ctx, 'generate_image').execute({ prompt: 'a card' }, seeing('call-plain')) as ForegroundValue).check).toBeUndefined()

    // Refused before anything is paid for: no picture to keep, no areas worth the name, no program to merge with.
    await expect(image.execute({ prompt: 'x', change_only: areas }, execFor(session, 'call-no-ref')))
      .rejects.toThrow('change_only marks areas of a picture, so it needs reference_image')
    await expect(image.execute({ prompt: 'x', reference_image: stillId, change_only: [] }, execFor(session, 'call-empty-areas')))
      .rejects.toThrow('change_only must list 1 to 16 areas')
    program = undefined
    await expect(image.execute({ prompt: 'x', reference_image: stillId, change_only: areas }, execFor(session, 'call-no-ffmpeg')))
      .rejects.toThrow('needs the ffmpeg program, and this computer has none')
    expect(seen).toHaveLength(5)

    // A merge that fails fails the task with its cause, as a generation that fails does.
    program = '/opt/tools/ffmpeg'
    refuse = true
    await expect(image.execute({ prompt: 'x', reference_image: stillId, change_only: areas }, execFor(session, 'call-bad-merge')))
      .rejects.toThrow('Invalid data found when processing input')
    const failed = session.events.findLast(event => event.type === 'artefact/failed')
    expect(failed?.type === 'artefact/failed' && failed.data.error).toBe('Invalid data found when processing input')
  })

  it('reads a picture the person attached in the chat when the reference says "attached"', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    ctx.generation.register({
      id: 'capture',
      describe: () => [],
      models: () => [{ id: 'capture-clip', name: 'capture-clip', artefact: 'video', inputModalities: ['text', 'image'], outputMediaTypes: ['video/mp4'] }],
      generate: (request) => {
        seen.push(request)
        return Promise.resolve({
          schemaVersion: GENERATION_SCHEMA_VERSION, backend: 'capture', model: 'capture-clip', artefact: 'video',
          outputs: [{ mediaType: 'video/mp4', data: Buffer.from('MP4').toString('base64') }], timestamp: 1,
        })
      },
    })
    const stored = new Map([['att-1', 'FIRST'], ['att-2', 'SECOND']])
    ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide('attachments', {
      readImage: (ref: { attachmentId: string; mediaType: string }) =>
        Promise.resolve({ ref, data: new Uint8Array(Buffer.from(stored.get(ref.attachmentId) ?? '')) }),
    })
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const video = toolNamed(ctx, 'generate_video')
    expect((video.parameters as { properties: Record<string, { description: string }> }).properties['reference_image']?.description)
      .toContain('"attached" for the picture the person attached')

    // Nothing attached yet: refused, and the words say so.
    await expect(video.execute({ prompt: 'x', reference_image: 'attached' }, execFor(session, 'call-none')))
      .rejects.toThrow('nobody has attached one in this chat')

    const picture = (id: string): unknown => ({ type: 'image', attachment: { attachmentId: id, mediaType: 'image/jpeg', bytes: 5, width: 1, height: 1 } })
    session.append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'animate these' }, picture('att-1'), picture('att-2')] } as never, { surfaceOp: 'append' })
    await video.execute({ prompt: 'it moves', reference_image: 'attached' }, execFor(session, 'call-first'))
    expect(seen[0]!.attachments).toEqual([{ mediaType: 'image/jpeg', data: Buffer.from('FIRST').toString('base64') }])
    await video.execute({ prompt: 'it moves', reference_image: 'attached:2' }, execFor(session, 'call-second'))
    expect(seen[1]!.attachments).toEqual([{ mediaType: 'image/jpeg', data: Buffer.from('SECOND').toString('base64') }])
    await expect(video.execute({ prompt: 'x', reference_image: 'attached:3' }, execFor(session, 'call-third')))
      .rejects.toThrow('asks for picture 3, and the latest message with pictures has 2')
  })

  it('moves a picture call off a model that cannot take one, and skips a service with no key', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: string[] = []
    const backend = (id: string, model: string, inputs: readonly ('text' | 'image')[], keyed = true): GenerationBackend => ({
      id,
      describe: () => [{ artefact: 'video', availability: keyed ? 'available' : 'no-credential' }] as never,
      ...keyed ? {} : { credential: { label: id } as never },
      models: () => [{ id: model, name: model, artefact: 'video', inputModalities: inputs, outputMediaTypes: ['video/mp4'] }],
      generate: (request) => {
        seen.push(`${id}/${request.model.model}:${String(request.attachments?.length ?? 0)}`)
        return Promise.resolve({
          schemaVersion: GENERATION_SCHEMA_VERSION, backend: id, model, artefact: 'video',
          outputs: [{ mediaType: 'video/mp4', data: Buffer.from('MP4').toString('base64') }], timestamp: 1,
        })
      },
    })
    // A service with no key heads the catalogue; it must never be tried while a connected one can do the work.
    ctx.generation.register(backend('nokey', 'locked', ['text', 'image'], false))
    ctx.generation.register(backend('txt', 'prompt-only', ['text']))
    ctx.generation.register(backend('pic', 'animator', ['text', 'image']))
    ctx.settings.register(ACTIVITY_NS, sectionSchema, { base: { models: { motion: { provider: 'txt', model: 'prompt-only' } } } })
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const still = await toolNamed(ctx, 'generate_image').execute({ prompt: 'a kite' }, execFor(session, 'call-still')) as ForegroundValue
    const video = toolNamed(ctx, 'generate_video')

    const plain = await video.execute({ prompt: 'a kite' }, execFor(session, 'call-plain')) as ForegroundValue
    expect(plain.model).toBe('prompt-only')
    const moved = await video.execute({ prompt: 'it flies', reference_image: still.artefacts[0]!.id }, execFor(session, 'call-moved')) as ForegroundValue
    expect(moved.model).toBe('animator')
    expect(moved.notice).toBe('prompt-only can\'t start from a picture. Changed to animator, which can.')
    expect(seen).toEqual(['txt/prompt-only:0', 'pic/animator:1'])
  })

  it('generate_video surfaces the BRN-09 unavailable state against the real images adapter', async () => {
    const { ctx, projectDir } = await loadComposition()
    // The real adapter with no cached catalogue and no live refresh: it holds
    // only the image shapes the vendored provider library carries, so it
    // offers no video model.
    ctx.generation.register(createImagesBackend({
      id: 'openrouter',
      name: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      timeoutMs: 1000,
      resolveApiKey: () => Promise.resolve(undefined),
      fetchImpl: () => {
        throw new Error('the BRN-09 test must not touch the network')
      },
    }))
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })

    const failure = await toolNamed(ctx, 'generate_video')
      .execute({ prompt: 'a pan across a desk' }, execFor(session))
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain('no compatible video generation model is available')
    expect((failure as Error).message).toContain('video')
  })

  it('appends artefact/failed carrying the adapter GenerationError when a generation fails', async () => {
    const { ctx, projectDir } = await loadComposition()
    const boom: GenerationBackend = {
      id: 'boom',
      describe: () => [],
      models: () => [{
        id: 'boom-img', name: 'boom-img', artefact: 'image', inputModalities: ['text'], outputMediaTypes: ['image/png'],
      }],
      generate: () => Promise.reject(new GenerationError('took too long', 'TIMEOUT')),
    }
    ctx.generation.register(boom)
    ctx.settings.register(ACTIVITY_NS, sectionSchema, {
      base: { models: { images: { provider: 'boom', model: 'boom-img' } } },
    })
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })

    const failure = await toolNamed(ctx, 'generate_image')
      .execute({ prompt: 'a fish' }, execFor(session))
      .catch((error: unknown) => error)
    expect(isGenerationError(failure) && failure.code).toBe('TIMEOUT')

    const event = session.events.at(-1)
    expect(event?.type).toBe('artefact/failed')
    expect(event?.ignorable).toBe(true)
    const data = event?.data as { error: string; mediaType: string }
    expect(data.error).toContain('took too long')
    expect(data.mediaType).toBe('image/png')
    expect(ctx.artefacts.list()).toHaveLength(0)
  })

  it('gates background runs on the job service and the deployment switch', async () => {
    const { ctx, projectDir } = await loadComposition()
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })

    // No ctx.jobs in this composition: the background branch fails loud.
    await expect(toolNamed(ctx, 'generate_image')
      .execute({ prompt: 'a fish', run_in_background: true }, execFor(session)))
      .rejects.toThrow('background jobs unavailable')

    // Disabled by config: refused before the job service is even consulted.
    await expect(toolNamed(ctx, 'generate_image', { enableRunInBackground: false })
      .execute({ prompt: 'a fish', run_in_background: true }, execFor(session)))
      .rejects.toThrow('run_in_background is disabled')
  })

  it('add_soundtrack joins a stored clip and a stored sound into a new video, and leaves both alone', async () => {
    const { ctx, projectDir } = await loadComposition()
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const stored = await ctx.artefacts.create({
      session,
      mediaType: 'video/mp4',
      bytes: Buffer.from('clip-bytes'),
      settings: { prompt: 'a bunny dances' },
      sourceTask: { turnSeq: 1, callId: CallId('call-clip'), toolName: 'generate_video' },
      provenance: { provider: 'fixture', model: 'fixture-clip', workspaceId: (await ctx.workspaceRegistry.resolveByPath(projectDir) ?? await ctx.workspaceRegistry.create(projectDir)).id },
    })
    const clip = { artefacts: [{ id: String(stored.id), path: ctx.artefacts.resolve(stored.id) }] }
    const sound = await toolNamed(ctx, 'generate_audio').execute({ prompt: 'a beat' }, execFor(session, 'call-sound')) as ForegroundValue
    const runs: { program: string; args: readonly string[] }[] = []
    const tool = GenToolsTools.createSoundtrackTool(ctx, {
      findFfmpeg: () => Promise.resolve('/opt/tools/ffmpeg'),
      run: async (program, args) => {
        runs.push({ program, args })
        await writeFile(args.at(-1)!, 'joined-bytes')
      },
    })
    session.append('tool/call', { turn: 3, step: 1, callId: CallId('call-join'), name: 'add_soundtrack', arguments: '{}' })
    const value = await tool.execute(
      { prompt: 'Bunny dance with the beat', video: clip.artefacts[0]!.id, audio: sound.artefacts[0]!.relPath, start_offset_s: 1.5 },
      execFor(session, 'call-join'),
    ) as { id: string; mediaType: string; path: string; relPath: string; bytes: number }
    expect(runs).toHaveLength(1)
    expect(runs[0]!.program).toBe('/opt/tools/ffmpeg')
    const soundFile = await realpath(sound.artefacts[0]!.path)
    expect(runs[0]!.args).toEqual(GenToolsTools.joinArguments(clip.artefacts[0]!.path, soundFile, 1.5, runs[0]!.args.at(-1)!))
    expect(value.mediaType).toBe('video/mp4')
    expect(await readFile(value.path, 'utf8')).toBe('joined-bytes')
    const record = ctx.artefacts.get(ArtefactId(value.id))
    expect(record?.settings).toEqual({ prompt: 'Bunny dance with the beat', video: clip.artefacts[0]!.id, audio: sound.artefacts[0]!.relPath, start_offset_s: 1.5 })
    expect(record?.sourceTask).toMatchObject({ toolName: 'add_soundtrack', turnSeq: 3 })
    // The working folder is gone and the inputs are as they were.
    await expect(stat(runs[0]!.args.at(-1)!)).rejects.toThrow()
    expect(ctx.artefacts.get(ArtefactId(clip.artefacts[0]!.id))).toBeDefined()
    expect(tool.presentCall?.({ prompt: 'x'.repeat(100), video: 'v', audio: 'a' })).toMatchObject({ title: `add soundtrack: ${'x'.repeat(77)}...` })
    expect((tool.output as { render(a: unknown, v: unknown): { text: string }[] }).render({}, value)[0]!.text).toContain(value.id)
  })

  it('add_soundtrack refuses the wrong inputs, says when ffmpeg is missing, and logs a join that fails', async () => {
    const { ctx, projectDir } = await loadComposition()
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const stored = await ctx.artefacts.create({
      session,
      mediaType: 'video/mp4',
      bytes: Buffer.from('clip-bytes'),
      settings: { prompt: 'a bunny dances' },
      sourceTask: { turnSeq: 1, callId: CallId('call-clip'), toolName: 'generate_video' },
      provenance: { provider: 'fixture', model: 'fixture-clip', workspaceId: (await ctx.workspaceRegistry.resolveByPath(projectDir) ?? await ctx.workspaceRegistry.create(projectDir)).id },
    })
    const clip = { artefacts: [{ id: String(stored.id), path: ctx.artefacts.resolve(stored.id) }] }
    const sound = await toolNamed(ctx, 'generate_audio').execute({ prompt: 'a beat' }, execFor(session, 'call-sound')) as ForegroundValue
    const video = clip.artefacts[0]!.id
    const audio = sound.artefacts[0]!.id
    let found: string | undefined = '/opt/tools/ffmpeg'
    const tool = GenToolsTools.createSoundtrackTool(ctx, {
      findFfmpeg: () => Promise.resolve(found),
      run: () => Promise.reject(new Error('Invalid data found when processing input')),
    })
    const run = (args: Record<string, unknown>, exec: never = execFor(session, 'call-join')): Promise<unknown> => tool.execute({ prompt: 'p', video, audio, ...args }, exec)

    await expect(run({ video: audio })).rejects.toThrow('not a video')
    await expect(run({ audio: video })).rejects.toThrow('not a sound')
    await expect(run({ video: '../outside.mp4' })).rejects.toThrow('is not an artefact id or a file in the project')
    await writeFile(join(projectDir, 'notes.txt'), 'x')
    await expect(run({ audio: 'notes.txt' })).rejects.toThrow('is not a sound file')
    await writeFile(join(projectDir, '..', 'stray.mp4'), 'x')
    await symlink(join(projectDir, '..', 'stray.mp4'), join(projectDir, 'link.mp4'))
    await expect(run({ video: 'link.mp4' })).rejects.toThrow('inside the project')
    await expect(run({ start_offset_s: -1 })).rejects.toThrow('0 or more')
    await expect(tool.execute({ prompt: 'p', video, audio }, {} as never)).rejects.toThrow('requires an agent session')
    await expect(run({}, { agent: { session: { header: {} } } } as never)).rejects.toThrow('no working directory')

    const before = session.events.length
    await expect(run({})).rejects.toThrow('could not be joined: Invalid data found')
    const failed = session.events.slice(before).find(event => event.type === 'artefact/failed')
    expect((failed?.data as { error: string }).error).toBe('The video and the sound could not be joined: Invalid data found when processing input')

    found = undefined
    await expect(run({})).rejects.toThrow('this computer has none')
  })

  it('inspect_video reports a clip\'s length and when each frame was taken', async () => {
    const printed = [
      '  Duration: 00:00:08.00, start: 0.000000, bitrate: 2636 kb/s',
      '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, progressive), 1280x720, 2499 kb/s, 24 fps, 24 tbr, 90k tbn (default)',
      '  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 129 kb/s (default)',
    ].join('\n')
    expect(GenToolsTools.videoFacts(printed)).toEqual({ duration_s: 8, width: 1280, height: 720, fps: 24, has_audio: true })
    expect(GenToolsTools.videoFacts('  Duration: 00:01:02.50, start: 0\n  Stream #0:0: Video: vp9, 640x360, 30 fps')).toMatchObject({ duration_s: 62.5, has_audio: false })
    expect(GenToolsTools.videoFacts('not a video')).toBeUndefined()
    expect(GenToolsTools.frameTimes(8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(GenToolsTools.frameTimes(30)).toHaveLength(12)
    expect(GenToolsTools.sheetArguments('in.mp4', 8, 'out.jpg')).toContain('fps=8/8,scale=320:-2,tile=4x2')
    expect(GenToolsTools.sheetArguments('in.mp4', 30, 'out.jpg')).toContain('fps=12/30,scale=320:-2,tile=4x3')

    const { ctx, projectDir } = await loadComposition()
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const stored = await ctx.artefacts.create({
      session,
      mediaType: 'video/mp4',
      bytes: Buffer.from('clip-bytes'),
      settings: { prompt: 'a car opens' },
      sourceTask: { turnSeq: 1, callId: CallId('call-clip'), toolName: 'generate_video' },
      provenance: { provider: 'fixture', model: 'fixture-clip', workspaceId: (await ctx.workspaceRegistry.resolveByPath(projectDir) ?? await ctx.workspaceRegistry.create(projectDir)).id },
    })
    let found: string | undefined = '/opt/tools/ffmpeg'
    let text = printed
    const tool = GenToolsTools.createInspectVideoTool(ctx, {
      findFfmpeg: () => Promise.resolve(found),
      describe: () => Promise.resolve(text),
      run: () => Promise.reject(new Error('no frames')),
    })
    // The length comes back even when no frame sheet can be made.
    const value = await tool.execute({ video: String(stored.id) }, execFor(session, 'call-look')) as { duration_s: number; has_audio: boolean; sheet?: unknown; note?: string }
    expect(value).toMatchObject({ duration_s: 8, has_audio: true })
    expect(value.sheet).toBeUndefined()
    expect(value.note).toBeDefined()
    const read = tool.output?.render?.({ video: 'v' }, value as never) as { type: string; text?: string }[]
    expect(read[0]?.text).toContain('The video is 8 s long, 1280x720 px, 24 frames a second, with sound of its own.')

    await expect(tool.execute({ video: '../outside.mp4' }, execFor(session, 'call-look'))).rejects.toThrow('inspect_video: video ../outside.mp4 is not an artefact id')
    text = 'unreadable'
    await expect(tool.execute({ video: String(stored.id) }, execFor(session, 'call-look'))).rejects.toThrow('could not read the length')
    found = undefined
    await expect(tool.execute({ video: String(stored.id) }, execFor(session, 'call-look'))).rejects.toThrow('this computer has none')
    expect(GenToolsTools.STUDIO_SECTION.text).toContain('call `inspect_video`')
  })

  it('finds ffmpeg on PATH or where a package manager puts it, and builds the join it runs', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'idealize-ffmpeg-'))
    await writeFile(join(folder, 'ffmpeg'), '')
    expect(await GenToolsTools.findFfmpeg({ PATH: `/nowhere-at-all:${folder}` })).toBe(join(folder, 'ffmpeg'))
    // The copy the app ships wins over one on PATH, and a missing shipped copy falls back to PATH.
    const shipped = join(folder, 'shipped-ffmpeg')
    await writeFile(shipped, '')
    expect(await GenToolsTools.findFfmpeg({ IDEALIZE_FFMPEG: shipped, PATH: folder })).toBe(shipped)
    expect(await GenToolsTools.findFfmpeg({ IDEALIZE_FFMPEG: join(folder, 'gone'), PATH: folder })).toBe(join(folder, 'ffmpeg'))
    const fallback = await GenToolsTools.findFfmpeg({})
    expect(fallback === undefined || fallback.endsWith('/ffmpeg')).toBe(true)
    await rm(folder, { recursive: true, force: true })
    expect(GenToolsTools.joinArguments('v.mp4', 'a.wav', 0, 'o.mp4')).toEqual([
      '-y', '-hide_banner', '-loglevel', 'error', '-i', 'v.mp4', '-i', 'a.wav',
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-af', 'apad', '-shortest', '-movflags', '+faststart', 'o.mp4',
    ])
    expect(GenToolsTools.joinArguments('v.mp4', 'a.wav', 2, 'o.mp4').slice(6, 8)).toEqual(['-itsoffset', '2'])
    expect(GenToolsTools.STUDIO_SECTION.text).toContain(GenToolsTools.SOUNDTRACK_TOOL)
  })

  it('seeds the Gallery, Sound Stage and Video presets with only the generation toolset', async () => {
    const { ctx, presetRoot } = await loadComposition({ presets: true })
    await seedMediaAgents(ctx, presetRoot)

    expect(MEDIA_AGENTS.map(agent => agent.id)).toEqual(['gallery', 'soundstage', 'video'])
    for (const agent of MEDIA_AGENTS) {
      const composition = load(await readFile(join(presetRoot, agent.id, 'agent.cordis.yml'), 'utf8')) as { name: string }[]
      expect(composition.map(row => row.name)).toEqual([
        '@deepseek-ai/dsh-persona',
        '@idealize/gen-tools/tools',
        '@deepseek-ai/dsh-tool-jobs',
      ])
      const metadata = await readFile(join(presetRoot, agent.id, 'preset.yml'), 'utf8')
      expect(metadata).toContain(agent.name)
    }
  })

  it('never overwrites a root that already holds a media agent', async () => {
    const { ctx, presetRoot } = await loadComposition({ presets: true })
    const galleryDir = join(presetRoot, 'gallery')
    await mkdir(galleryDir, { recursive: true })
    const sentinel = "- id: persona\n  name: '@deepseek-ai/dsh-persona'\n"
    await writeFile(join(galleryDir, 'agent.cordis.yml'), sentinel)

    await seedMediaAgents(ctx, presetRoot)
    expect(await readFile(join(galleryDir, 'agent.cordis.yml'), 'utf8')).toBe(sentinel)
    await expect(stat(join(presetRoot, 'soundstage'))).rejects.toThrow()
    await expect(stat(join(presetRoot, 'video'))).rejects.toThrow()
  })
})

/** Rejects with a value that is not an Error, as a program runner may. */
const rejectWith = async (reason: unknown): Promise<never> => {
  throw reason
}

describe('edit_sound over the composition', () => {
  const printed = (seconds: string): string => `  Duration: 00:00:${seconds}, start: 0.000000\n  Stream #0:0: Audio: pcm_s16le, 44100 Hz, stereo, s16`
  const region = [{ kind: 'number', name: 'mask_start_seconds', label: 'Start' }, { kind: 'number', name: 'mask_end_seconds', label: 'End' }]

  /** A backend whose models hear a sound; `inputs` says which of them name a region. */
  function editor(
    id: string, models: readonly string[], seen: GenerationRequest[],
    options: { keyed?: boolean; outputs?: () => GenAttachment[] | Error | undefined } = {},
  ): GenerationBackend {
    const backend = {
      id,
      describe: () => [{ artefact: 'audio', availability: options.keyed === false ? 'no-credential' : 'available' }],
      ...options.keyed === false ? { credential: { label: id } } : {},
      models: () => models.map(model => ({
        id: model, name: model, artefact: 'audio', inputModalities: ['text', 'audio'], outputMediaTypes: ['audio/mpeg'], requiredInputs: ['audio'],
      })),
      inputs: (model: string) => model.includes('broken')
        ? Promise.reject(new Error('schema read failed'))
        : Promise.resolve(model.includes('inpaint') ? region : [{ kind: 'number', name: 'pitch', label: 'Pitch' }]),
      generate: (request: GenerationRequest) => {
        seen.push(request)
        const outputs = options.outputs?.() ?? [{ mediaType: 'audio/mpeg', data: Buffer.from('REMADE').toString('base64') }]
        if (outputs instanceof Error) return Promise.reject(outputs)
        return Promise.resolve({ schemaVersion: GENERATION_SCHEMA_VERSION, backend: id, model: request.model.model, artefact: 'audio', outputs, timestamp: 1 })
      },
    }
    return backend as unknown as GenerationBackend
  }

  it('re-makes each marked section on a model that names a region, and joins it back', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    // A service with no key, a model whose inputs cannot be read and one that names no region are all passed over.
    ctx.generation.register(editor('nokey', ['fam/medium/audio-inpainting'], seen, { keyed: false }))
    ctx.generation.register(editor('ed', ['fam/medium/broken', 'fam/medium/voice-changer', 'fam/small/sfx/base/audio-inpainting', 'fam/small/sfx/audio-inpainting'], seen))
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const sound = await toolNamed(ctx, 'generate_audio').execute({ prompt: 'rain on a roof' }, execFor(session, 'call-sound')) as ForegroundValue
    const source = await realpath(sound.artefacts[0]!.path)
    const runs: (readonly string[])[] = []
    const described: string[] = []
    const tool = GenToolsTools.createEditSoundTool(ctx, {
      findFfmpeg: () => Promise.resolve('/opt/tools/ffmpeg'),
      describe: (_program, file) => {
        described.push(file)
        return Promise.resolve(printed('10.00'))
      },
      run: async (_program, args) => {
        runs.push(args)
        await writeFile(args.at(-1)!, args.at(-1)!.endsWith('.wav') ? `JOINED-${String(runs.length)}` : 'UPLOAD')
      },
    })
    session.append('tool/call', { turn: 4, step: 1, callId: CallId('call-edit'), name: 'edit_sound', arguments: '{}' })
    const value = await tool.execute({
      prompt: 'Rain with thunder',
      reference_audio: sound.artefacts[0]!.id,
      kind: 'sound_effects',
      change_only: [{ start: 2, end: 4, prompt: 'a thunderclap' }, { start: 7, end: 30, prompt: 'the rain eases off' }],
    }, execFor(session, 'call-edit')) as { id: string; mediaType: string; path: string; bytes: number; provider: string; model: string }

    // The tuned sound-effects model served both sections, one generation each.
    expect([value.provider, value.model, value.mediaType]).toEqual(['ed', 'fam/small/sfx/audio-inpainting', 'audio/wav'])
    expect(seen.map(request => [request.model.model, request.prompt, request.settings, request.attachments?.[0]?.mediaType])).toEqual([
      ['fam/small/sfx/audio-inpainting', 'a thunderclap', { prompt: 'a thunderclap', section_start_s: 2, section_end_s: 4 }, 'audio/mp4'],
      ['fam/small/sfx/audio-inpainting', 'the rain eases off', { prompt: 'the rain eases off', section_start_s: 7, section_end_s: 10 }, 'audio/mp4'],
    ])
    expect(seen[0]!.attachments?.[0]?.data).toBe(Buffer.from('UPLOAD').toString('base64'))
    expect(seen[0]!.taskIntent).toBe('edit-audio')
    const folder = runs[0]!.at(-1)!.replace(/\/upload-0\.m4a$/, '')
    const facts = { duration: 10, rate: 44100, layout: 'stereo' as const }
    // The second section is sent, and joined, from the result of the first.
    expect(runs).toEqual([
      GenToolsTools.uploadArguments(source, `${folder}/upload-0.m4a`),
      GenToolsTools.spliceArguments(source, `${folder}/remade-0`, { start: 2, end: 4 }, facts, 10, `${folder}/joined-0.wav`),
      GenToolsTools.uploadArguments(`${folder}/joined-0.wav`, `${folder}/upload-1.m4a`),
      GenToolsTools.spliceArguments(`${folder}/joined-0.wav`, `${folder}/remade-1`, { start: 7, end: 10 }, facts, 10, `${folder}/joined-1.wav`),
    ])
    expect(described).toEqual([source, `${folder}/remade-0`, `${folder}/remade-1`])
    expect(await readFile(value.path, 'utf8')).toBe('JOINED-4')
    const record = ctx.artefacts.get(ArtefactId(value.id))
    expect(record?.settings).toEqual({
      prompt: 'Rain with thunder', reference_audio: sound.artefacts[0]!.id, kind: 'sound_effects',
      change_only: [{ start: 2, end: 4, prompt: 'a thunderclap' }, { start: 7, end: 10, prompt: 'the rain eases off' }],
    })
    expect(record?.sourceTask).toMatchObject({ toolName: 'edit_sound', turnSeq: 4 })
    expect(record?.provenance).toMatchObject({ provider: 'ed', model: 'fam/small/sfx/audio-inpainting' })
    await expect(stat(folder)).rejects.toThrow()
    const call = { reference_audio: 'a', change_only: [{ start: 0, end: 1, prompt: 'p' }] }
    expect(tool.presentCall?.({ ...call, prompt: 'x'.repeat(100) })).toMatchObject({ title: `edit sound: ${'x'.repeat(77)}...` })
    expect(tool.presentCall?.({ ...call, prompt: 'short' })).toMatchObject({ title: 'edit sound: short' })
    expect((tool.output as { render(a: unknown, v: unknown): { text: string }[] }).render({}, value)[0]!.text).toContain(`ed/fam/small/sfx/audio-inpainting) at ${value.path}`)
    expect(GenToolsTools.STUDIO_SECTION.text).toContain(GenToolsTools.EDIT_SOUND_TOOL)
  })

  it('moves a new sound off a model that only changes a sound it is given, in words about sound', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    ctx.generation.register(editor('ed', ['fam/medium/audio-inpainting'], seen))
    ctx.settings.register(ACTIVITY_NS, sectionSchema, { base: { models: { sound: { provider: 'ed', model: 'fam/medium/audio-inpainting' } } } })
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const made = await toolNamed(ctx, 'generate_audio').execute({ prompt: 'rain on a roof' }, execFor(session, 'call-sound')) as ForegroundValue
    expect(made.provider).toBe('fixture')
    expect(made.notice).toBe(`fam/medium/audio-inpainting changes a sound it is given, and this call has none. Changed to ${made.model}, which starts from a prompt.`)
    expect(seen).toHaveLength(0)
  })

  it('refuses before paying when it cannot do the work, and logs a change that fails', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const sound = await toolNamed(ctx, 'generate_audio').execute({ prompt: 'a beat' }, execFor(session, 'call-sound')) as ForegroundValue
    const picture = await toolNamed(ctx, 'generate_image').execute({ prompt: 'a fish' }, execFor(session, 'call-picture')) as ForegroundValue
    let found: string | undefined = '/opt/tools/ffmpeg'
    let says = printed('06.00')
    let returned = says
    let outputs: GenAttachment[] | Error | undefined
    const stop: { why?: string } = {}
    const tool = GenToolsTools.createEditSoundTool(ctx, {
      findFfmpeg: () => Promise.resolve(found),
      describe: (_program, file) => Promise.resolve(file.includes('remade-') ? returned : says),
      run: async (_program, args) => {
        // A program runner may reject with bare text.
        if (stop.why !== undefined) await rejectWith(stop.why)
        await writeFile(args.at(-1)!, 'bytes')
      },
    })
    const args = { prompt: 'p', reference_audio: sound.artefacts[0]!.id, change_only: [{ start: 1, end: 3, prompt: 'a snare fill' }] }
    const run = (changes: Record<string, unknown> = {}, exec: never = execFor(session, 'call-edit')): Promise<unknown> => tool.execute({ ...args, ...changes }, exec)

    await expect(tool.execute(args, {} as never)).rejects.toThrow('edit_sound requires an agent session')
    await expect(run({}, { agent: { session: { header: {} } } } as never)).rejects.toThrow('no working directory')
    await expect(run({ reference_audio: picture.artefacts[0]!.id })).rejects.toThrow('edit_sound: audio')
    await expect(run({ change_only: [] })).rejects.toThrow('must list 1 to 8 sections')
    // A folder Studio has not worked in yet becomes a workspace before the sound is looked for.
    const fresh = join(projectDir, '..', 'fresh')
    await mkdir(fresh)
    await expect(run({ reference_audio: 'Sounds/missing.wav' }, execFor(ctx.sessions.create(undefined, { meta: { cwd: fresh } }), 'call-fresh')))
      .rejects.toThrow('edit_sound: audio Sounds/missing.wav is not an artefact id or a file in the project')
    // Nothing connected can rewrite a section yet.
    await expect(run()).rejects.toThrow('no connected model can rewrite a section of a sound')
    ctx.generation.register(editor('ed', ['fam/medium/audio-inpainting'], seen, { outputs: () => outputs }))
    says = 'not a sound'
    await expect(run()).rejects.toThrow(`${sound.artefacts[0]!.id} could not be read as a sound`)
    says = printed('06.00')
    found = undefined
    await expect(run()).rejects.toThrow('this computer has none')
    found = '/opt/tools/ffmpeg'
    expect(seen).toHaveLength(0)

    const failure = async (): Promise<string> => {
      const before = session.events.length
      await expect(run()).rejects.toThrow('edit_sound: the sound could not be changed: ')
      return (session.events.slice(before).find(event => event.type === 'artefact/failed')?.data as { error: string }).error
    }
    outputs = []
    expect(await failure()).toBe('The sound could not be changed: fam/medium/audio-inpainting returned no sound')
    outputs = undefined
    returned = 'Invalid data found'
    expect(await failure()).toBe('The sound could not be changed: fam/medium/audio-inpainting returned a file that could not be read as a sound')
    outputs = new Error('the service is down')
    expect(await failure()).toBe('The sound could not be changed: generation failed on ed/fam/medium/audio-inpainting: the service is down')
    stop.why = 'ffmpeg was killed'
    expect(await failure()).toBe('The sound could not be changed: ffmpeg was killed')
    // A session that can no longer be written to still reports the failure to the caller.
    const closed = { header: session.header, events: session.events, append: () => { throw new Error('disposed') } }
    await expect(run({}, { agent: { session: closed }, callId: CallId('call-closed'), signal: new AbortController().signal } as never))
      .rejects.toThrow('the sound could not be changed: ffmpeg was killed')
  })
})

describe('edit_video over the composition', () => {
  const printed = (seconds: string): string => `  Duration: 00:00:${seconds}, start: 0.000000\n  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080, 24 fps, 24 tbr`
  const facts = { duration: 8, width: 1920, height: 1080, fps: 24 }

  /** A backend whose models edit a clip they are given. */
  function clipEditor(
    id: string, models: readonly string[], seen: GenerationRequest[],
    options: { keyed?: boolean; outputs?: () => GenAttachment[] | Error | undefined } = {},
  ): GenerationBackend {
    const backend = {
      id,
      describe: () => [{ artefact: 'video', availability: options.keyed === false ? 'no-credential' : 'available' }],
      ...options.keyed === false ? { credential: { label: id } } : {},
      models: () => models.map(model => ({
        id: model, name: model, artefact: 'video', inputModalities: ['text', 'video'], outputMediaTypes: ['video/mp4'], requiredInputs: ['video'],
      })),
      generate: (request: GenerationRequest) => {
        seen.push(request)
        const outputs = options.outputs?.() ?? [{ mediaType: 'video/mp4', data: Buffer.from('REMADE').toString('base64') }]
        if (outputs instanceof Error) return Promise.reject(outputs)
        return Promise.resolve({ schemaVersion: GENERATION_SCHEMA_VERSION, backend: id, model: request.model.model, artefact: 'video', outputs, timestamp: 1 })
      },
    }
    return backend as unknown as GenerationBackend
  }

  /** A backend that makes a clip from words, for the clip the tests start from. */
  const film = {
    id: 'film',
    describe: () => [{ artefact: 'video', availability: 'available' }],
    models: () => [{ id: 'film-model', name: 'Film', artefact: 'video', inputModalities: ['text'], outputMediaTypes: ['video/mp4'] }],
    generate: (request: GenerationRequest) => Promise.resolve({
      schemaVersion: GENERATION_SCHEMA_VERSION, backend: 'film', model: request.model.model, artefact: 'video',
      outputs: [{ mediaType: 'video/mp4', data: Buffer.from('MP4').toString('base64') }], timestamp: 1,
    }),
  } as unknown as GenerationBackend

  /** One small frame, grey, with a red square mid-frame when the model changed it. */
  const frame = (changed: boolean): Buffer => {
    const side = 32
    const data = new Uint8Array(side * side * 4)
    for (let pixel = 0; pixel < side * side; pixel += 1) {
      const inside = changed && Math.abs(pixel % side - 16) < 4 && Math.abs(Math.floor(pixel / side) - 16) < 4
      data.set(inside ? [220, 30, 30, 255] : [90, 90, 90, 255], pixel * 4)
    }
    return encodePng({ width: side, height: side, data })
  }

  it('cuts each marked section out, has it re-made and puts it back, through masks where a note points at a place', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    ctx.generation.register(film)
    // A service with no key is passed over, and the model that shrinks a clip is tried last.
    ctx.generation.register(clipEditor('nokey', ['kling/v4/video-to-video/edit'], seen, { keyed: false }))
    ctx.generation.register(clipEditor('ed', ['xai/grok-imagine-video/edit-video', 'fal-ai/wan/v2.7/edit-video'], seen))
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const clip = await toolNamed(ctx, 'generate_video').execute({ prompt: 'a harbour at dawn' }, execFor(session, 'call-clip')) as ForegroundValue
    const source = await realpath(clip.artefacts[0]!.path)
    const runs: (readonly string[])[] = []
    const tool = GenToolsTools.createEditVideoTool(ctx, {
      findFfmpeg: () => Promise.resolve('/opt/tools/ffmpeg'),
      // What the model returned is a little shorter than the piece it was sent.
      describe: (_program, file) => Promise.resolve(printed(file.includes('remade-') ? '03.00' : '08.00')),
      run: async (_program, args) => {
        runs.push(args)
        const output = args.at(-1)!
        if (!output.includes('%05d')) {
          await writeFile(output, output.includes('joined-') ? `JOINED-${String(runs.length)}` : 'PIECE')
          return
        }
        // Two frames to compare; the re-made ones carry the change.
        for (const index of [0, 1]) await writeFile(output.replace('%05d', `0000${String(index)}`), frame(output.includes('/n-')))
      },
    })
    session.append('tool/call', { turn: 6, step: 1, callId: CallId('call-edit'), name: 'edit_video', arguments: '{}' })
    const area = { x: 0.3, y: 0.3, w: 0.4, h: 0.4 }
    const value = await tool.execute({
      prompt: 'Harbour with a red buoy',
      reference_video: clip.artefacts[0]!.id,
      change_only: [{ start: 3, end: 5, prompt: 'the sky turns pink' }, { start: 6, end: 30, prompt: 'a red buoy bobs here', area }],
    }, execFor(session, 'call-edit')) as { id: string; mediaType: string; path: string; bytes: number; provider: string; model: string }

    expect([value.provider, value.model, value.mediaType]).toEqual(['ed', 'fal-ai/wan/v2.7/edit-video', 'video/mp4'])
    const held = `data:image/jpeg;base64,${Buffer.from('PIECE').toString('base64')}`
    const asked = seen.map(({ model, prompt, settings, attachments, taskIntent }) =>
      [model.model, prompt, settings, attachments?.[0]?.mediaType, taskIntent])
    expect(asked).toEqual([
      // A piece in the middle of the clip is held to the clip's frames at both ends; one that runs to the clip's end, at its start.
      ['fal-ai/wan/v2.7/edit-video', 'the sky turns pink', { prompt: 'the sky turns pink', first_frame_url: held, last_frame_url: held }, 'video/mp4', 'edit-video'],
      ['fal-ai/wan/v2.7/edit-video', 'a red buoy bobs here', { prompt: 'a red buoy bobs here', first_frame_url: held }, 'video/mp4', 'edit-video'],
    ])
    expect(seen[0]!.attachments?.[0]?.data).toBe(Buffer.from('PIECE').toString('base64'))
    const folder = runs[0]!.at(-1)!.replace(/\/piece-0\.mp4$/, '')
    const first = { span: GenToolsTools.sentSpan({ start: 3, end: 5 }, 8), section: { start: 3, end: 5 } }
    const second = { span: GenToolsTools.sentSpan({ start: 6, end: 8 }, 8), section: { start: 6, end: 8 } }
    const frames = (one: typeof first): GenToolsTools.JoinFrames => GenToolsTools.joinFrames(one.span, facts)
    const heldAt = (one: typeof first): { first?: number; last?: number } => GenToolsTools.heldMoments(one.span, facts)
    const stretch = (one: typeof first): number => (one.span.end - one.span.start) / 3
    // The second section is cut, compared and joined from the result of the first.
    expect(runs).toEqual([
      GenToolsTools.cutArguments(source, first.span, facts, `${folder}/piece-0.mp4`),
      GenToolsTools.heldFrameArguments(source, heldAt(first).first!, facts, `${folder}/held-0-first.jpg`),
      GenToolsTools.heldFrameArguments(source, heldAt(first).last!, facts, `${folder}/held-0-last.jpg`),
      GenToolsTools.joinClipArguments(source, `${folder}/remade-0.mp4`, frames(first), facts, stretch(first), `${folder}/joined-0.mp4`),
      GenToolsTools.cutArguments(`${folder}/joined-0.mp4`, second.span, facts, `${folder}/piece-1.mp4`),
      GenToolsTools.heldFrameArguments(`${folder}/joined-0.mp4`, heldAt(second).first!, facts, `${folder}/held-1-first.jpg`),
      GenToolsTools.compareArguments(`${folder}/joined-0.mp4`, frames(second), facts, `${folder}/o-1-%05d.png`),
      GenToolsTools.compareArguments(`${folder}/remade-1.mp4`, frames(second), facts, `${folder}/n-1-%05d.png`, { stretch: stretch(second), count: 2 }),
      GenToolsTools.joinClipArguments(`${folder}/joined-0.mp4`, `${folder}/remade-1.mp4`, frames(second), facts, stretch(second), `${folder}/joined-1.mp4`, `${folder}/m-1-%05d.png`),
    ])
    expect(await readFile(value.path, 'utf8')).toBe('JOINED-9')
    const record = ctx.artefacts.get(ArtefactId(value.id))
    expect(record?.settings).toEqual({
      prompt: 'Harbour with a red buoy', reference_video: clip.artefacts[0]!.id,
      change_only: [{ start: 3, end: 5, prompt: 'the sky turns pink' }, { start: 6, end: 8, prompt: 'a red buoy bobs here', area }],
    })
    expect(record?.sourceTask).toMatchObject({ toolName: 'edit_video', turnSeq: 6 })
    expect(record?.provenance).toMatchObject({ provider: 'ed', model: 'fal-ai/wan/v2.7/edit-video' })
    await expect(stat(folder)).rejects.toThrow()
    const call = { reference_video: 'a', change_only: [{ start: 0, end: 1, prompt: 'p' }] }
    expect(tool.presentCall?.({ ...call, prompt: 'x'.repeat(100) })).toMatchObject({ title: `edit clip: ${'x'.repeat(77)}...` })
    expect(tool.presentCall?.({ ...call, prompt: 'short' })).toMatchObject({ title: 'edit clip: short' })
    expect((tool.output as { render(a: unknown, v: unknown): { text: string }[] }).render({}, value)[0]!.text).toContain(`ed/fal-ai/wan/v2.7/edit-video) at ${value.path}`)
    expect(GenToolsTools.STUDIO_SECTION.text).toContain(GenToolsTools.EDIT_VIDEO_TOOL)
  })

  it('hands a model that sees pictures the frames before and after, and says how to mend a note that was not made', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    ctx.generation.register(film)
    ctx.generation.register(clipEditor('ed', ['fal-ai/wan/v2.7/edit-video'], seen))
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const clip = await toolNamed(ctx, 'generate_video').execute({ prompt: 'a harbour at dawn' }, execFor(session, 'call-clip')) as ForegroundValue
    const runs: (readonly string[])[] = []
    const tool = GenToolsTools.createEditVideoTool(ctx, {
      findFfmpeg: () => Promise.resolve('/opt/tools/ffmpeg'),
      describe: (_program, file) => Promise.resolve(printed(file.includes('remade-') ? '03.00' : '08.00')),
      run: async (_program, args) => {
        runs.push(args)
        const output = args.at(-1)!
        await writeFile(output, output.endsWith('.png') ? frame(output.includes('check-n')) : output.endsWith('check.jpg') ? 'SHEET' : 'PIECE')
      },
    })
    let sees = true
    let full = false
    const saved: { mediaType: string; name: string; data: string }[] = []
    const provide = (name: string, service: unknown): void => {
      ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide(name, service)
    }
    provide('llm', { resolveModelInfo: () => Promise.resolve({ inputModalities: sees ? ['text', 'image'] : ['text'] }) })
    provide('attachments', {
      saveImage: (input: { data: Uint8Array; mediaType: string; name: string }) => {
        if (full) return Promise.reject(new Error('disk full'))
        saved.push({ mediaType: input.mediaType, name: input.name, data: Buffer.from(input.data).toString() })
        return Promise.resolve({ attachmentId: 'sheet-1', mediaType: input.mediaType, bytes: input.data.byteLength, width: 1310, height: 400, extra: 'dropped' })
      },
    })
    const seeing = (callId: string): never => ({ ...(execFor(session, callId) as object), agent: { session, options: { provider: 'p', model: 'm' } } }) as never
    type Checked = { id: string; check?: { guide: string; sheet: Record<string, unknown> } }
    const args = { prompt: 'Harbour with a gull', reference_video: clip.artefacts[0]!.id, change_only: [{ start: 3, end: 5, prompt: 'a gull lands on the wall' }] }
    const value = await tool.execute(args, seeing('call-seen')) as Checked
    // Four frames of the original and four of the result, then the sheet as a JPEG.
    const shots = runs.filter(run => run.at(-1)!.includes('/check-'))
    expect(shots.map(run => run.at(-1)!.replace(/^.*\//, ''))).toEqual([
      'check-o-0-0.png', 'check-o-0-1.png', 'check-o-0-2.png', 'check-o-0-3.png',
      'check-n-0-0.png', 'check-n-0-1.png', 'check-n-0-2.png', 'check-n-0-3.png',
    ])
    expect(shots[0]).toEqual(GenToolsTools.frameArguments(await realpath(clip.artefacts[0]!.path), 3, shots[0]!.at(-1)!))
    expect(shots[4]![shots[4]!.indexOf('-i') + 1]).toContain('joined-0.mp4')
    expect(runs.at(-1)!.slice(-6)).toEqual(['1', '-c:v', 'mjpeg', '-q:v', '4', runs.at(-1)!.at(-1)])
    expect(saved).toEqual([{ mediaType: 'image/jpeg', name: 'clip-check.jpg', data: 'SHEET' }])
    expect(value.check?.sheet).toEqual({ attachmentId: 'sheet-1', mediaType: 'image/jpeg', bytes: 5, width: 1310, height: 400 })
    expect(value.check?.guide).toBe(GenToolsTools.clipCheckGuide([{ start: 3, end: 5 }], facts))
    type Block = { type: string; text?: string; attachment?: unknown }
    const blocks = (tool.output as { render(a: unknown, v: unknown): Block[] }).render({}, value)
    expect(blocks.map(block => block.type)).toEqual(['text', 'image'])
    expect(blocks[0]!.text).toContain('Never report a note as made unless its frames show it')
    expect(blocks[1]!.attachment).toEqual(value.check?.sheet)
    // A model that takes no pictures, and a sheet that cannot be stored, leave the result without one.
    sees = false
    expect((await tool.execute(args, seeing('call-blind')) as Checked).check).toBeUndefined()
    sees = true
    full = true
    expect((await tool.execute(args, seeing('call-full')) as Checked).check).toBeUndefined()
  })

  it('moves a new clip off a model that only changes a clip it is given, in words about clips', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    ctx.generation.register(film)
    ctx.generation.register(clipEditor('ed', ['fal-ai/wan/v2.7/edit-video'], seen))
    ctx.settings.register(ACTIVITY_NS, sectionSchema, { base: { models: { motion: { provider: 'ed', model: 'fal-ai/wan/v2.7/edit-video' } } } })
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const made = await toolNamed(ctx, 'generate_video').execute({ prompt: 'a harbour at dawn' }, execFor(session, 'call-clip')) as ForegroundValue
    expect(made.provider).toBe('film')
    expect(made.notice).toBe('fal-ai/wan/v2.7/edit-video changes a clip it is given, and this call has none. Changed to Film, which starts from a prompt.')
    expect(seen).toHaveLength(0)
  })

  it('refuses before paying when it cannot do the work, and logs a change that fails', async () => {
    const { ctx, projectDir } = await loadComposition()
    const seen: GenerationRequest[] = []
    ctx.generation.register(film)
    const session = ctx.sessions.create(undefined, { meta: { cwd: projectDir } })
    const clip = await toolNamed(ctx, 'generate_video').execute({ prompt: 'a harbour' }, execFor(session, 'call-clip')) as ForegroundValue
    const picture = await toolNamed(ctx, 'generate_image').execute({ prompt: 'a fish' }, execFor(session, 'call-picture')) as ForegroundValue
    let found: string | undefined = '/opt/tools/ffmpeg'
    let says = printed('08.00')
    let returned = printed('03.20')
    let outputs: GenAttachment[] | Error | undefined
    let compared = 2
    const stop: { why?: string } = {}
    const tool = GenToolsTools.createEditVideoTool(ctx, {
      findFfmpeg: () => Promise.resolve(found),
      describe: (_program, file) => Promise.resolve(file.includes('remade-') ? returned : says),
      run: async (_program, args) => {
        if (stop.why !== undefined) await rejectWith(stop.why)
        const output = args.at(-1)!
        if (!output.includes('%05d')) await writeFile(output, 'bytes')
        else for (let index = 0; index < (output.includes('/n-') ? compared : 2); index += 1) await writeFile(output.replace('%05d', `0000${String(index)}`), frame(false))
      },
    })
    const args = { prompt: 'p', reference_video: clip.artefacts[0]!.id, change_only: [{ start: 1, end: 3, prompt: 'a gull lands' }] }
    const run = (changes: Record<string, unknown> = {}, exec: never = execFor(session, 'call-edit')): Promise<unknown> => tool.execute({ ...args, ...changes }, exec)

    await expect(tool.execute(args, {} as never)).rejects.toThrow('edit_video requires an agent session')
    await expect(run({}, { agent: { session: { header: {} } } } as never)).rejects.toThrow('no working directory')
    await expect(run({ reference_video: picture.artefacts[0]!.id })).rejects.toThrow('edit_video: video')
    await expect(run({ change_only: [] })).rejects.toThrow('must list 1 to 4 sections')
    // A folder Studio has not worked in yet becomes a workspace before the clip is looked for.
    const fresh = join(projectDir, '..', 'fresh-clips')
    await mkdir(fresh)
    await expect(run({ reference_video: 'Video/missing.mp4' }, execFor(ctx.sessions.create(undefined, { meta: { cwd: fresh } }), 'call-fresh')))
      .rejects.toThrow('edit_video: video Video/missing.mp4 is not an artefact id or a file in the project')
    // Nothing connected can edit a clip yet.
    await expect(run()).rejects.toThrow('no connected model can edit a clip it is given')
    ctx.generation.register(clipEditor('ed', ['fal-ai/wan/v2.7/edit-video'], seen, { outputs: () => outputs }))
    says = 'not a clip'
    await expect(run()).rejects.toThrow(`${clip.artefacts[0]!.id} could not be read as a clip`)
    says = printed('08.00')
    found = undefined
    await expect(run()).rejects.toThrow('this computer has none')
    found = '/opt/tools/ffmpeg'
    expect(seen).toHaveLength(0)

    const failure = async (changes: Record<string, unknown> = {}): Promise<string> => {
      const before = session.events.length
      await expect(run(changes)).rejects.toThrow('edit_video: the clip could not be changed: ')
      return (session.events.slice(before).find(event => event.type === 'artefact/failed')?.data as { error: string }).error
    }
    outputs = []
    expect(await failure()).toBe('The clip could not be changed: fal-ai/wan/v2.7/edit-video returned no clip')
    outputs = undefined
    returned = 'Invalid data found'
    expect(await failure()).toBe('The clip could not be changed: fal-ai/wan/v2.7/edit-video returned a file that could not be read as a clip')
    returned = printed('00.00')
    expect(await failure()).toBe('The clip could not be changed: fal-ai/wan/v2.7/edit-video returned a file that could not be read as a clip')
    returned = printed('03.20')
    // The frames of the two clips must pair up for a note that points at a place.
    const pointed = { change_only: [{ start: 1, end: 3, prompt: 'a gull lands here', area: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 } }] }
    compared = 1
    expect(await failure(pointed)).toBe('The clip could not be changed: the frames to compare could not be read')
    compared = 2
    outputs = new Error('the service is down')
    expect(await failure()).toBe('The clip could not be changed: generation failed on ed/fal-ai/wan/v2.7/edit-video: the service is down')
    stop.why = 'ffmpeg was killed'
    expect(await failure()).toBe('The clip could not be changed: ffmpeg was killed')
    // A session that can no longer be written to still reports the failure to the caller.
    const closed = { header: session.header, events: session.events, append: () => { throw new Error('disposed') } }
    await expect(run({}, { agent: { session: closed }, callId: CallId('call-closed'), signal: new AbortController().signal } as never))
      .rejects.toThrow('the clip could not be changed: ffmpeg was killed')
  })
})
