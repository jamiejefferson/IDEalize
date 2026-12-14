/**
 * @idealize/gen-tools/tools — the three generation tools (`generate_image`,
 * `generate_video`, `generate_audio`): the Consumer role of the generation
 * seam, composed from a media agent preset so only Gallery / Sound Stage
 * sessions carry them (AC-06).
 *
 * Each call routes one task through `ctx.generation`: the media preset's
 * required capabilities filter the catalogue, the stored preset→model choice
 * (the `models` map of the `idealize-activity-pills` settings section) picks
 * the model, and a stored choice absent from the compatible catalogue falls
 * back to the first compatible entry — the stored value stays untouched, the
 * session logs `generation/rerouted`, and the tool result carries the same
 * notice (BRN routing rule). Zero compatible models is the BRN-09 unavailable
 * state: the call fails with the seam's recovery action.
 *
 * Results are committed through `ctx.artefacts` (bytes under the project,
 * durable record, `artefact/created`); a generation failure appends
 * `artefact/failed` carrying the adapter's GenerationError message (MOD-05)
 * and fails the call. `run_in_background: true` runs the generation as
 * `ctx.jobs` work and returns the job id immediately.
 * @module @idealize/gen-tools/tools
 */

import { randomUUID } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-session/types'
import type { CallId } from '@deepseek-ai/dsh-llm/brand'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ParameterPropertySpec, ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-workspace'
import { ArtefactId } from '@idealize/artefacts'
import type { ArtefactRecord } from '@idealize/artefacts'
import { GENERATION_SCHEMA_VERSION, isGenerationError, mediaModelFor, MEDIA_PRESETS } from '@idealize/generate'
import { speaks } from './sound-purpose.ts'
import type {
  ActivityModelsSectionFace,
  GenArtefact,
  GenAttachment,
  GenCatalogEntry,
  GenerationRequest,
  GenModality,
  MediaPresetDefinition,
} from '@idealize/generate'
import type { GenerationChoice, GenerationReroutedData } from './types.ts'
import { assertWithinCaps, confirmPaidGeneration } from './paid.ts'
import { approvedModels } from './approved.ts'
import type { ApprovalFace } from './paid.ts'
import { createTalkTools, TALK_SECTION } from './talk.ts'
import { createEditSoundTool } from './edit-sound.ts'
import { createEditVideoTool } from './edit-video.ts'
import { createInspectVideoTool, describeFile, seesPictures } from './inspect-video.ts'
import type { AttachmentsFace as SheetStore, SheetImage } from './inspect-video.ts'
import { checkGuide, keepOutside, readAreas, unchangedNotice } from './keep-outside.ts'
import type { KeepDeps } from './keep-outside.ts'
import { createSoundtrackTool, findFfmpeg, runProgram, STUDIO_SECTION } from './soundtrack.ts'

export { MAX_COUNT, MAX_SECONDS } from './paid.ts'
export type { GenerationChoice, GenerationReroutedData } from './types.ts'
export { createTalkTools, TALK_SECTION } from './talk.ts'
export {
  createEditSoundTool, EDIT_SOUND_TOOL, JOIN_FADE_S, MAX_SECTIONS, MIN_SECTION_S,
  readSections, sectionModelRank, soundFacts, spliceArguments, uploadArguments,
} from './edit-sound.ts'
export type { SoundFacts, SoundSection } from './edit-sound.ts'
export {
  CHECK_FRAME_WIDTH, CHECK_MOMENTS, checkMoments, CLIP_FADE_S, clipCheckGuide, clipFacts, clipModelRank, clipSheet, compareArguments,
  createEditVideoTool, cutArguments, EDIT_VIDEO_TOOL, FIRST_FRAME_SETTING, frameArguments, frameMasks, heldFrameArguments, heldMoments,
  joinClipArguments, joinFrames, LAST_FRAME_SETTING, MAX_CLIP_SECTION_S, MAX_CLIP_SECTIONS, MIN_CLIP_SECTION_S, MIN_SENT_S,
  readClipSections, SENT_SHORT_SIDE, sentSpan,
} from './edit-video.ts'
export type { CheckRows, ClipFacts, ClipSection, ClipSpan, JoinFrames } from './edit-video.ts'
export { createInspectVideoTool, frameTimes, INSPECT_TOOL, sheetArguments, videoFacts } from './inspect-video.ts'
export { createSoundtrackTool, findFfmpeg, joinArguments, SOUNDTRACK_TOOL, STUDIO_SECTION } from './soundtrack.ts'
export type { SoundtrackDeps } from './soundtrack.ts'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    generation: 'generation'
  }
}

/** Cordis plugin name. */
export const name = 'idealize-generation-tools'
/** Required services; settings and jobs stay optional (`ctx.get`). */
export const inject = ['tools', 'generation', 'artefacts', 'workspaceRegistry']

/** Plugin config. */
export interface Config {
  /** Expose `run_in_background` and accept background generations (default true). */
  enableRunInBackground?: boolean
}

/** Runtime schema for {@link Config}. */
export const Config: z<Config> = z.object({
  enableRunInBackground: z.boolean().default(true),
})

/** The activity preset settings section (that plugin owns the schema; the media choices share its `models` map). */
const ACTIVITY_NS = settingsNamespace('idealize-activity-pills')

/** The most models one task tries, so a broken network is not walked through the whole catalogue. */
const MAX_GENERATION_TRIES = 3

/** Failures that belong to the account, so every model on that service would fail the same way. */
const ACCOUNT_FAILURES: ReadonlySet<string> = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA'])

/**
 * Why a failed model hands its task on, in words for the person. A timeout stays,
 * because the provider may have finished and charged for the work.
 * @param error - what the generation threw.
 * @returns the clause; undefined when another model would not cure it.
 */
function whyMoved(error: unknown): string | undefined {
  if (!isGenerationError(error)) return undefined
  switch (error.code) {
    case 'MISSING_CREDENTIAL':
    case 'INVALID_CREDENTIAL':
    case 'AUTH': return 'has no working key.'
    case 'QUOTA': return 'has run out of credit.'
    case 'RATE_LIMIT': return 'is busy.'
    case 'INVALID_REQUEST': return 'cannot take this request.'
    case 'NO_MODEL':
    case 'NO_ADAPTER':
    case 'INCOMPATIBLE_MODEL': return 'is not available for this.'
    case 'PROVIDER_ERROR': return 'could not finish this.'
    default: return undefined
  }
}

/** Words in a model id that name one fixed operation on a picture, which ignores or narrows what the prompt asks for. */
const ONE_OPERATION = new RegExp([
  'segment|layer|perception|upscal|upsampl|background|rembg|birefnet|vector|svg|depth|mask|bbox',
  'try-?on|erase|remov|paint|expand|reframe|restor|esrgan|aura-sr|extract',
].join('|'))

/** Id segments that name a model which changes a picture as the prompt describes. */
const EDITS = /^(?:edit|edit-image|image-to-image)$/

/**
 * How well a model serves an ordinary request to change a picture: 2 for one
 * published for editing, 1 for one that says nothing, 0 for one that does a
 * single fixed operation such as cutting out an object or enlarging. Read from
 * the id, because services file all three under one category.
 * @param id - the model id.
 * @returns the rank.
 */
export function editRank(id: string): 0 | 1 | 2 {
  const segments = id.toLowerCase().split('/')
  if (EDITS.test(segments.at(-1) ?? '')) return 2
  // The first segment is the publisher, whose name says nothing about the model.
  return segments.slice(1).some(segment => ONE_OPERATION.test(segment)) ? 0 : 1
}

/**
 * The model nearest the one that cannot serve: the longest shared id, so a
 * picture-only model lands on its own family's prompt model. A picture model
 * that does one fixed operation comes after every other, and of two equally
 * near the one published for editing wins. Catalogue order breaks ties.
 * @param failed - the model that cannot serve.
 * @param pool - the models that could; never empty.
 * @returns the nearest.
 */
export function closestModel(failed: GenCatalogEntry, pool: readonly GenCatalogEntry[]): GenCatalogEntry | undefined {
  const shared = (one: GenCatalogEntry): number => {
    if (one.backend !== failed.backend) return -1
    const a = failed.model.id.split('/')
    const b = one.model.id.split('/')
    let count = 0
    while (count < a.length && count < b.length && a[count] === b[count]) count++
    return count
  }
  const nearer = (one: GenCatalogEntry, best: GenCatalogEntry): boolean => {
    const [a, b] = [one, best].map(entry => entry.model.artefact === 'image' ? editRank(entry.model.id) : 1) as [number, number]
    if ((a === 0) !== (b === 0)) return b === 0
    return shared(one) === shared(best) ? a > b : shared(one) > shared(best)
  }
  let best = pool[0]
  for (const one of pool) if (best === undefined || nearer(one, best)) best = one
  return best
}

/** One tool's identity and the prompt-adjacent settings it accepts. */
interface GenerationToolSpec {
  toolName: string
  artefact: GenArtefact
  description: string
  /** Additional model-facing parameters beyond `prompt`, merged into the stored generation settings. */
  extraParameters: Record<string, ParameterPropertySpec>
}

/**
 * How the composer's trailing settings tag maps onto the tool's arguments.
 * The person's message may end with a bracketed tag the composer appended
 * from its settings strip, and the tag's names are the wire names the model's
 * input schema uses, so every pair that is not one of the tool's own
 * parameters travels through `options` unchanged.
 */
const TAG_GUIDE = ' The message may end with a bracketed settings tag such as `[aspect 16:9, duration 8, resolution 1080p, generate_audio false]`: '
  + 'strip it from the prompt, map `aspect X` to `aspect`, `duration N` to `duration_s`, and pass every other `name value` pair as `options.name` under its own name, '
  + 'a numeric value as a number and `true`/`false` as a boolean.'

/** The `options` parameter every generation tool takes: the model's own inputs, passed through by name. */
const OPTIONS_PARAMETER: ParameterPropertySpec = {
  type: 'object',
  additionalProperties: true,
  description: 'Other inputs the model\'s input schema names, for example resolution "1080p", duration 45 or camera_fixed true; passed to the provider under their own names. Values are strings, numbers or booleans.',
}

/**
 * The `reference_image` parameter the image and video tools take: an existing
 * picture the generation starts from. An artefact id reaches any image the
 * project has generated, in this chat or another; a path reaches a file the
 * person dropped into the project folder.
 */
const REFERENCE_IMAGE_PARAMETER: ParameterPropertySpec = {
  type: 'string',
  description: 'Optional reference image the generation starts from: "attached" for the picture the person attached '
    + 'to their latest message in this chat ("attached:2" for its second picture), an artefact id from a previous generation '
    + '(any chat of this project), or a path under the project such as "Images/2026-09-08_ab12cd34.png". '
    + 'A video model animates it as the first frame; an image model uses it as the source picture.',
}

/**
 * The `change_only` parameter the image tool takes: the areas a person marked
 * on a picture they opened. Each area points at a thing. The tool compares the
 * result with the reference picture and keeps the change to those things, so
 * the model's care is not what keeps the rest unchanged.
 */
const CHANGE_ONLY_PARAMETER: ParameterPropertySpec = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      x: { type: 'number', required: true, description: 'Left edge, as a fraction of the picture\'s width from 0 to 1.' },
      y: { type: 'number', required: true, description: 'Top edge, as a fraction of the picture\'s height from 0 to 1.' },
      w: { type: 'number', required: true, description: 'Width, as a fraction of the picture\'s width.' },
      h: { type: 'number', required: true, description: 'Height, as a fraction of the picture\'s height.' },
    },
  },
  description: 'Optional areas of `reference_image` that point at the things to change, when the person marked parts of a picture. '
    + 'Each area is a pointer, not a boundary: change the whole thing it points at (all of the hair, the whole object), even where that thing runs past the area. '
    + 'The tool then keeps the change that starts inside each area and the reference picture\'s own pixels everywhere else. Needs `reference_image`.',
}

/**
 * How the notes a person drops on a picture map onto the tool's arguments.
 * The Studio view writes the tag; its numbers are passed through unchanged.
 */
const NOTES_GUIDE = ' A message that ends with a `[notes reference_image ID, change_only X Y W H; X Y W H]` tag comes from the person marking a picture: '
  + 'make one call with `reference_image` set to that ID exactly as written (an artefact id, or `attached:N` for a picture sent with the message) and one `change_only` area per `X Y W H` group, the numbers unchanged, '
  + 'and write a prompt that states every numbered change, naming the thing it applies to and where in the picture that thing sits. '
  + 'An area points at a thing: ask for the whole thing to change, and for everything else to stay exactly as it is, with the same framing and the same positions. '
  + 'When the result shows you each area before and after, check every note against it and call again for a note that was not made, as the result explains. '
  + 'The result also says when an area came back unchanged. Never report a note as made when you have not seen it made.'

const TOOL_SPECS: readonly GenerationToolSpec[] = [
  {
    toolName: 'generate_image',
    artefact: 'image',
    description: 'Generate a still image from a text prompt, optionally from a reference image. The result is stored as a project artefact '
      + '(its id stays valid across chats and modes) and the call returns the artefact id, media type, and file path.'
      + TAG_GUIDE + ' A `[N images]` tag maps to `count`.' + NOTES_GUIDE,
    extraParameters: {
      aspect: { type: 'string', description: 'Optional aspect ratio or size hint (for example "1:1", "16:9", "1024x1024"); passed to the provider as a generation setting.' },
      count: { type: 'integer', description: 'Optional number of images to make in one call, at most 8; passed to the provider as a generation setting.' },
      reference_image: REFERENCE_IMAGE_PARAMETER,
      change_only: CHANGE_ONLY_PARAMETER,
      options: OPTIONS_PARAMETER,
    },
  },
  {
    toolName: 'generate_video',
    artefact: 'video',
    description: 'Generate a video from a text prompt, optionally animating a reference image. The result is stored as a project artefact '
      + '(its id stays valid across chats and modes) and the call returns the artefact id, media type, and file path.'
      + TAG_GUIDE,
    extraParameters: {
      duration_s: { type: 'number', description: 'Optional target duration in seconds, at most 60; passed to the provider as a generation setting.' },
      reference_image: REFERENCE_IMAGE_PARAMETER,
      options: OPTIONS_PARAMETER,
    },
  },
  {
    toolName: 'generate_audio',
    artefact: 'audio',
    description: 'Generate audio from a text prompt. The result is stored as a project artefact '
      + '(its id stays valid across chats and modes) and the call returns the artefact id, media type, and file path. '
      + 'Set `kind` on every call: a speech model reads the prompt aloud word for word, so music and sound effects must never be sent as speech.'
      + TAG_GUIDE,
    extraParameters: {
      kind: {
        type: 'string',
        enum: ['music', 'sound_effects', 'speech'],
        description: 'What to make: `music` for a track or soundtrack, `sound_effects` for effects and ambience, '
          + '`speech` only when the prompt is the exact words to be spoken aloud.',
      },
      duration_s: { type: 'number', description: 'Optional target duration in seconds, at most 300; passed to the provider as a generation setting.' },
      lyrics: { type: 'string', description: 'Lyrics to sing, for music models that take them; structure tags such as [verse] and [chorus] are allowed. Leave it out for instrumental audio.' },
      options: OPTIONS_PARAMETER,
    },
  },
]

/** The most results of one call that are laid out for the chat's model to check. */
const MAX_CHECK_SHEETS = 2

/** Model-facing arguments shared by the three tools (each advertises its own subset). */
interface GenerationToolArgs {
  prompt: string
  aspect?: string
  count?: number
  duration_s?: number
  lyrics?: string
  kind?: 'music' | 'sound_effects' | 'speech'
  reference_image?: string
  change_only?: JsonValue
  options?: Record<string, JsonValue>
  run_in_background?: boolean
}

/** The image media types a reference file may carry, by extension. */
const IMAGE_TYPES_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** The attachment store's face, as far as a reference reads it. */
interface AttachmentsFace {
  readImage(ref: never, signal?: AbortSignal): Promise<{ data: Uint8Array; ref: { mediaType: string } }>
}

/** The name `ctx.artefacts` gives a file: a date, then the first eight characters of the artefact's id. */
const STORED_NAME = /^\d{4}-\d{2}-\d{2}_([0-9a-f]{8})\./

/** `attached` or `attached:N`: a picture the person attached in this chat. */
const ATTACHED = /^attached(?::(\d+))?$/i

/**
 * The picture a person attached in this chat: their latest message that
 * carries pictures (or a brief from another chat), and the Nth picture in it.
 * Attachments live in the app's own store under an opaque id, so the chat's
 * model sees the picture but has no path or artefact id to name it by.
 * @param ctx - the plugin context, for the attachment store.
 * @param toolName - the calling tool, for the refusal.
 * @param session - the chat whose messages are read.
 * @param reference - `attached` or `attached:N`, N counted from 1.
 * @returns the attachment, base64 encoded.
 * @throws when the chat has no attached picture, N is past the last one, or the store is not mounted.
 */
async function attachedImage(
  ctx: Context, toolName: string, session: Pick<Session, 'events'>, reference: string,
): Promise<GenAttachment> {
  const index = Number(ATTACHED.exec(reference)?.[1] ?? '1')
  const message = session.events.findLast(event => event.type === 'user/message'
    && (event.data.source.kind === 'user' || (event.data.source.kind as string) === 'chat-brief')
    && event.data.content.some(block => block.type === 'image'))
  if (message?.type !== 'user/message') {
    throw new Error(`${toolName}: reference_image "${reference}" names an attached picture, and nobody has attached one in this chat`)
  }
  const pictures = message.data.content.filter(block => block.type === 'image')
  const picture = pictures[index - 1]
  if (index < 1 || picture === undefined) {
    throw new Error(`${toolName}: reference_image "${reference}" asks for picture ${String(index)}, and the latest message with pictures has ${String(pictures.length)}`)
  }
  const store = (ctx as unknown as { get(service: string): unknown }).get('attachments') as AttachmentsFace | undefined
  if (store === undefined) throw new Error(`${toolName}: attached pictures can't be read right now; save the picture into the project and pass its path`)
  const stored = await store.readImage(picture.attachment as never)
  return { mediaType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') }
}

/**
 * Resolve a `reference_image` argument to the bytes a generation request
 * attaches: `attached` names a picture the person attached in this chat; an
 * artefact id names a stored image through `ctx.artefacts`; any
 * other value is a path under `projectPath`, and one that resolves outside it
 * is refused rather than read. The model produced the value, so every step
 * is checked.
 * @param ctx - the plugin context carrying `artefacts`.
 * @param toolName - the calling tool, for the refusal.
 * @param reference - the argument as the model sent it.
 * @param projectPath - the project the path form is fenced to.
 * @param session - the chat, whose attached pictures the `attached` form reads.
 * @returns the attachment, base64 encoded.
 * @throws when the id is unknown or not an image, the path leaves the project, the file is missing, or its type is not an image.
 */
export async function resolveReferenceImage(
  ctx: Context, toolName: string, reference: string, projectPath: string, session?: Pick<Session, 'events'>,
): Promise<GenAttachment> {
  if (session !== undefined && ATTACHED.test(reference.trim())) return attachedImage(ctx, toolName, session, reference.trim())
  const record = ctx.artefacts.get(ArtefactId(reference))
  if (record !== undefined) {
    if (!record.mediaType.startsWith('image/')) {
      throw new Error(`${toolName}: reference_image ${reference} is ${record.mediaType}, not an image`)
    }
    const bytes = await readFile(await ctx.artefacts.locate(record.id))
    return { mediaType: record.mediaType, data: bytes.toString('base64') }
  }
  const absolute = resolve(projectPath, reference)
  const escapes = (root: string, candidate: string): boolean => {
    const inside = relative(root, candidate)
    return inside === '' || inside.startsWith('..') || isAbsolute(inside)
  }
  // Judged as the filesystem has it when the file exists, so a project reached
  // through a symlink (macOS's /tmp) admits its own files and a symlink under
  // the project pointing out of it does not; a missing file is judged on the
  // path as written, and the read below reports it.
  let real: string | undefined
  try {
    real = await realpath(absolute)
  } catch {
    // Swallows the missing-file error: `real` stays undefined and readFile below names the failure.
  }
  if (real === undefined ? escapes(projectPath, absolute) : escapes(await realpath(projectPath), real)) {
    throw new Error(`${toolName}: reference_image must be "attached", an artefact id or a path inside the project; ${reference} is none of these`)
  }
  // A generated file's name carries the start of its artefact id, so a path from before a rename still names its picture.
  const named = real === undefined ? STORED_NAME.exec(basename(absolute))?.[1] : undefined
  const stored = named === undefined
    ? undefined
    : ctx.artefacts.list({ mediaType: 'image' }).find(one => one.id.startsWith(named)
      && ctx.workspaceRegistry.get(one.provenance.workspaceId)?.path === projectPath)
  if (stored !== undefined) return await resolveReferenceImage(ctx, toolName, String(stored.id), projectPath)
  const mediaType = IMAGE_TYPES_BY_EXTENSION[extname(absolute).toLowerCase()]
  if (mediaType === undefined) {
    throw new Error(`${toolName}: reference_image ${reference} is not a png, jpeg, webp or gif file`)
  }
  let bytes: Buffer
  try {
    bytes = await readFile(real ?? absolute)
  } catch (error) {
    throw new Error(`${toolName}: reference_image ${reference} could not be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  return { mediaType, data: bytes.toString('base64') }
}

/**
 * The `options` a call carries, validated at the model JSON boundary: every
 * value must be a string, number or boolean, since the provider's input
 * fields are scalars and a nested value would be refused far from its cause.
 * @param toolName - the calling tool, for the refusal.
 * @param options - the `options` argument as the model sent it.
 * @returns the scalar options, empty when none were sent.
 * @throws when a value is not a scalar.
 */
export function scalarOptions(toolName: string, options: Record<string, JsonValue> | undefined): Record<string, string | number | boolean> {
  const scalars: Record<string, string | number | boolean> = {}
  for (const [name, value] of Object.entries(options ?? {})) {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new Error(`${toolName}: options.${name} must be a string, number or boolean`)
    }
    scalars[name] = value
  }
  return scalars
}

/** One stored artefact as the canonical tool value reports it. */
const ARTEFACT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true, description: 'The artefact id; resolve it later with artefacts_get.' },
    mediaType: { type: 'string', required: true },
    path: { type: 'string', required: true, description: 'Absolute file path of the stored bytes.' },
    relPath: { type: 'string', required: true, description: 'Project-relative storage path.' },
    bytes: { type: 'integer', required: true },
    sha256: { type: 'string', required: true },
  },
} as const

/** The turn a call ran in, read from its own `tool/call` event; 0 when the call was dispatched outside a turn. */
function turnOf(session: Session, callId: CallId): number {
  for (let index = session.events.length - 1; index >= 0; index -= 1) {
    const event = session.events[index]
    if (event?.type === 'tool/call' && event.data.callId === callId) return event.data.turn
  }
  return 0
}

/**
 * Build the three generation tools over the host services.
 * @param ctx - the plugin context carrying `generation`, `artefacts`, `workspaceRegistry`, and optionally `settings` and `jobs`.
 * @param config - background-run gating.
 * @param deps - how `ffmpeg` is found and run for a marked picture; the defaults use this computer.
 * @returns the registry-ready tool definitions, one per artefact kind.
 */
export function createGenerationTools(
  ctx: Context, config: Config = {}, deps: KeepDeps = { findFfmpeg: () => findFfmpeg(), describe: describeFile, run: runProgram },
): ToolDefinition[] {
  const backgroundEnabled = config.enableRunInBackground ?? true
  return TOOL_SPECS.map((spec) => {
    const preset: MediaPresetDefinition | undefined = MEDIA_PRESETS.find(candidate => candidate.artefactType === spec.artefact)
    if (preset === undefined) {
      throw new Error(`gen-tools: no media preset produces the ${spec.artefact} artefact`)
    }
    return defineTool({
      name: spec.toolName,
      description: spec.description
        + (backgroundEnabled
          ? ' Set `run_in_background: true` for long generations: the call returns a job id immediately; read its outcome with `job_output` and stop it with `job_kill`.'
          : ''),
      parameters: {
        prompt: { type: 'string', required: true, description: 'What to generate.' },
        ...spec.extraParameters,
        ...backgroundEnabled ? {
          run_in_background: { type: 'boolean' as const, description: 'Run in the background and return a job id immediately.' },
        } : {},
      },
      output: {
        schema: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'background' },
                jobId: { type: 'string', required: true },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'foreground' },
                provider: { type: 'string', required: true, description: 'The backend that served the generation.' },
                model: { type: 'string', required: true, description: 'The model that served the generation.' },
                artefacts: { type: 'array', required: true, items: ARTEFACT_OUTPUT },
                notice: { type: 'string', description: 'Routing notice when the stored model was unavailable and a compatible one served instead.' },
                check: {
                  type: 'object',
                  additionalProperties: false,
                  description: 'A marked picture\'s result laid beside the original for the chat\'s model to check, when that model sees pictures.',
                  properties: {
                    guide: { type: 'string', required: true },
                    sheets: {
                      type: 'array',
                      required: true,
                      items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                          attachmentId: { type: 'string', required: true },
                          mediaType: { type: 'string', required: true },
                          bytes: { type: 'integer', required: true },
                          width: { type: 'integer', required: true },
                          height: { type: 'integer', required: true },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        },
        render: (_args, value) => {
          if (value.kind === 'background') {
            return [{ type: 'text', text: `started background generation job ${value.jobId}` }]
          }
          const lines = value.artefacts.map(artefact =>
            `${artefact.mediaType} artefact ${artefact.id} (${String(artefact.bytes)} bytes, ${value.provider}/${value.model}) at ${artefact.path}`)
          if (value.notice !== undefined) lines.unshift(value.notice)
          if (value.check === undefined) return [{ type: 'text', text: lines.join('\n') }]
          return [
            { type: 'text', text: [...lines, value.check.guide].join('\n') },
            ...value.check.sheets.map(sheet => ({ type: 'image' as const, attachment: sheet as never })),
          ]
        },
      },
      presentCall: args => ({
        card: 'generic',
        title: `${spec.toolName.replace('_', ' ')}: ${args.prompt.length > 80 ? `${args.prompt.slice(0, 77)}...` : args.prompt}`,
      }),
      async execute(args: GenerationToolArgs, exec) {
        const agent = exec.agent
        if (agent === undefined) throw new Error(`${spec.toolName} requires an agent session`)
        const session = agent.session
        const cwd = session.header.cwd
        if (cwd === undefined || cwd === '') {
          throw new Error(`${spec.toolName}: the session has no working directory to store artefacts in`)
        }

        assertWithinCaps(spec.toolName, spec.artefact, args)

        const workspace = await ctx.workspaceRegistry.resolveByPath(cwd) ?? await ctx.workspaceRegistry.create(cwd)
        // The model's own inputs first, so a named parameter wins over an
        // `options` entry of the same name.
        const settings: JsonValue = {
          ...scalarOptions(spec.toolName, args.options),
          prompt: args.prompt,
          ...args.aspect === undefined ? {} : { aspect: args.aspect },
          ...args.count === undefined ? {} : { count: args.count },
          ...args.duration_s === undefined ? {} : { duration_s: args.duration_s },
          ...args.lyrics === undefined ? {} : { lyrics: args.lyrics },
        }
        const sourceTask = { turnSeq: turnOf(session, exec.callId), callId: exec.callId, toolName: spec.toolName }
        // The reference travels as an attachment, not a setting: adapters pass
        // settings to the provider by name, and no provider takes a path. The
        // artefact record keeps the reference so the enlarged view can say
        // where a picture came from.
        const reference = args.reference_image === undefined || args.reference_image === ''
          ? undefined
          : await resolveReferenceImage(ctx, spec.toolName, args.reference_image, workspace.path, session)
        // A marked picture is merged into its original on this computer, so
        // both the original and the program are settled before anything is paid for.
        const areas = spec.artefact === 'image' ? readAreas(spec.toolName, args.change_only) : undefined
        let keep: ((output: GenAttachment, signal: AbortSignal) => Promise<GenAttachment>) | undefined
        // What the merge found undone: a note the model skipped is said in the result, not passed off as made.
        const unmade: string[] = []
        // Each result beside its original, for the chat's model to check the notes on.
        const sheets: Buffer[] = []
        if (areas !== undefined) {
          if (reference === undefined) {
            throw new Error(`${spec.toolName}: change_only marks areas of a picture, so it needs reference_image`)
          }
          const program = await deps.findFfmpeg()
          if (program === undefined) {
            throw new Error(`${spec.toolName}: keeping a change inside the marked areas needs the ffmpeg program, and this computer has none. `
              + 'Tell the person that installing ffmpeg (for example `brew install ffmpeg`) lets Studio change part of a picture.')
          }
          keep = async (output, signal) => {
            const kept = await keepOutside(deps, program, spec.toolName, reference, output, areas, signal)
            const skipped = unchangedNotice(kept.unchanged, areas.length)
            if (skipped !== undefined && !unmade.includes(skipped)) unmade.push(skipped)
            sheets.push(kept.sheet)
            return { mediaType: 'image/png', data: kept.data.toString('base64') }
          }
        }
        const merge = keep
        const recorded: JsonValue = reference === undefined
          ? settings
          : { ...settings, reference_image: args.reference_image ?? '', ...areas === undefined ? {} : { change_only: areas.map(area => ({ ...area })) } }
        // A service with no key stored still publishes its catalogue, and a
        // model there fails before it starts; the connected ones go first, and
        // only when none can do the work does the full list stay, so the
        // refusal names the missing key.
        const face = ctx.get('settings')?.get(ACTIVITY_NS) as ActivityModelsSectionFace | undefined
        const { model: stored, own } = mediaModelFor(face, session.events, preset.id)
        const every: GenCatalogEntry[] = ctx.generation.compatible(preset.requiredCapabilities)
        // A speech model reads its prompt aloud, so it only ever serves a call
        // for speech, and a call for speech only ever runs on one. A call that
        // names no kind is for speech when the person's own choice is a speech model.
        const chosen = stored === null
          ? undefined
          : every.find(entry => entry.backend === stored.backend && entry.model.id === stored.model)
        const spoken = args.kind === 'speech' || (args.kind === undefined && chosen !== undefined && speaks(chosen.model))
        const compatible = spec.artefact === 'audio' ? every.filter(entry => speaks(entry.model) === spoken) : every
        if (compatible.length === 0 && every.length > 0) {
          throw new Error(`${spec.toolName}: no connected model makes ${spoken ? 'speech' : 'music or sound effects'}; ask the person to connect one under Models`)
        }
        const unkeyed = new Set(ctx.generation.credentials().filter(row => !row.connected).map(row => row.backend))
        // A model that starts from a picture (image-to-image, image-to-video)
        // cannot run on a prompt alone, and a prompt-only model would drop the
        // picture a call carries; each is passed over for the other's call.
        const provided: GenModality[] = reference === undefined ? ['text'] : ['text', 'image']
        const runnable = (candidate: GenCatalogEntry): boolean =>
          (candidate.model.requiredInputs ?? []).every(modality => provided.includes(modality))
          && (reference === undefined || candidate.model.inputModalities.includes('image'))
        const keyed = compatible.filter(entry => !unkeyed.has(entry.backend))
        const candidates: GenCatalogEntry[] = keyed.some(runnable) ? keyed : compatible
        const able = candidates.filter(runnable)
        // With no choice stored, a picture is never handed to a model that does one fixed operation while another can edit it.
        const first = able.find(entry => reference === undefined || spec.artefact !== 'image' || editRank(entry.model.id) > 0) ?? able[0]
        if (first === undefined) {
          const availability = ctx.generation.availability(preset.requiredCapabilities)
          const recovery = availability.state === 'unavailable' ? ` ${availability.recovery}` : ''
          throw new Error(`no compatible ${spec.artefact} generation model is available.${recovery}`)
        }

        const storedEntry = stored === null
          ? undefined
          : candidates.find(entry => entry.backend === stored.backend && entry.model.id === stored.model)
        // Named to the person when the task runs on a model they did not choose.
        const notes: string[] = []
        const moved = (from: GenCatalogEntry, to: GenCatalogEntry, reason: string, cause?: string): void => {
          const data: GenerationReroutedData = {
            presetId: preset.id,
            artefact: spec.artefact,
            stored: { backend: from.backend, model: from.model.id },
            used: { backend: to.backend, model: to.model.id },
            reason,
            ...cause === undefined ? {} : { cause },
            callId: exec.callId,
          }
          session.append('generation/rerouted', data, { ignorable: true })
          notes.push(reason)
        }
        const replacement = async (failed: GenCatalogEntry, pool: readonly GenCatalogEntry[]): Promise<GenCatalogEntry | undefined> => {
          if (pool.length === 0) return undefined
          return await ctx.waterfall('generation/replace-model', { session, presetId: preset.id, failed, candidates: pool }, () => Promise.resolve(closestModel(failed, pool)))
        }
        // A model that needs a picture the call does not carry, or cannot take
        // the picture it does carry, is swapped before anything is sent.
        const needsPicture = storedEntry !== undefined && !runnable(storedEntry) ? storedEntry : undefined
        const instead = needsPicture === undefined ? undefined : await replacement(needsPicture, candidates.filter(runnable))
        if (needsPicture !== undefined && instead === undefined) {
          throw new Error(reference === undefined
            ? `${spec.toolName}: ${needsPicture.model.name} starts from a picture; pass reference_image, `
              + 'or ask the person to choose a model that starts from a prompt under Models'
            : `${spec.toolName}: no connected ${spec.artefact} model can start from a picture; `
              + 'ask the person to connect one under Models, or generate from the prompt alone')
        }
        const fallback = instead ?? storedEntry ?? first
        // The router may move this one call to a model the person rated for the work the prompt asks for.
        const choice: GenerationChoice = {
          session, presetId: preset.id, artefact: spec.artefact, prompt: args.prompt,
          candidates: candidates.filter(runnable), hasReference: reference !== undefined,
        }
        let offered = fallback
        try {
          // A model the person picked for this chat is an instruction, so nothing is asked to better it.
          if (!own || stored === null) offered = await ctx.waterfall('generation/choose-model', choice, () => Promise.resolve(fallback))
        } catch (error) {
          // A chooser that fails never fails the generation: the call runs on the stored choice.
          ctx.logger.warn(`${spec.toolName}: choosing a model failed, the stored choice runs: ${String(error)}`)
        }
        const entry = choice.candidates.find(one => one.backend === offered.backend && one.model.id === offered.model.id) ?? fallback
        if (needsPicture !== undefined) {
          // A family's picture and prompt models can share one name, so "changed to X" alone would read as no change.
          moved(needsPicture, entry, reference !== undefined
            ? (needsPicture.model.name === entry.model.name
              ? `The prompt version of ${entry.model.name} can't start from a picture. Changed to its picture version.`
              : `${needsPicture.model.name} can't start from a picture. Changed to ${entry.model.name}, which can.`)
            : needsPicture.model.requiredInputs?.includes('audio') === true || needsPicture.model.requiredInputs?.includes('video') === true
              ? `${needsPicture.model.name} changes a ${spec.artefact === 'video' ? 'clip' : 'sound'} it is given, and this call has none. `
                + `Changed to ${entry.model.name}, which starts from a prompt.`
              : needsPicture.model.name === entry.model.name
                ? `The picture version of ${entry.model.name} needs a starting picture, and this has none. Changed to its prompt version.`
                : `${needsPicture.model.name} needs a starting picture, and this has none. Changed to ${entry.model.name}, which starts from a prompt.`)
        }
        let notice: string | undefined
        if (stored !== null && storedEntry === undefined) {
          // The person's choice makes the other kind of sound: say so in their words.
          const otherKind = chosen !== undefined && spec.artefact === 'audio' && speaks(chosen.model) !== spoken
          const kindReason = `${chosen?.model.name ?? stored.model} ${spoken ? 'does not make speech' : 'reads text aloud'}. `
            + `Changed to ${entry.model.name} for this ${spoken ? 'speech' : args.kind === 'sound_effects' ? 'sound effect' : 'music'}.`
          notice = otherKind
            ? kindReason
            : `the stored ${preset.id} model ${stored.backend}/${stored.model} is unavailable; this task ran on ${entry.backend}/${entry.model.id}`
          const rerouted: GenerationReroutedData = {
            presetId: preset.id,
            artefact: spec.artefact,
            stored,
            used: { backend: entry.backend, model: entry.model.id },
            reason: otherKind ? kindReason : 'the stored model is not in the current compatible catalogue',
            ...otherKind ? { callId: exec.callId } : {},
          }
          session.append('generation/rerouted', rerouted, { ignorable: true })
        }

        const approval = (ctx as unknown as { get(service: string): unknown }).get('approval') as ApprovalFace | undefined
        await confirmPaidGeneration(approval, approvedModels(ctx.get('settings')), { agent, toolName: spec.toolName, callId: exec.callId, signal: exec.signal }, entry)

        const request: GenerationRequest = {
          schemaVersion: GENERATION_SCHEMA_VERSION,
          taskIntent: preset.taskIntent,
          requiredCapabilities: preset.requiredCapabilities,
          model: { backend: entry.backend, model: entry.model.id },
          prompt: args.prompt,
          settings,
          ...reference === undefined ? {} : { attachments: [reference] },
          projectPath: workspace.path,
        }

        let used = entry
        const run = async (signal: AbortSignal): Promise<ArtefactRecord[]> => {
          let result
          let outputs: readonly GenAttachment[]
          const tried = [entry]
          try {
            for (;;) {
              try {
                const attempt: GenerationRequest = { ...request, model: { backend: used.backend, model: used.model.id } }
                result = await ctx.generation.generate(attempt, undefined, signal)
                break
              } catch (error) {
                // A refused or failing model hands the task on, so the person gets the piece and not the error.
                const why = signal.aborted || tried.length >= MAX_GENERATION_TRIES ? undefined : whyMoved(error)
                if (why === undefined) throw error
                const accountWide = isGenerationError(error) && ACCOUNT_FAILURES.has(error.code)
                const failed = used
                const pool = choice.candidates
                  .filter(one => !tried.some(model => model.backend === one.backend && model.model.id === one.model.id))
                  .filter(one => !(accountWide && one.backend === failed.backend))
                const next = await replacement(failed, pool)
                if (next === undefined) throw error
                moved(failed, next, `${failed.model.name} ${why} Changed to ${next.model.name}.`, error instanceof Error ? error.message : String(error))
                used = next
                tried.push(next)
              }
            }
            outputs = merge === undefined ? result.outputs : await Promise.all(result.outputs.map(output => merge(output, signal)))
          } catch (error) {
            // MOD-05: the failure joins the session log with the adapter's cause;
            // the artefact store cannot log it because no bytes ever reached it.
            try {
              session.append('artefact/failed', {
                artefactId: ArtefactId(randomUUID()),
                mediaType: used.model.outputMediaTypes[0] ?? `${spec.artefact}/*`,
                workspaceId: workspace.id,
                // `ctx.artefacts.create` stamps the session id itself; a
                // failure never reaches the store, so the event carries it.
                sourceTask: { sessionId: session.header.id, ...sourceTask },
                error: error instanceof Error ? error.message : String(error),
              }, { ignorable: true })
            } catch {
              // Swallows the append failing on a disposed session; the rethrow
              // below still reports the generation failure to the caller.
            }
            throw error
          }
          const records: ArtefactRecord[] = []
          for (const output of outputs) {
            records.push(await ctx.artefacts.create({
              session,
              mediaType: output.mediaType,
              bytes: Buffer.from(output.data, 'base64'),
              settings: recorded,
              sourceTask,
              provenance: { provider: result.backend, model: result.model, workspaceId: workspace.id },
            }))
          }
          return records
        }

        if (args.run_in_background === true) {
          // Undeclared keys are allowed, so schema omission also needs enforcement.
          if (!backgroundEnabled) {
            throw new Error('run_in_background is disabled for this deployment (enableRunInBackground: false)')
          }
          const jobs = ctx.get('jobs')
          if (jobs === undefined) {
            throw new Error('background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs')
          }
          const controller = new AbortController()
          const jobId = jobs.start({
            kind: 'generation',
            label: `${spec.toolName}: ${args.prompt}`,
            owner: agent,
            run: () => ({
              cancel: () => {
                controller.abort()
              },
              done: run(controller.signal).then(
                records => ({
                  status: 'completed' as const,
                  detail: `${String(records.length)} artefact(s)`,
                  output: [...unmade, ...records.map(record =>
                    `${record.mediaType} artefact ${record.id} at ${record.storage.relPath}`)].join('\n'),
                }),
                (error: unknown) => ({
                  status: controller.signal.aborted ? 'killed' as const : 'failed' as const,
                  detail: error instanceof Error ? error.message : String(error),
                }),
              ),
            }),
          })
          return { kind: 'background' as const, jobId: String(jobId) }
        }

        const records = await run(exec.signal)
        // A count of changed pixels cannot tell whether a note was made well, so a model that sees pictures is shown the result.
        const shown: SheetImage[] = []
        const attachments = (ctx as unknown as { get(service: string): unknown }).get('attachments') as Partial<SheetStore> | undefined
        if (areas !== undefined && sheets.length > 0 && attachments?.saveImage !== undefined && await seesPictures(ctx, exec)) {
          try {
            for (const sheet of sheets.slice(0, MAX_CHECK_SHEETS)) {
              const saved = await attachments.saveImage({ data: sheet, mediaType: 'image/png', name: 'notes-check.png' })
              const { attachmentId, mediaType, bytes, width, height } = saved
              shown.push({ attachmentId, mediaType, bytes, width, height })
            }
          } catch {
            // A sheet that cannot be stored leaves the result as it was; the pixel check below still speaks.
            shown.length = 0
          }
        }
        return {
          kind: 'foreground' as const,
          provider: used.backend,
          model: used.model.id,
          artefacts: records.map(record => ({
            id: String(record.id),
            mediaType: record.mediaType,
            path: ctx.artefacts.resolve(record.id),
            relPath: record.storage.relPath,
            bytes: record.storage.bytes,
            sha256: record.storage.sha256,
          })),
          ...notice === undefined && notes.length === 0 && unmade.length === 0
            ? {}
            : { notice: [notice, ...notes, ...unmade].filter(line => line !== undefined).join(' ') },
          ...areas === undefined || shown.length === 0 ? {} : { check: { guide: checkGuide(areas.length), sheets: shown } },
        }
      },
    })
  })
}

/**
 * Register the three generation tools, the soundtrack tool and the chat-to-chat tools.
 * @param ctx - the plugin context.
 * @param config - background-run gating.
 */
export function apply(ctx: Context, config: Config = {}): void {
  for (const tool of createGenerationTools(ctx, config)) {
    ctx.effect(() => ctx.tools.register(tool), `gen-tools: ${tool.name}`)
  }
  // A generating chat has no shell, so joining a clip and a sound is a tool of its own.
  const soundtrack = createSoundtrackTool(ctx)
  ctx.effect(() => ctx.tools.register(soundtrack), `gen-tools: ${soundtrack.name}`)
  // Changing part of a sound is a job of its own: one generation per marked section, joined back on this computer.
  const editSound = createEditSoundTool(ctx)
  ctx.effect(() => ctx.tools.register(editSound), `gen-tools: ${editSound.name}`)
  // So is changing part of a clip: each section is cut out, re-made and put back between the original's frames.
  const editVideo = createEditVideoTool(ctx)
  ctx.effect(() => ctx.tools.register(editVideo), `gen-tools: ${editVideo.name}`)
  // It writes a soundtrack's prompt without seeing the clip, so it is given the length and the frames.
  const inspect = createInspectVideoTool(ctx)
  ctx.effect(() => ctx.tools.register(inspect), `gen-tools: ${inspect.name}`)
  // A generating chat has no shell, so it reaches other chats through these.
  for (const tool of createTalkTools(ctx)) {
    ctx.effect(() => ctx.tools.register(tool), `gen-tools: ${tool.name}`)
  }
  const prompt = (ctx as unknown as { get(name: string): unknown }).get('systemPrompt') as {
    section(section: typeof TALK_SECTION | typeof STUDIO_SECTION): () => void
  } | undefined
  if (prompt !== undefined) {
    ctx.effect(() => prompt.section(TALK_SECTION), 'gen-tools: talk section')
    ctx.effect(() => prompt.section(STUDIO_SECTION), 'gen-tools: studio section')
  }
}
