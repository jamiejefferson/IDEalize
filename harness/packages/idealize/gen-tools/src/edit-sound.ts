/**
 * `edit_sound`: rewrite marked sections of a sound and keep the rest. A person
 * opens a sound in Studio, drags along its waveform to mark sections and
 * writes a note on each (JJ, 2 Dec 2026: "the agent needs to then deliver the
 * new version being careful to only change the selected elements").
 *
 * Each section goes to a model that rewrites a time region of a sound it is
 * given, so the new part continues from what comes before it. No model is
 * trusted to leave the rest alone: after each section the bundled `ffmpeg`
 * takes the re-made audio inside the section and the original's audio
 * everywhere else, with a short crossfade at each join. The result is a WAV,
 * so the kept audio is stored without loss.
 * @module @idealize/gen-tools/edit-sound
 */

import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { JsonValue } from '@deepseek-ai/dsh-session/types'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-workspace'
import { ArtefactId } from '@idealize/artefacts'
import { GENERATION_SCHEMA_VERSION, SECTION_END, SECTION_FIELD_PAIRS, SECTION_START } from '@idealize/generate'
import type { CapabilityRequirement, GenCatalogEntry, GenerationRequest } from '@idealize/generate'
import { approvedModels } from './approved.ts'
import { describeFile } from './inspect-video.ts'
import type { KeepDeps } from './keep-outside.ts'
import { confirmPaidGeneration } from './paid.ts'
import type { ApprovalFace } from './paid.ts'
import { findFfmpeg, resolveInput, runProgram } from './soundtrack.ts'

/** The tool's name, as the model calls it. */
export const EDIT_SOUND_TOOL = 'edit_sound'

/** The most sections one call may rewrite; each one is a generation. */
export const MAX_SECTIONS = 8

/** The shortest section, in seconds, a call may mark. */
export const MIN_SECTION_S = 0.2

/** The longest crossfade at a join, in seconds; a short section gets a quarter of its own length. */
export const JOIN_FADE_S = 0.08

/** What a model must do to be considered: make a sound from words and a sound it is given. */
const HEARS_A_SOUND: readonly CapabilityRequirement[] = [{ operation: 'generate', artefact: 'audio', inputModalities: ['text', 'audio'] }]

/** The task a request states, beside `generate-audio` for a sound made from words alone. */
const TASK_INTENT = 'edit-audio'

/** How many models are asked for their inputs before the search for one that rewrites a section stops. */
const MAX_MODELS_ASKED = 6

/** One marked section: where it starts and ends in seconds, and what to make there. */
export interface SoundSection {
  start: number
  end: number
  prompt: string
}

/** What `ffmpeg -i` says about a sound: its length, sample rate and channel layout. */
export interface SoundFacts {
  duration: number
  rate: number
  layout: 'mono' | 'stereo'
}

/**
 * Read a sound's length, sample rate and channels from `ffmpeg -i` output.
 * Anything wider than stereo is treated as stereo, which is what the result is stored as.
 * @param text - what `ffmpeg` printed.
 * @returns the facts, or undefined when the output names no sound.
 */
export function soundFacts(text: string): SoundFacts | undefined {
  const length = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text)
  const stream = /Stream #.*Audio:.*?(\d+) Hz,\s*([^,\s]+)/.exec(text)
  if (length === null || stream === null) return undefined
  return {
    duration: Number(length[1]) * 3600 + Number(length[2]) * 60 + Number(length[3]),
    rate: Number(stream[1]),
    layout: stream[2] === 'mono' ? 'mono' : 'stereo',
  }
}

/**
 * The sections one call carries, validated at the model JSON boundary and cut to the sound's length.
 * @param raw - the `change_only` argument as the model sent it.
 * @param duration - the sound's length in seconds.
 * @returns the sections, in the order given.
 * @throws when the value is not a list of one to {@link MAX_SECTIONS} sections inside the sound, each with its own prompt.
 */
export function readSections(raw: unknown, duration: number): SoundSection[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SECTIONS) {
    throw new Error(`${EDIT_SOUND_TOOL}: change_only must list 1 to ${String(MAX_SECTIONS)} sections`)
  }
  return raw.map((entry: unknown, index) => {
    const { start, end, prompt } = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
    const which = `change_only section ${String(index + 1)}`
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end) || start < 0) {
      throw new Error(`${EDIT_SOUND_TOOL}: ${which} needs start and end in seconds, with start at 0 or later`)
    }
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      throw new Error(`${EDIT_SOUND_TOOL}: ${which} needs its own prompt saying what that part should become`)
    }
    const cut = Math.min(end, duration)
    if (cut - start < MIN_SECTION_S) {
      throw new Error(`${EDIT_SOUND_TOOL}: ${which} must cover at least ${String(MIN_SECTION_S)} s of the sound, which is ${duration.toFixed(2)} s long`)
    }
    return { start, end: cut, prompt: prompt.trim() }
  })
}

/**
 * The order section-rewriting models are tried in: the full-size model first,
 * then the one made for the kind of sound, then the rest; a model's untuned
 * `base` variant after its tuned one.
 * @param id - the model's id.
 * @param kind - what the sound is, when the call says.
 * @returns a rank, lower first.
 */
export function sectionModelRank(id: string, kind: 'music' | 'sound_effects' | undefined): number {
  const untuned = id.includes('/base/') ? 10 : 0
  if (id.includes('/medium/')) return untuned
  if (kind === 'music' && id.includes('/music/')) return untuned + 1
  if (kind === 'sound_effects' && id.includes('/sfx/')) return untuned + 1
  return untuned + 2
}

/**
 * The `ffmpeg` arguments that make the copy of a sound a model is sent: AAC, so a long sound stays small on the wire.
 * @param input - the sound as it stands.
 * @param output - where the copy is written; the container is MP4 whatever the name.
 * @returns the argument list.
 */
export function uploadArguments(input: string, output: string): string[] {
  return ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-vn', '-c:a', 'aac', '-b:a', '192k', '-f', 'mp4', output]
}

/**
 * The `ffmpeg` arguments that put one re-made section into a sound. The
 * original plays up to the section and again after it, the re-made audio plays
 * inside it, and each join is a crossfade that takes no time out of the
 * result, so everything keeps its place on the timeline.
 *
 * A model that returns the whole sound is read at the section's own times. A
 * model that returns only the new part is read from its start.
 * @param original - the sound as it stands.
 * @param remade - what the model returned.
 * @param section - the section's start and end in seconds.
 * @param facts - the original's length, sample rate and channels.
 * @param remadeDuration - the returned sound's length in seconds.
 * @param output - where the `.wav` result is written.
 * @returns the argument list.
 */
export function spliceArguments(
  original: string, remade: string, section: Pick<SoundSection, 'start' | 'end'>, facts: SoundFacts, remadeDuration: number, output: string,
): string[] {
  const fade = Math.min(JOIN_FADE_S, (section.end - section.start) / 4)
  const half = fade / 2
  const whole = remadeDuration >= section.end - 0.25
  const head = section.start > half
  const tail = section.end < facts.duration - half
  // Where the original stops before the section and starts again after it, and the part of the re-made sound between.
  const headEnd = whole ? section.start + half : section.start + fade
  const tailStart = whole ? section.end - half : section.end - fade
  const midStart = whole && head ? section.start - half : 0
  const midEnd = whole ? (tail ? section.end + half : facts.duration) : remadeDuration
  const same = `aformat=sample_fmts=s16:sample_rates=${String(facts.rate)}:channel_layouts=${facts.layout}`
  const at = (seconds: number): string => seconds.toFixed(4)
  const graph = [`[1:a]${same},atrim=start=${at(midStart)}:end=${at(midEnd)},asetpts=PTS-STARTPTS[mid]`]
  if (head && tail) graph.push(`[0:a]${same},asplit=2[before][after]`)
  if (head) graph.push(`${tail ? '[before]' : `[0:a]${same},`}atrim=end=${at(headEnd)},asetpts=PTS-STARTPTS[head]`)
  if (tail) graph.push(`${head ? '[after]' : `[0:a]${same},`}atrim=start=${at(tailStart)},asetpts=PTS-STARTPTS[tail]`)
  const join = `acrossfade=d=${at(fade)}:c1=tri:c2=tri`
  if (head) graph.push(`[head][mid]${join}[${tail ? 'joined' : 'out'}]`)
  if (tail) graph.push(`${head ? '[joined]' : '[mid]'}[tail]${join}[out]`)
  return [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', original, '-i', remade,
    '-filter_complex', graph.join(';'), '-map', head || tail ? '[out]' : '[mid]', '-c:a', 'pcm_s16le', output,
  ]
}

/** Model-facing arguments. */
interface EditSoundArgs {
  prompt: string
  reference_audio: string
  change_only: unknown
  kind?: 'music' | 'sound_effects'
}

/**
 * Build the tool over the host services.
 * @param ctx - the plugin context carrying `generation`, `artefacts` and `workspaceRegistry`.
 * @param deps - how `ffmpeg` is found and run; the defaults use this computer.
 * @returns the registry-ready tool definition.
 */
export function createEditSoundTool(
  ctx: Context, deps: KeepDeps = { findFfmpeg, describe: describeFile, run: runProgram },
): ToolDefinition {
  return defineTool({
    name: EDIT_SOUND_TOOL,
    description: 'Change marked sections of a sound this project holds and store the result as a new sound artefact. '
      + 'Each section is re-made by a model that hears the rest of the sound, and the tool keeps the original audio everywhere outside the sections. '
      + 'Use it whenever the person asks to change, replace or fix part of a sound, and whenever a message ends with a tag of the form '
      + '`[notes reference_audio ID, change_only S E; S E]`: set `reference_audio` to that ID exactly as written, '
      + 'and give `change_only` one entry per `S E` pair in the same order, with `start` S, `end` E and a `prompt` '
      + 'written from the note of the same number that says what that part should sound like. Each section costs one generation.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'One short line saying what this is, for example "Rain loop with a thunderclap at 4 s". Shown beside the result.' },
      reference_audio: {
        type: 'string', required: true,
        description: 'The sound to change: an artefact id from a previous generation, or a path under the project such as "Sounds/2026-11-26_9f0a86a2.wav".',
      },
      change_only: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            start: { type: 'number', required: true, description: 'Where the section starts, in seconds from the start of the sound.' },
            end: { type: 'number', required: true, description: 'Where the section ends, in seconds from the start of the sound.' },
            prompt: { type: 'string', required: true, description: 'What this section should sound like.' },
          },
        },
        description: `The sections to re-make, 1 to ${String(MAX_SECTIONS)}. Everything outside them stays as it is.`,
      },
      kind: { type: 'string', enum: ['music', 'sound_effects'], description: 'What the sound is, when you know; it picks the model made for it.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true, description: 'The new sound\'s artefact id.' },
          mediaType: { type: 'string', required: true },
          path: { type: 'string', required: true, description: 'Absolute file path of the stored bytes.' },
          relPath: { type: 'string', required: true, description: 'Project-relative storage path.' },
          bytes: { type: 'integer', required: true },
          provider: { type: 'string', required: true, description: 'The backend that re-made the sections.' },
          model: { type: 'string', required: true, description: 'The model that re-made the sections.' },
        },
      },
      render: (_args, value) => [{
        type: 'text', text: `${value.mediaType} artefact ${value.id} (${String(value.bytes)} bytes, ${value.provider}/${value.model}) at ${value.path}`,
      }],
    },
    presentCall: args => ({ card: 'generic', title: `edit sound: ${args.prompt.length > 80 ? `${args.prompt.slice(0, 77)}...` : args.prompt}` }),
    async execute(args: EditSoundArgs, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error(`${EDIT_SOUND_TOOL} requires an agent session`)
      const session = agent.session
      const cwd = session.header.cwd
      if (cwd === undefined || cwd === '') throw new Error(`${EDIT_SOUND_TOOL}: the session has no working directory to store artefacts in`)
      const workspace = await ctx.workspaceRegistry.resolveByPath(cwd) ?? await ctx.workspaceRegistry.create(cwd)
      const source = await resolveInput(ctx, 'audio', args.reference_audio, workspace.path, EDIT_SOUND_TOOL)
      const program = await deps.findFfmpeg()
      if (program === undefined) {
        throw new Error(`${EDIT_SOUND_TOOL}: changing part of a sound needs the ffmpeg program, and this computer has none. `
          + 'Tell the person that installing ffmpeg (for example `brew install ffmpeg`) lets Studio change part of a sound.')
      }
      const facts = soundFacts(await deps.describe(program, source, exec.signal))
      if (facts === undefined) throw new Error(`${EDIT_SOUND_TOOL}: ${args.reference_audio} could not be read as a sound`)
      const sections = readSections(args.change_only, facts.duration)

      // Only a model whose inputs name a region can rewrite a section; the catalogue does not say which do, so each is asked.
      const unkeyed = new Set(ctx.generation.credentials().filter(row => !row.connected).map(row => row.backend))
      const ranked = ctx.generation.compatible(HEARS_A_SOUND)
        .filter(entry => !unkeyed.has(entry.backend))
        .sort((a, b) => sectionModelRank(a.model.id, args.kind) - sectionModelRank(b.model.id, args.kind))
        .slice(0, MAX_MODELS_ASKED)
      let entry: GenCatalogEntry | undefined
      for (const candidate of ranked) {
        const names = await ctx.generation.inputs({ backend: candidate.backend, model: candidate.model.id })
          .then(fields => new Set(fields.map(field => field.name)), () => new Set<string>())
        if (SECTION_FIELD_PAIRS.some(([from, to]) => names.has(from) && names.has(to))) {
          entry = candidate
          break
        }
      }
      if (entry === undefined) {
        throw new Error(`${EDIT_SOUND_TOOL}: no connected model can rewrite a section of a sound. `
          + 'Tell the person that connecting fal.ai under Models adds ones that can, and that the list refreshes when Models is opened.')
      }
      const used = entry
      const approval = (ctx as unknown as { get(service: string): unknown }).get('approval') as ApprovalFace | undefined
      await confirmPaidGeneration(approval, approvedModels(ctx.get('settings')), { agent, toolName: EDIT_SOUND_TOOL, callId: exec.callId, signal: exec.signal }, used)

      let turn = 0
      for (let index = session.events.length - 1; index >= 0; index -= 1) {
        const event = session.events[index]
        if (event?.type === 'tool/call' && event.data.callId === exec.callId) {
          turn = event.data.turn
          break
        }
      }
      const sourceTask = { turnSeq: turn, callId: exec.callId, toolName: EDIT_SOUND_TOOL }
      const settings: JsonValue = {
        prompt: args.prompt,
        reference_audio: args.reference_audio,
        change_only: sections.map(section => ({ ...section })),
        ...args.kind === undefined ? {} : { kind: args.kind },
      }
      const folder = await mkdtemp(join(tmpdir(), 'idealize-edit-sound-'))
      try {
        let bytes: Buffer
        try {
          let current = source
          for (const [index, section] of sections.entries()) {
            const upload = join(folder, `upload-${String(index)}.m4a`)
            await deps.run(program, uploadArguments(current, upload), exec.signal)
            const request: GenerationRequest = {
              schemaVersion: GENERATION_SCHEMA_VERSION,
              taskIntent: TASK_INTENT,
              requiredCapabilities: HEARS_A_SOUND,
              model: { backend: used.backend, model: used.model.id },
              prompt: section.prompt,
              settings: { prompt: section.prompt, [SECTION_START]: section.start, [SECTION_END]: section.end },
              attachments: [{ mediaType: 'audio/mp4', data: (await readFile(upload)).toString('base64') }],
              projectPath: workspace.path,
            }
            const result = await ctx.generation.generate(request, undefined, exec.signal)
            const output = result.outputs[0]
            if (output === undefined) throw new Error(`${used.model.name} returned no sound`)
            const remade = join(folder, `remade-${String(index)}`)
            await writeFile(remade, Buffer.from(output.data, 'base64'))
            const returned = soundFacts(await deps.describe(program, remade, exec.signal))
            if (returned === undefined) throw new Error(`${used.model.name} returned a file that could not be read as a sound`)
            const next = join(folder, `joined-${String(index)}.wav`)
            await deps.run(program, spliceArguments(current, remade, section, facts, returned.duration, next), exec.signal)
            current = next
          }
          bytes = await readFile(current)
        } catch (error) {
          const cause = error instanceof Error ? error.message : String(error)
          // The failure joins the session log so the Studio row shows the cause.
          try {
            session.append('artefact/failed', {
              artefactId: ArtefactId(randomUUID()),
              mediaType: 'audio/wav',
              workspaceId: workspace.id,
              sourceTask: { sessionId: session.header.id, ...sourceTask },
              error: `The sound could not be changed: ${cause}`,
            }, { ignorable: true })
          } catch {
            // Swallows the append failing on a disposed session; the rethrow below still reports the failure.
          }
          throw new Error(`${EDIT_SOUND_TOOL}: the sound could not be changed: ${cause}`, { cause: error })
        }
        const record = await ctx.artefacts.create({
          session,
          mediaType: 'audio/wav',
          bytes,
          settings,
          sourceTask,
          provenance: { provider: used.backend, model: used.model.id, workspaceId: workspace.id },
        })
        return {
          id: String(record.id),
          mediaType: record.mediaType,
          path: ctx.artefacts.resolve(record.id),
          relPath: record.storage.relPath,
          bytes: record.storage.bytes,
          provider: used.backend,
          model: used.model.id,
        }
      } finally {
        await rm(folder, { recursive: true, force: true })
      }
    },
  })
}
