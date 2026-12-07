/**
 * `edit_video`: re-make marked sections of a clip and keep the rest. A person
 * opens a clip in Studio, drags along its filmstrip to mark a section, or
 * clicks the picture to point at one thing at one moment, and writes a note
 * on each (JJ, 2 Dec 2026: "the agent needs to then deliver the new version
 * being careful to only change the selected elements").
 *
 * Each section is cut out with a little of the clip around it and sent to a
 * model that edits a clip it is given. No model is trusted to leave the rest
 * alone: the bundled `ffmpeg` puts the re-made frames back between the
 * original's frames with a short dissolve at each join, and the original
 * sound stays on its own track. When a note points at a place in the picture,
 * each re-made frame is compared with the original frame and only the change
 * that starts at that place is taken, as for a marked picture.
 * @module @idealize/gen-tools/edit-video
 */

import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { JsonValue } from '@deepseek-ai/dsh-session/types'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-workspace'
import { ArtefactId } from '@idealize/artefacts'
import { GENERATION_SCHEMA_VERSION } from '@idealize/generate'
import type { CapabilityRequirement, GenerationRequest } from '@idealize/generate'
import { approvedModels } from './approved.ts'
import { describeFile, seesPictures, videoFacts } from './inspect-video.ts'
import type { AttachmentsFace, SheetImage } from './inspect-video.ts'
import { changeMask, compareSize, decodePng, encodePng, readAreas } from './keep-outside.ts'
import type { ChangeMask, KeepDeps, PictureArea, PictureSize, Raster } from './keep-outside.ts'
import { confirmPaidGeneration } from './paid.ts'
import type { ApprovalFace } from './paid.ts'
import { findFfmpeg, resolveInput, runProgram } from './soundtrack.ts'

/** The tool's name, as the model calls it. */
export const EDIT_VIDEO_TOOL = 'edit_video'

/** The most sections one call may re-make; each one is a video generation. */
export const MAX_CLIP_SECTIONS = 4

/** The shortest section, in seconds, a call may mark. */
export const MIN_CLIP_SECTION_S = 0.4

/** The longest section, in seconds, a call may mark: the editing models take clips of about this length. */
export const MAX_CLIP_SECTION_S = 10

/** The shortest piece of clip a model is sent, in seconds; the editing models refuse less. */
export const MIN_SENT_S = 3.2

/** How long the dissolve at each join lasts, in seconds. */
export const CLIP_FADE_S = 0.25

/** The shorter side, in pixels, of the piece a model is sent; the editing models refuse smaller frames. */
export const SENT_SHORT_SIDE = 720

/** The frame rate assumed for a clip whose own cannot be read. */
const FALLBACK_FPS = 30

/** The setting that carries the frame a re-made piece opens on; the queue adapter gives it the endpoint's own name. */
export const FIRST_FRAME_SETTING = 'first_frame_url'

/** The setting that carries the frame a re-made piece closes on. */
export const LAST_FRAME_SETTING = 'last_frame_url'

/** What a model must do to be considered: make a clip from words and a clip it is given. */
const SEES_A_CLIP: readonly CapabilityRequirement[] = [{ operation: 'generate', artefact: 'video', inputModalities: ['text', 'video'] }]

/** The task a request states, beside `generate-video` for a clip made from words or a picture. */
const TASK_INTENT = 'edit-video'

/** One marked section: where it starts and ends in seconds, what to make there, and the place in the picture it points at. */
export interface ClipSection {
  start: number
  end: number
  prompt: string
  area?: PictureArea
}

/** What the join needs to know about the clip: its length, frame size and frame rate. */
export interface ClipFacts extends PictureSize {
  duration: number
  fps: number
}

/** A stretch of the clip in seconds. */
export interface ClipSpan {
  start: number
  end: number
}

/**
 * Read a clip's length, frame size and frame rate from `ffmpeg -i` output.
 * @param text - what `ffmpeg` printed.
 * @returns the facts, or undefined when the output names no picture.
 */
export function clipFacts(text: string): ClipFacts | undefined {
  const facts = videoFacts(text)
  if (facts?.width === undefined || facts.height === undefined) return undefined
  const fps = facts.fps !== undefined && facts.fps > 0 ? facts.fps : FALLBACK_FPS
  return { duration: facts.duration_s, width: facts.width, height: facts.height, fps }
}

/**
 * The sections one call carries, validated at the model JSON boundary and cut to the clip's length.
 * @param raw - the `change_only` argument as the model sent it.
 * @param duration - the clip's length in seconds.
 * @returns the sections, in the order given.
 * @throws when the value is not a list of one to {@link MAX_CLIP_SECTIONS} sections inside the clip, each with its own prompt.
 */
export function readClipSections(raw: unknown, duration: number): ClipSection[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CLIP_SECTIONS) {
    throw new Error(`${EDIT_VIDEO_TOOL}: change_only must list 1 to ${String(MAX_CLIP_SECTIONS)} sections`)
  }
  return raw.map((entry: unknown, index) => {
    const { start, end, prompt, area } = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
    const which = `change_only section ${String(index + 1)}`
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end) || start < 0) {
      throw new Error(`${EDIT_VIDEO_TOOL}: ${which} needs start and end in seconds, with start at 0 or later`)
    }
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      throw new Error(`${EDIT_VIDEO_TOOL}: ${which} needs its own prompt saying what that part should become`)
    }
    const cut = Math.min(end, duration)
    if (cut - start < MIN_CLIP_SECTION_S) {
      throw new Error(`${EDIT_VIDEO_TOOL}: ${which} must cover at least ${String(MIN_CLIP_SECTION_S)} s of the clip, which is ${duration.toFixed(2)} s long`)
    }
    if (cut - start > MAX_CLIP_SECTION_S) {
      throw new Error(`${EDIT_VIDEO_TOOL}: ${which} is ${(cut - start).toFixed(1)} s long, and one section can be at most ${String(MAX_CLIP_SECTION_S)} s. `
        + 'Tell the person to mark a shorter section, or two sections one after the other.')
    }
    const marked = area === undefined || area === null ? undefined : readAreas(EDIT_VIDEO_TOOL, [area])?.[0]
    return { start, end: cut, prompt: prompt.trim(), ...marked === undefined ? {} : { area: marked } }
  })
}

/**
 * The piece of the clip that is re-made for one section: the section, widened
 * about its middle to the length the editing models accept, kept inside the
 * clip. The whole piece is re-made and put back. The first build used only the
 * section's frames out of it, and a model that moves a thing from the piece's
 * first frame then met the original part-way through: the dissolve showed the
 * thing twice, see-through (JJ, 4 Dec 2026, the "replicated rabbit").
 * @param section - the section's start and end in seconds.
 * @param duration - the clip's length in seconds.
 * @returns the piece's start and end in seconds.
 */
export function sentSpan(section: ClipSpan, duration: number): ClipSpan {
  const wanted = Math.max(section.end - section.start, MIN_SENT_S)
  const length = Math.min(wanted, duration)
  const centred = (section.start + section.end) / 2 - length / 2
  const start = Math.min(Math.max(0, centred), duration - length)
  return { start, end: start + length }
}

/**
 * The order clip-editing models are tried in: the ones that take a clip at
 * its own size and length first, and a model that shrinks or shortens what it
 * is given last.
 * @param id - the model's id.
 * @returns a rank, lower first.
 */
export function clipModelRank(id: string): number {
  if (id.includes('grok')) return 9
  if (id.includes('/4k/')) return 6
  if (id.includes('kling/v4/')) return 0
  if (id.includes('/pro/')) return 1
  if (id.includes('kling')) return 2
  if (id.includes('wan') || id.includes('gemini')) return 3
  return 4
}

/** A number of seconds as `ffmpeg` reads it. */
const at = (seconds: number): string => seconds.toFixed(4)

/**
 * The `ffmpeg` arguments that cut the piece a model is sent: the picture
 * alone, at a size the editing models accept.
 * @param input - the clip as it stands.
 * @param span - the piece's start and end in seconds.
 * @param size - the clip's frame size.
 * @param output - where the `.mp4` piece is written.
 * @returns the argument list.
 */
export function cutArguments(input: string, span: ClipSpan, size: PictureSize, output: string): string[] {
  const grow = Math.max(1, SENT_SHORT_SIDE / Math.min(size.width, size.height))
  const even = (value: number): string => String(Math.round(value * grow / 2) * 2)
  return [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-ss', at(span.start), '-t', at(span.end - span.start), '-i', input,
    '-an', '-vf', `scale=${even(size.width)}:${even(size.height)}:flags=lanczos,format=yuv420p`,
    '-c:v', 'h264_videotoolbox', '-q:v', '62', '-allow_sw', '1', '-movflags', '+faststart', output,
  ]
}

/** The frames of the clip one section's join touches. */
export interface JoinFrames {
  /** The first frame of the re-made stretch, dissolve included. */
  from: number
  /** The frame after the last of the re-made stretch, or undefined when it runs to the clip's end. */
  to: number | undefined
  /** Frames each dissolve lasts; 0 at an end of the clip, where there is nothing to dissolve from. */
  headFade: number
  tailFade: number
  /** The first frame of the piece the model was sent. */
  sent: number
}

/**
 * Where one piece's join falls, in frames. The piece is put back whole, and
 * each dissolve lies inside it, over the frames nearest the end the model was
 * told to hold, so the two pictures it blends show the same thing.
 * @param span - the piece the model was sent.
 * @param facts - the clip's length and frame rate.
 * @returns the frames.
 */
export function joinFrames(span: ClipSpan, facts: Pick<ClipFacts, 'duration' | 'fps'>): JoinFrames {
  const frame = (seconds: number): number => Math.round(seconds * facts.fps)
  const start = frame(span.start)
  const end = frame(span.end)
  // No dissolve is longer than a third of the piece.
  const fade = Math.max(1, Math.min(Math.round(CLIP_FADE_S * facts.fps), Math.floor((end - start) / 3)))
  const head = start > 0
  const tail = end < frame(facts.duration)
  return {
    from: start,
    to: tail ? end : undefined,
    headFade: head ? fade : 0,
    tailFade: tail ? fade : 0,
    sent: start,
  }
}

/**
 * The moments of the two frames a re-made piece is told to hold: the piece's
 * first frame and its last. An end of the piece that is an end of the clip has
 * nothing to meet, so the model is left free there.
 * @param span - the piece the model is sent.
 * @param facts - the clip's length and frame rate.
 * @returns the moments in seconds; undefined where there is no join.
 */
export function heldMoments(span: ClipSpan, facts: Pick<ClipFacts, 'duration' | 'fps'>): { first?: number; last?: number } {
  const frames = joinFrames(span, facts)
  return {
    ...frames.headFade > 0 ? { first: frames.from / facts.fps } : {},
    ...frames.to === undefined ? {} : { last: (frames.to - 1) / facts.fps },
  }
}

/**
 * The `ffmpeg` arguments that write one frame of the clip at its own size, as the JPEG a model is told to hold.
 * @param input - the clip as it stands.
 * @param moment - the frame's time in seconds.
 * @param size - the clip's frame size.
 * @param output - where the `.jpg` is written.
 * @returns the argument list.
 */
export function heldFrameArguments(input: string, moment: number, size: PictureSize, output: string): string[] {
  const grow = Math.max(1, SENT_SHORT_SIDE / Math.min(size.width, size.height))
  const even = (value: number): string => String(Math.round(value * grow / 2) * 2)
  return [
    '-y', '-hide_banner', '-loglevel', 'error', '-ss', at(moment), '-i', input, '-an',
    '-vf', `scale=${even(size.width)}:${even(size.height)}:flags=lanczos`, '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '2', output,
  ]
}

/**
 * The filter chain that brings what a model returned onto the clip's own
 * frames: stretched to the length of the piece it was sent, at the clip's
 * frame rate and size, starting at the first frame the join uses, and held on
 * its last frame for as long as the join needs.
 * @param frames - where the join falls.
 * @param facts - the clip's frame size and rate.
 * @param stretch - the sent piece's length divided by the returned clip's length.
 * @param size - the size wanted, the clip's own unless frames are being compared.
 * @returns the chain, without labels.
 */
function remadeChain(frames: JoinFrames, facts: ClipFacts, stretch: number, size: PictureSize): string {
  return [
    `setpts=${stretch.toFixed(6)}*(PTS-STARTPTS)`,
    `fps=${String(facts.fps)}`,
    `trim=start_frame=${String(frames.from - frames.sent)}`,
    'setpts=PTS-STARTPTS',
    `scale=${String(size.width)}:${String(size.height)}:flags=lanczos`,
    'tpad=stop=-1:stop_mode=clone',
  ].join(',')
}

/** The original's frames a join re-makes, as a trim. */
const stretchTrim = (frames: JoinFrames): string =>
  `trim=start_frame=${String(frames.from)}${frames.to === undefined ? '' : `:end_frame=${String(frames.to)}`},setpts=PTS-STARTPTS`

/**
 * The `ffmpeg` arguments that write the frames to compare as numbered PNGs at
 * the comparison size: the original's, or what a model returned brought onto
 * the same frames.
 * @param input - the clip as it stands, or what the model returned.
 * @param frames - where the join falls.
 * @param facts - the clip's frame size and rate.
 * @param pattern - the numbered file pattern, such as `…/o-%05d.png`.
 * @param remade - for the returned clip: its stretch and how many frames to write.
 * @returns the argument list.
 */
export function compareArguments(
  input: string, frames: JoinFrames, facts: ClipFacts, pattern: string, remade?: { stretch: number; count: number },
): string[] {
  const small = compareSize(facts)
  const chain = remade === undefined
    ? `fps=${String(facts.fps)},${stretchTrim(frames)},scale=${String(small.width)}:${String(small.height)}:flags=area`
    : remadeChain(frames, facts, remade.stretch, small)
  return [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-an',
    '-vf', `${chain},format=rgba`,
    ...remade === undefined ? [] : ['-frames:v', String(remade.count)],
    '-c:v', 'png', '-start_number', '0', pattern,
  ]
}

/**
 * Where each compared frame takes the re-made picture: the change that starts
 * at the marked place, followed through every strongly changed pixel touching
 * it, with the frame before and after joined in so the edge does not flicker.
 * @param originals - the original's frames as PNG files, in order.
 * @param remades - the re-made frames as PNG files, in the same order.
 * @param area - the place in the picture the note points at.
 * @returns one grey PNG a frame, white where the re-made picture is taken.
 */
export function frameMasks(originals: readonly Uint8Array[], remades: readonly Uint8Array[], area: PictureArea): Buffer[] {
  // A thing that moves leaves the marked place, so each frame also starts from where the change was in the frame before.
  const compared: ChangeMask[] = []
  for (const [index, bytes] of originals.entries()) {
    const before = compared[index - 1]
    const carried = before?.followed === true ? before.mask : undefined
    compared.push(changeMask(decodePng(bytes), decodePng(remades[index] as Uint8Array), [area], carried))
  }
  // A frame where nothing changed at the place keeps the original, unless no frame shows a change to follow:
  // then the marked rectangle is taken throughout, as for a picture.
  const anyFollowed = compared.some(found => found.followed)
  const each = compared.map(found => found.followed || !anyFollowed ? found : { ...found, mask: new Float32Array(found.mask.length) })
  return each.map((own, index) => {
    const near = [each[index - 1], own, each[index + 1]].filter(found => found !== undefined)
    const data = new Uint8Array(own.width * own.height * 4)
    for (let pixel = 0; pixel < own.mask.length; pixel += 1) {
      const value = Math.round(255 * Math.max(...near.map(found => found.mask[pixel] as number)))
      data.set([value, value, value, 255], pixel * 4)
    }
    return encodePng({ width: own.width, height: own.height, data })
  })
}

/**
 * The `ffmpeg` arguments that put one re-made section into a clip. The
 * original's frames play up to the section and again after it, the re-made
 * frames play inside it, and each join is a dissolve that takes no time out of
 * the result, so every frame keeps its place and the sound stays in step. The
 * sound is the original's, copied.
 * @param original - the clip as it stands.
 * @param remade - what the model returned for the piece it was sent.
 * @param frames - where the join falls.
 * @param facts - the clip's frame size and rate.
 * @param stretch - the sent piece's length divided by the returned clip's length.
 * @param output - where the `.mp4` result is written.
 * @param masks - the numbered mask pattern, when the note points at a place in the picture.
 * @returns the argument list.
 */
export function joinClipArguments(
  original: string, remade: string, frames: JoinFrames, facts: ClipFacts, stretch: number, output: string, masks?: string,
): string[] {
  const rate = String(facts.fps)
  const head = frames.headFade > 0
  const tail = frames.to !== undefined
  const parts = [...head ? ['head'] : [], 'base', ...tail ? ['tail'] : []]
  const graph = [`[0:v]fps=${rate},format=yuv420p${parts.length === 1 ? '[base0]' : `,split=${String(parts.length)}${parts.map(part => `[${part}0]`).join('')}`}`]
  if (head) graph.push(`[head0]trim=end_frame=${String(frames.from + frames.headFade)},setpts=PTS-STARTPTS[head]`)
  graph.push(`[base0]${stretchTrim(frames)}[base]`)
  if (tail) graph.push(`[tail0]trim=start_frame=${String((frames.to as number) - frames.tailFade)},setpts=PTS-STARTPTS[tail]`)
  graph.push(`[1:v]${remadeChain(frames, facts, stretch, facts)},format=yuv420p[new]`)
  if (masks === undefined) {
    graph.push('[base][new]overlay=shortest=1[mid]')
  } else {
    // The mask is soft-edged at the comparison size; scaling it up keeps the edge soft.
    graph.push(`[2:v]scale=${String(facts.width)}:${String(facts.height)}:flags=bicubic,format=gray,tpad=stop=-1:stop_mode=clone[mask]`)
    graph.push('[new][mask]alphamerge[cut]')
    graph.push('[base][cut]overlay=shortest=1:format=auto,format=yuv420p[mid]')
  }
  const dissolve = (count: number, offset: number): string =>
    `xfade=transition=fade:duration=${at(count / facts.fps)}:offset=${at(offset / facts.fps)}`
  if (head) graph.push(`[head][mid]${dissolve(frames.headFade, frames.from)}[${tail ? 'joined' : 'out'}]`)
  if (tail) graph.push(`${head ? '[joined]' : '[mid]'}[tail]${dissolve(frames.tailFade, (frames.to as number) - frames.tailFade)}[out]`)
  return [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', original, '-i', remade,
    ...masks === undefined ? [] : ['-framerate', rate, '-start_number', '0', '-i', masks],
    '-filter_complex', graph.join(';'), '-map', head || tail ? '[out]' : '[mid]', '-map', '0:a?',
    '-c:v', 'h264_videotoolbox', '-q:v', '68', '-allow_sw', '1', '-c:a', 'copy', '-movflags', '+faststart', output,
  ]
}

/** How many moments of each section the check sheet shows. */
export const CHECK_MOMENTS = 4

/** How far before a section's end its last checked frame is taken, in seconds. */
const CHECK_END_MARGIN_S = 0.15

/** The width, in pixels, of one frame on the check sheet. */
export const CHECK_FRAME_WIDTH = 320

/**
 * The moments of one section the check sheet shows: its first frame, its last, and two between.
 * @param section - the section's start and end in seconds.
 * @param facts - the clip's length and frame rate.
 * @returns the moments in seconds, in order.
 */
export function checkMoments(section: ClipSpan, facts: Pick<ClipFacts, 'duration' | 'fps'>): number[] {
  // A little in from the end: a clip's stated length is its sound's, and can run past its last frame.
  const last = Math.max(section.start, Math.min(section.end, facts.duration) - Math.max(CHECK_END_MARGIN_S, 2 / facts.fps))
  return Array.from({ length: CHECK_MOMENTS }, (_unused, index) =>
    Math.round((section.start + (last - section.start) * index / (CHECK_MOMENTS - 1)) * 100) / 100)
}

/**
 * The `ffmpeg` arguments that write one frame of a clip as a small RGBA PNG.
 * @param input - the clip.
 * @param moment - the frame's time in seconds.
 * @param output - where the PNG is written.
 * @returns the argument list.
 */
export function frameArguments(input: string, moment: number, output: string): string[] {
  return [
    '-y', '-hide_banner', '-loglevel', 'error', '-ss', at(moment), '-i', input, '-an',
    '-vf', `scale=${String(CHECK_FRAME_WIDTH)}:-2:flags=area,format=rgba`, '-frames:v', '1', '-c:v', 'png', output,
  ]
}

/** One section's frames for the check sheet: the original's and the result's, at the same moments. */
export interface CheckRows {
  before: readonly Raster[]
  after: readonly Raster[]
}

/**
 * Draw the sheet the chat's model checks a changed clip on: two rows for each
 * section, the original's frames above the result's, on white. A model that
 * sees pictures can then say whether each note was made, which no count of
 * changed pixels can (JJ, 4 Dec 2026: "use the studio model … to check the
 * output and if its not right, then say that and go fix it").
 * @param sections - each section's frames, in the order of the notes.
 * @returns the sheet.
 */
export function clipSheet(sections: readonly CheckRows[]): Raster {
  const gap = 6
  const rows = sections.flatMap(section => [section.before, section.after])
  const tall = rows.map(row => Math.max(1, ...row.map(frame => frame.height)))
  const width = gap + CHECK_MOMENTS * (CHECK_FRAME_WIDTH + gap)
  // A wider gap parts one section's pair of rows from the next.
  const height = tall.reduce((sum, one, index) => sum + one + (index % 2 === 1 ? gap * 3 : gap), gap)
  const data = new Uint8Array(width * height * 4).fill(255)
  let down = gap
  for (const [index, row] of rows.entries()) {
    for (const [column, frame] of row.slice(0, CHECK_MOMENTS).entries()) {
      const across = gap + column * (CHECK_FRAME_WIDTH + gap)
      const wide = Math.min(frame.width, CHECK_FRAME_WIDTH)
      for (let y = 0; y < frame.height; y += 1) {
        data.set(frame.data.subarray(y * frame.width * 4, (y * frame.width + wide) * 4), ((down + y) * width + across) * 4)
      }
    }
    down += (tall[index] as number) + (index % 2 === 1 ? gap * 3 : gap)
  }
  return { width, height, data }
}

/**
 * What the chat's model is told beside a clip's check sheet.
 * @param sections - the sections, in the order of the notes.
 * @param facts - the clip's length and frame rate.
 * @returns the instruction.
 */
export function clipCheckGuide(sections: readonly ClipSpan[], facts: Pick<ClipFacts, 'duration' | 'fps'>): string {
  const rows = sections.map((section, index) =>
    `section ${String(index + 1)} at ${checkMoments(section, facts).map(moment => `${String(moment)} s`).join(', ')}`).join('; ')
  return 'Check this result before you report it. The next picture has a pair of rows for each section, in the order given: '
    + `the original's frames above and the result's frames below, left to right in time (${rows}). `
    + 'Compare each pair with its note. Look for the change asked for, and for faults the note did not ask for: a thing shown twice, a see-through copy, a jump in place or size from the first frame. '
    + 'Where a note was not made, or was made with a fault, call `edit_video` again with `reference_video` set to this result\'s artefact id and only that section, its prompt saying what to put right. '
    + 'Try a section twice more at most. Then tell the person which notes were made and which were not. Never report a note as made unless its frames show it.'
}

/** Model-facing arguments. */
interface EditVideoArgs {
  prompt: string
  reference_video: string
  change_only: unknown
}

/**
 * Build the tool over the host services.
 * @param ctx - the plugin context carrying `generation`, `artefacts` and `workspaceRegistry`.
 * @param deps - how `ffmpeg` is found and run; the defaults use this computer.
 * @returns the registry-ready tool definition.
 */
export function createEditVideoTool(
  ctx: Context, deps: KeepDeps = { findFfmpeg, describe: describeFile, run: runProgram },
): ToolDefinition {
  return defineTool({
    name: EDIT_VIDEO_TOOL,
    description: 'Change marked sections of a clip this project holds and store the result as a new video artefact. '
      + 'Each section is re-made by a model that is shown that part of the clip and told to open and close on the clip\'s own frames, and the tool keeps the original frames and the original sound everywhere else. '
      + `A section shorter than ${String(MIN_SENT_S)} s is re-made with the moments around it, ${String(MIN_SENT_S)} s in all. `
      + 'Use it whenever the person asks to change, replace or fix part of a clip, and whenever a message ends with a tag of the form '
      + '`[notes reference_video ID, change_only S E; S E X Y W H]`: set `reference_video` to that ID exactly as written, '
      + 'and give `change_only` one entry per group in the same order, with `start` S, `end` E and a `prompt` '
      + 'written from the note of the same number. A group with six numbers points at a place in the picture: also give that entry '
      + '`area` with `x` X, `y` Y, `w` W and `h` H, the numbers unchanged, and name the thing at that place in its prompt. '
      + 'A prompt is an instruction for that part of the clip, such as "make the jacket red" or "the dog turns to look at the camera". '
      + 'Each section costs one video generation.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'One short line saying what this is, for example "Harbour clip with a red jacket from 2 s to 5 s". Shown beside the result.' },
      reference_video: {
        type: 'string', required: true,
        description: 'The clip to change: an artefact id from a previous generation, or a path under the project such as "Video/2026-11-26_9f0a86a2.mp4".',
      },
      change_only: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            start: { type: 'number', required: true, description: 'Where the section starts, in seconds from the start of the clip.' },
            end: { type: 'number', required: true, description: 'Where the section ends, in seconds from the start of the clip.' },
            prompt: { type: 'string', required: true, description: 'What to change in this section.' },
            area: {
              type: 'object',
              additionalProperties: false,
              properties: {
                x: { type: 'number', required: true, description: 'Left edge, as a fraction of the width.' },
                y: { type: 'number', required: true, description: 'Top edge, as a fraction of the height.' },
                w: { type: 'number', required: true, description: 'Width, as a fraction of the width.' },
                h: { type: 'number', required: true, description: 'Height, as a fraction of the height.' },
              },
              description: 'The place in the picture the note points at. It is a pointer, not a boundary: the change follows the shape of the thing there.',
            },
          },
        },
        description: `The sections to re-make, 1 to ${String(MAX_CLIP_SECTIONS)}, each at most ${String(MAX_CLIP_SECTION_S)} s. Everything outside them stays as it is.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true, description: 'The new clip\'s artefact id.' },
          mediaType: { type: 'string', required: true },
          path: { type: 'string', required: true, description: 'Absolute file path of the stored bytes.' },
          relPath: { type: 'string', required: true, description: 'Project-relative storage path.' },
          bytes: { type: 'integer', required: true },
          provider: { type: 'string', required: true, description: 'The backend that re-made the sections.' },
          model: { type: 'string', required: true, description: 'The model that re-made the sections.' },
          check: {
            type: 'object',
            additionalProperties: false,
            description: 'Frames of the original and the result for the chat\'s model to check, when that model sees pictures.',
            properties: {
              guide: { type: 'string', required: true },
              sheet: {
                type: 'object',
                required: true,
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
      render: (_args, value) => {
        const stored = `${value.mediaType} artefact ${value.id} (${String(value.bytes)} bytes, ${value.provider}/${value.model}) at ${value.path}`
        if (value.check === undefined) return [{ type: 'text', text: stored }]
        return [{ type: 'text', text: `${stored}\n${value.check.guide}` }, { type: 'image', attachment: value.check.sheet as never }]
      },
    },
    presentCall: args => ({ card: 'generic', title: `edit clip: ${args.prompt.length > 80 ? `${args.prompt.slice(0, 77)}...` : args.prompt}` }),
    async execute(args: EditVideoArgs, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error(`${EDIT_VIDEO_TOOL} requires an agent session`)
      const session = agent.session
      const cwd = session.header.cwd
      if (cwd === undefined || cwd === '') throw new Error(`${EDIT_VIDEO_TOOL}: the session has no working directory to store artefacts in`)
      const workspace = await ctx.workspaceRegistry.resolveByPath(cwd) ?? await ctx.workspaceRegistry.create(cwd)
      const source = await resolveInput(ctx, 'video', args.reference_video, workspace.path, EDIT_VIDEO_TOOL)
      const program = await deps.findFfmpeg()
      if (program === undefined) {
        throw new Error(`${EDIT_VIDEO_TOOL}: changing part of a clip needs the ffmpeg program, and this computer has none. `
          + 'Tell the person that installing ffmpeg (for example `brew install ffmpeg`) lets Studio change part of a clip.')
      }
      const facts = clipFacts(await deps.describe(program, source, exec.signal))
      if (facts === undefined) throw new Error(`${EDIT_VIDEO_TOOL}: ${args.reference_video} could not be read as a clip`)
      const sections = readClipSections(args.change_only, facts.duration)

      const unkeyed = new Set(ctx.generation.credentials().filter(row => !row.connected).map(row => row.backend))
      const used = ctx.generation.compatible(SEES_A_CLIP)
        .filter(entry => !unkeyed.has(entry.backend))
        .sort((a, b) => clipModelRank(a.model.id) - clipModelRank(b.model.id))[0]
      if (used === undefined) {
        throw new Error(`${EDIT_VIDEO_TOOL}: no connected model can edit a clip it is given. `
          + 'Tell the person that connecting fal.ai under Models adds ones that can, and that the list refreshes when Models is opened.')
      }
      const approval = (ctx as unknown as { get(service: string): unknown }).get('approval') as ApprovalFace | undefined
      await confirmPaidGeneration(approval, approvedModels(ctx.get('settings')), { agent, toolName: EDIT_VIDEO_TOOL, callId: exec.callId, signal: exec.signal }, used)

      let turn = 0
      for (let index = session.events.length - 1; index >= 0; index -= 1) {
        const event = session.events[index]
        if (event?.type === 'tool/call' && event.data.callId === exec.callId) {
          turn = event.data.turn
          break
        }
      }
      const sourceTask = { turnSeq: turn, callId: exec.callId, toolName: EDIT_VIDEO_TOOL }
      const settings: JsonValue = {
        prompt: args.prompt,
        reference_video: args.reference_video,
        change_only: sections.map(({ start, end, prompt, area }) => ({
          start, end, prompt, ...area === undefined ? {} : { area: { x: area.x, y: area.y, w: area.w, h: area.h } },
        })),
      }
      const folder = await mkdtemp(join(tmpdir(), 'idealize-edit-video-'))
      try {
        let bytes: Buffer
        let current = source
        try {
          for (const [index, section] of sections.entries()) {
            const span = sentSpan(section, facts.duration)
            const piece = join(folder, `piece-${String(index)}.mp4`)
            await deps.run(program, cutArguments(current, span, facts, piece), exec.signal)
            // The model is told to open and close on the clip's own frames, so the piece meets what it goes back into.
            const held: Record<string, string> = {}
            for (const [name, moment] of Object.entries(heldMoments(span, facts))) {
              const file = join(folder, `held-${String(index)}-${name}.jpg`)
              await deps.run(program, heldFrameArguments(current, moment, facts, file), exec.signal)
              held[name === 'first' ? FIRST_FRAME_SETTING : LAST_FRAME_SETTING] = `data:image/jpeg;base64,${(await readFile(file)).toString('base64')}`
            }
            const request: GenerationRequest = {
              schemaVersion: GENERATION_SCHEMA_VERSION,
              taskIntent: TASK_INTENT,
              requiredCapabilities: SEES_A_CLIP,
              model: { backend: used.backend, model: used.model.id },
              prompt: section.prompt,
              settings: { prompt: section.prompt, ...held },
              attachments: [{ mediaType: 'video/mp4', data: (await readFile(piece)).toString('base64') }],
              projectPath: workspace.path,
            }
            const result = await ctx.generation.generate(request, undefined, exec.signal)
            const output = result.outputs[0]
            if (output === undefined) throw new Error(`${used.model.name} returned no clip`)
            const remade = join(folder, `remade-${String(index)}.mp4`)
            await writeFile(remade, Buffer.from(output.data, 'base64'))
            const returned = clipFacts(await deps.describe(program, remade, exec.signal))
            if (returned === undefined || returned.duration <= 0) throw new Error(`${used.model.name} returned a file that could not be read as a clip`)
            const frames = joinFrames(span, facts)
            const stretch = (span.end - span.start) / returned.duration
            let masks: string | undefined
            if (section.area !== undefined) {
              // Both sets of frames are written small, compared in pairs, and the masks go back to `ffmpeg` as a third input.
              const numbered = (name: string): string => join(folder, `${name}-${String(index)}-%05d.png`)
              const written = async (name: string): Promise<Buffer[]> => {
                const files = (await readdir(folder)).filter(file => file.startsWith(`${name}-${String(index)}-`)).sort()
                return Promise.all(files.map(file => readFile(join(folder, file))))
              }
              await deps.run(program, compareArguments(current, frames, facts, numbered('o')), exec.signal)
              const originals = await written('o')
              await deps.run(program, compareArguments(remade, frames, facts, numbered('n'), { stretch, count: originals.length }), exec.signal)
              const remades = await written('n')
              if (originals.length === 0 || remades.length !== originals.length) throw new Error('the frames to compare could not be read')
              const made = frameMasks(originals, remades, section.area)
              await Promise.all(made.map((mask, frame) => writeFile(join(folder, `m-${String(index)}-${String(frame).padStart(5, '0')}.png`), mask)))
              masks = numbered('m')
            }
            const next = join(folder, `joined-${String(index)}.mp4`)
            await deps.run(program, joinClipArguments(current, remade, frames, facts, stretch, next, masks), exec.signal)
            current = next
          }
          bytes = await readFile(current)
        } catch (error) {
          const cause = error instanceof Error ? error.message : String(error)
          // The failure joins the session log so the Studio row shows the cause.
          try {
            session.append('artefact/failed', {
              artefactId: ArtefactId(randomUUID()),
              mediaType: 'video/mp4',
              workspaceId: workspace.id,
              sourceTask: { sessionId: session.header.id, ...sourceTask },
              error: `The clip could not be changed: ${cause}`,
            }, { ignorable: true })
          } catch {
            // Swallows the append failing on a disposed session; the rethrow below still reports the failure.
          }
          throw new Error(`${EDIT_VIDEO_TOOL}: the clip could not be changed: ${cause}`, { cause: error })
        }
        const record = await ctx.artefacts.create({
          session,
          mediaType: 'video/mp4',
          bytes,
          settings,
          sourceTask,
          provenance: { provider: used.backend, model: used.model.id, workspaceId: workspace.id },
        })
        // The chat's model is shown frames of each section, before and after, so it can say whether the notes were made.
        let check: { guide: string; sheet: SheetImage } | undefined
        const attachments = (ctx as unknown as { get(service: string): unknown }).get('attachments') as Partial<AttachmentsFace> | undefined
        if (attachments?.saveImage !== undefined && await seesPictures(ctx, exec)) {
          try {
            const rows: CheckRows[] = []
            for (const [index, section] of sections.entries()) {
              const shot = async (input: string, name: string): Promise<Raster[]> => {
                const frames: Raster[] = []
                for (const [column, moment] of checkMoments(section, facts).entries()) {
                  const file = join(folder, `check-${name}-${String(index)}-${String(column)}.png`)
                  await deps.run(program, frameArguments(input, moment, file), exec.signal)
                  frames.push(decodePng(await readFile(file)))
                }
                return frames
              }
              rows.push({ before: await shot(source, 'o'), after: await shot(current, 'n') })
            }
            // Frames of film are a few megabytes as a PNG, so the sheet is stored as a JPEG.
            const drawn = join(folder, 'check.png')
            const sheet = join(folder, 'check.jpg')
            await writeFile(drawn, encodePng(clipSheet(rows)))
            await deps.run(program, ['-y', '-hide_banner', '-loglevel', 'error', '-i', drawn, '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '4', sheet], exec.signal)
            const saved = await attachments.saveImage({ data: await readFile(sheet), mediaType: 'image/jpeg', name: 'clip-check.jpg' })
            const { attachmentId, mediaType, bytes: size, width, height } = saved
            check = { guide: clipCheckGuide(sections, facts), sheet: { attachmentId, mediaType, bytes: size, width, height } }
          } catch {
            // A sheet that cannot be made leaves the result as it was.
            check = undefined
          }
        }
        return {
          id: String(record.id),
          mediaType: record.mediaType,
          path: ctx.artefacts.resolve(record.id),
          relPath: record.storage.relPath,
          bytes: record.storage.bytes,
          provider: used.backend,
          model: used.model.id,
          ...check === undefined ? {} : { check },
        }
      } finally {
        await rm(folder, { recursive: true, force: true })
      }
    },
  })
}
