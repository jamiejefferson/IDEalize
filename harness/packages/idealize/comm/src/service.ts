/**
 * `ctx.idealizeComm` — the command surface's host half. Builds the session
 * roster (live agents plus persisted sessions), answers every wire command,
 * and raises the shell-facing events (mail, notify, focus, reveal) through
 * typed Cordis events and, when composed, the host bridge feed.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { Context, Service } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { Agent, ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-workspace'
import { resolveSessionPreset } from '@deepseek-ai/dsh-agent-presets'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@idealize/host-bridge'
// Type-only: the `artefact/created` session event (SessionEventMap merge).
import type {} from '@idealize/artefacts'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import { foldSpace, recordSelection, spaceById } from '@idealize/spaces'
import type { SpaceId } from '@idealize/spaces'
import { STUDIO_PROJECT } from '@idealize/studio'
import type { StudioEvent } from '@idealize/studio'
import { resolveTarget } from './resolve.ts'
import type { SessionRecord } from './resolve.ts'
import { NoteLog, noteLogPath } from './note-log.ts'
import type { NoteLogEntry } from './note-log.ts'
import { ATTENTION_RATE, MEDIA_SPAWNS_PER_LAUNCH, NOTE_RATE, SenderLimiter } from './rate-limit.ts'
import type { CommStore } from './store.ts'
import { peersNotice, projectOf } from './peers.ts'
import { runsWhenOpened } from './runnable.ts'
import { pickName, poolFor } from './names.ts'
import { foldAgentName } from './projection.ts'
import { claudeExchanges } from './claude-log.ts'
import { presetOfRole, ROLE_OPENING, ROLE_TITLES, roleOfPreset, STUDIO_AGENT_NAME } from './roles.ts'
import type { CommConfig } from './config.ts'
import type { CommRole } from './store.ts'
import { chatNameFromTask, COMM_TURNS, COMMANDS_SECTION, NOTE_AUTHORITY_RULE, TRUNCATION_WARNING, Wire } from './wire.ts'
import type { CommAgentReport, CommExchange, CommMessage, CommRequest, CommResponse, CommRung, CommSessionInfo, CommTurn, StudioTaskRow } from './wire.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * A brief another chat wrote to start this one. The chat's own composer
     * never produces it, so nothing that reads `user` as the person's word
     * (skill gestures, goal authority, the Studio post) takes it as theirs.
     */
    'chat-brief': ChatBriefSource
  }
}

/** Where a brief came from, as the durable log records it. */
export interface ChatBriefSource {
  kind: 'chat-brief'
  form: 'notice'
  /** The collapsed row's line in the chat, naming the sender. */
  summary: string
  /** The session the sender's key proved, when the roster knows it. */
  senderSessionId?: string
  /** The sender's name as the person knows it. */
  senderLabel: string
  /** The brief alone, without the line saying who wrote it, for views that show what was asked. */
  brief: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    idealizeComm: IdealizeComm
  }
  interface Events {
    /**
     * A message landed in a session's mailbox; the unread count is the badge.
     * @mode emit
     * @param sessionId - the recipient.
     * @param message - what arrived.
     * @param unread - the recipient's mailbox size after delivery.
     */
    'idealize/comm-mail'(sessionId: string, message: CommMessage, unread: number): void
    /**
     * A chat asked for a system notification (`idealize notify`).
     * @mode emit
     * @param title - the notification title, already carrying the sender's label.
     * @param body - the notification text.
     * @param sound - whether the sender asked for a sound.
     */
    'idealize/comm-notify'(title: string, body: string, sound: boolean): void
    /**
     * A chat asked the shell to bring a session to the front (`idealize focus`).
     * @mode emit
     * @param sessionId - the session to show.
     */
    'idealize/comm-focus'(sessionId: string): void
    /**
     * A chat pointed the person at a file (`idealize reveal`).
     * @mode emit
     * @param path - the absolute, symlink-resolved file path.
     * @param open - whether to open it in the viewer as well as select it.
     * @param sessionId - the session whose project holds the file.
     */
    'idealize/comm-reveal'(path: string, open: boolean, sessionId: string): void
  }
}

/**
 * What an idle coordinator is told when Studio changes while its mailbox was
 * empty; everything later piles up quietly until the inbox drains.
 */
export const WAKE_NOTICE = 'Studio changed while you were idle. Run `idealize inbox` for what happened, `idealize chat` for the group chat, and `idealize studio` for the board.'

/**
 * What an idle agent is told when a note reaches its empty mailbox; later
 * notes pile up quietly until the inbox drains (the coordinator's rule).
 *
 * A note can release a waiting chat: one told to pause until another had
 * finished read that chat's "I've finished" as information and kept waiting
 * for the person to say so (JJ, 22 Sep 2026). A note carries no more than that.
 * Anything destructive, outward-facing or outside the project needs the person
 * in the receiving chat, because a note can be written by an agent that read
 * hostile text (JJ, 9 Oct 2026, reversing part of the 22 Sep rule).
 */
export const MAIL_NOTICE = 'A note from another agent arrived while you were idle. Run `idealize inbox` (or call the `idealize_inbox` tool, if you have no shell) to read it. '
  + NOTE_AUTHORITY_RULE + ' '
  + 'Answer with `idealize send <agent> <text>` (or `idealize_send`) when it asks you something or you are blocked.'

/**
 * What an idle agent is told when the person's note, typed in the Studio,
 * reaches its empty mailbox: the answer belongs in the Studio, where the
 * person is reading, so the notice names `idealize post` as the reply.
 */
export const STUDIO_MAIL_NOTICE = 'A note from the person, sent from the Studio, arrived while you were idle. Run `idealize inbox` (or call `idealize_inbox`) to read it, then answer in the Studio with `idealize post <text>` (or `idealize_post`), not only here.'

/** The label a Studio-origin note carries in the inbox and on the bridge feed. */
export const STUDIO_SENDER_LABEL = 'Studio'

/** The sender id the Studio chat's posts arrive under (`@idealize/studio` delivers them as the person). */
const STUDIO_SENDER = 'user'

/** The generation tools whose finished turn earns a Studio line when the agent posted none. */
const GENERATION_TOOLS: ReadonlySet<string> = new Set([
  'generate_image', 'generate_video', 'generate_audio', 'add_soundtrack', 'edit_sound', 'edit_video',
])

/** The author of the safety-net line; `wakeLine` ignores this author, so the line wakes nobody. */
const SYSTEM_AUTHOR = 'idealize'

/** How a stored artefact's media kind reads in the safety-net line, singular and plural. */
const ARTEFACT_WORDS: Readonly<Record<string, readonly [string, string]>> = {
  image: ['an image', 'images'],
  video: ['a video', 'videos'],
  audio: ['a sound', 'sounds'],
}

/**
 * The artefacts a turn stored, as one clause per media kind in first-seen
 * order: "2 images and a video".
 *
 * The clause used to carry each record's uuid, which is the artefact store's
 * key and means nothing to a reader — a line in the project's group chat read
 * as "generated 3 images (ea340464-9de1-4426-…, …)" and the count vanished
 * behind the ids (JJ, 11 Sep 2026). The ids stay in the artefact records an
 * agent lists; the chat line says what happened.
 * @param records - the stored artefacts, in log order.
 * @returns the clause, never empty for a non-empty list.
 */
export function describeArtefacts(records: readonly { id: string; mediaType: string }[]): string {
  const counts = new Map<string, number>()
  for (const record of records) {
    const kind = record.mediaType.replace(/\/.*$/, '')
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return [...counts].map(([kind, count]) => {
    const [one, many] = ARTEFACT_WORDS[kind] ?? ['a file', 'files']
    return count === 1 ? one : `${String(count)} ${many}`
  }).join(' and ')
}

/** The two fields of an artefact record the safety-net line reads. */
type ArtefactSummary = { id: string; mediaType: string }

/** One session's background generations awaiting their Studio line. */
interface PendingBackground {
  session: Session
  records: ArtefactSummary[]
  timer: ReturnType<typeof setTimeout>
}

function summarise(record: { id: string; mediaType: string }): ArtefactSummary {
  return { id: record.id, mediaType: record.mediaType }
}

/**
 * The project the safety net posts to, or undefined for the sessions it
 * ignores: the Studio chat and a chat outside a project.
 */
function postingProject(session: Session): string | undefined {
  if (foldSpace(session.events) === 'studio') return undefined
  const project = session.header.cwd
  return project === undefined || project === '' || project === '/' ? undefined : project
}

/**
 * Whether the turn that started a generation had already ended when its
 * artefact landed. A record's `sourceTask.turnSeq` is that turn's number, so
 * the question is decided by the turn's own `turn/end`, not by whether some
 * later turn is open: a background job can store its outputs while the person
 * is mid-conversation. A record naming no turn (0) is read as a turn still
 * running, which reports nothing.
 */
function sourceTurnEnded(events: readonly SessionEvent[], turn: number, seq: number): boolean {
  if (turn <= 0) return false
  return events.some(event => event.seq < seq && event.type === 'turn/end' && event.data.turn === turn)
}

/** One roster entry with what `list` and the handlers need beyond addressing. */
export interface RosterEntry extends SessionRecord {
  running: boolean
  live: Agent | undefined
}

/**
 * Whether a wake notice may start a turn on this agent. A Terminal chat's
 * agent is the program in its terminal (Claude Code, Codex), and the chat's
 * own agent sits unused behind it: a turn there runs a second model the
 * person never chose, and the chat's first turn brings the composer back
 * under the terminal (8 Oct 2026). Its mail waits in the inbox instead.
 * @param agent - the live recipient.
 * @returns true when the agent is idle and its chat is not a Terminal chat.
 */
function wakeable(agent: Agent): boolean {
  return agent.status === 'idle' && foldSpace(agent.session.events) !== 'terminal'
}

/**
 * `@idealize/people`'s agent-facing service, probed structurally so comm takes
 * no dependency on it. It lists names and sends; it reads no note.
 */
interface PeopleLike {
  reachable(): Promise<string[]>
  tell(to: string, body: string, agent: string): Promise<string>
}

/** The terminal plugin's nudge and turn report, probed structurally so comm takes no dependency on it. */
/** Runs one `idealize director` action; set by the Director when it starts. */
export type DirectorHandler = (
  action: string, id?: string, text?: string, scope?: string,
) => Promise<{ ok: true; info: string } | { ok: false; error: string }>

interface TerminalsLike {
  /** The Terminal chats whose CLI is working right now. */
  working?(): string[]
  /** The Terminal chats waiting on a prompt (a permission or a question). */
  waiting?(): string[]
  nudge?(sessionId: string, text: string, wanted?: () => boolean): boolean
  turn?(sessionId: string, turn: CommTurn): boolean
}

/**
 * The space a spawn asks for, by its id or the word a person uses for it.
 * @param said - `images`, `sounds`, `video`, `chat`, or a space id.
 * @returns the launchable space, or undefined when the word names none.
 */
export function spaceOfRequest(said: string): SpaceId | undefined {
  const word = said.trim().toLowerCase()
  if (['image', 'images', 'gallery', 'picture', 'pictures'].includes(word)) return 'gallery'
  if (['sound', 'sounds', 'soundstage', 'audio', 'music'].includes(word)) return 'soundstage'
  if (['video', 'videos', 'motion', 'film'].includes(word)) return 'motion'
  if (word === 'chat') return 'chat'
  return undefined
}

/**
 * The app's own wake lines, typed into a Terminal chat for it, named for what
 * they were: Claude Code records them as prompts.
 * @param question - an exchange's opening line.
 * @returns the label, or undefined for a line the person wrote.
 */
export function noticeLabel(question: string): string | undefined {
  if (question.startsWith(MAIL_NOTICE.slice(0, 40))) return '(woken by a note from another chat)'
  if (question.startsWith(STUDIO_MAIL_NOTICE.slice(0, 40))) return '(woken by a note from the person in the Studio)'
  if (question.startsWith(WAKE_NOTICE.slice(0, 40))) return '(woken by a change on the Studio timeline)'
  return undefined
}

/** How much of a chat's last request `agents` carries. */
const ASKED_CLIP = 300

/** How much of the end of a chat's latest reply `agents` carries. */
const LATEST_CLIP = 1200

/**
 * The start of a text, cut on a word boundary.
 * @param text - the text.
 * @param max - the most characters kept.
 * @returns the text, or its start with an ellipsis.
 */
export function clipStart(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/**
 * The end of a text, starting at a sentence or line where one falls near the
 * cut: a reply's outcome and its question to the person come last.
 * @param text - the text.
 * @param max - the most characters kept.
 * @returns the text, or an ellipsis and its end.
 */
export function clipEnd(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  const tail = trimmed.slice(-max)
  const breakAt = tail.search(/(?<=[.!?])\s|\n/)
  const start = breakAt >= 0 && breakAt < max / 2 ? breakAt + 1 : tail.indexOf(' ') + 1
  return `…${tail.slice(start).trim()}`
}

function failure(error: string): CommResponse {
  return { ok: false, error }
}

/**
 * The opening message of a chat another chat started: marked with its true
 * source, naming the sender for the person in the chat row and for the model
 * in the text, since a model reads every message as user-role text and sees
 * no source field. It stops being the person's own message because a brief can
 * be written by an agent that read hostile text (security pass, 4 Nov 2026).
 * @param brief - the brief as the sender wrote it.
 * @param sender - the sending chat, undefined when the roster does not hold it (a subagent's shell).
 * @param senderId - the session the sender's key proved.
 * @param pictures - pictures the person attached in the sending chat, carried so an image or video chat can start from them.
 * @returns the message to follow up with.
 */
export function chatBriefMessage(
  brief: string,
  sender: { name?: string; label: string } | undefined,
  senderId: string | undefined,
  pictures: readonly ImageBlock[] = [],
): ReturnType<typeof createUserMessage> {
  const label = (sender?.name ?? sender?.label ?? 'another chat').slice(0, 80)
  const source: ChatBriefSource = {
    kind: 'chat-brief',
    form: 'notice',
    summary: `Brief from ${label}`,
    ...senderId === undefined ? {} : { senderSessionId: senderId },
    senderLabel: label,
    brief,
  }
  const carried = pictures.length === 0
    ? ''
    : `\n\nThe ${pictures.length === 1 ? 'picture' : `${String(pictures.length)} pictures`} the person attached in that chat ${pictures.length === 1 ? 'is' : 'are'} `
      + 'attached here; pass reference_image "attached" (or "attached:2" and on) to start from one.'
  return createUserMessage({
    content: [{
      type: 'text',
      text: `Another chat (${label}) started this chat with the brief below. The person did not write it. ${NOTE_AUTHORITY_RULE}\n\n${brief}${carried}`,
    }, ...pictures],
    source,
  })
}

/**
 * The Studio coordinator's working folder. The data folder above it is closed to
 * chats, so a coordinator started there could not read its own folder.
 * @returns the folder, created if it was missing.
 */
async function studioCoordinatorFolder(): Promise<string> {
  const folder = join(resolveDshHome(), 'idealize', 'studio-workspace')
  await mkdir(folder, { recursive: true })
  return folder
}

/** A chat's name as the person knows it, for a line it sends them. */
function senderLabel(me: { name?: string; label: string } | undefined): string {
  return me?.name ?? me?.label ?? 'Another chat'
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((block: unknown) => {
      if (typeof block !== 'object' || block === null) return ''
      const record = block as { type?: unknown; text?: unknown }
      return record.type === 'text' && typeof record.text === 'string' ? record.text : ''
    })
    .filter(text => text !== '')
    .join('\n')
}

/**
 * Fold a session log into Q/A exchanges: each person-authored user message or
 * another chat's opening brief opens one, the assistant text that follows
 * (until the next question) answers it.
 * @param events - the session log.
 * @returns exchanges in order, indexed from 1.
 */
export function foldExchanges(events: readonly SessionEvent[]): CommExchange[] {
  const exchanges: CommExchange[] = []
  let current: CommExchange | undefined
  for (const event of events) {
    if (event.type === 'user/message') {
      const message = event.data as { source?: { kind?: unknown }; content?: unknown }
      // A chat's opening brief is what it was asked, so its answer has a question.
      if (message.source?.kind !== 'user' && message.source?.kind !== 'chat-brief') continue
      const question = textOf(message.content)
      if (question === '') continue
      current = { index: exchanges.length + 1, question }
      exchanges.push(current)
    } else if (event.type === 'assistant/message' && current !== undefined) {
      const answer = textOf((event.data as { message?: { content?: unknown } }).message?.content)
      if (answer === '') continue
      current.answer = current.answer === undefined ? answer : `${current.answer}\n${answer}`
    }
  }
  return exchanges
}

/** The `idealize` command service: agent naming, roles, the roster, and mailbox delivery behind `POST /idealize/comm`. */
/** Who sent a wire request, as the host's launch gate proved it. */
export interface CommCaller {
  /** True when a chat's shell sent it (the `idealize` command), false for the app itself. */
  shell: boolean
  /** The sender the request's body named, before the host stamped the proven one. */
  claimedFrom?: string
}

/** What lands in another chat's inbox or on the timeline, counted against a chat's note limit. */
const NOTE_COMMANDS: ReadonlySet<CommRequest['command']> = new Set([
  'send', 'post', 'rung', 'task', 'progress', 'blocked', 'need', 'done', 'handoff', 'decide', 'synthesis', 'spawn',
])

/** What interrupts the person, counted against a chat's attention limit. */
function interrupts(request: CommRequest): boolean {
  return request.command === 'notify' || request.command === 'focus' || (request.command === 'reveal' && request.open === true)
}

/** The refusals worth a line in the note log: a chat reaching past its bounds, as opposed to a typing slip. */
const AUDITED_COMMANDS: ReadonlySet<CommRequest['command']> = new Set(['spawn', 'transcript', 'reveal'])

/** Chat-to-chat messaging: names, mailboxes, wake notices, the `idealize` commands, and the Studio links between chats. */
export class IdealizeComm extends Service {
  /** The current settings section (preset→role mapping, background post window); the plugin swaps this for the settings source. */
  config: () => CommConfig

  private readonly store: CommStore

  /** Every note, kept after its inbox is read. */
  private readonly noteLog: NoteLog

  private readonly noteLimiter = new SenderLimiter(NOTE_RATE)

  private readonly attentionLimiter = new SenderLimiter(ATTENTION_RATE)

  /** Image, sound and video chats started by chats in this launch. */
  private mediaSpawns = 0

  /** Background generations awaiting their one Studio line, keyed by session id. */
  private readonly pendingBackground = new Map<string, PendingBackground>()
  /** Each woken chat's event count when its last mail notice went in, so a chat is woken again only after it has run a turn. */
  private readonly noticedAt = new Map<string, number>()

  /**
   * The messaging rules for a command-line agent in a Terminal chat. Claude
   * Code and Codex read no system prompt of IDEalize's, so until 8 Oct 2026
   * they were never told how notes work or that a note is cut at the wire's
   * limit. `@idealize/ui-terminal` passes this on the CLI's launch line.
   * @returns the same text every harness agent carries in its prompt.
   */
  terminalKnowledge(): string {
    return COMMANDS_SECTION.text
  }

  /**
   * Type a wake line into a chat's terminal, when the chat has one open.
   * Held lines are dropped once the agent has read its inbox.
   * @param sessionId - the recipient chat.
   * @param text - the notice.
   * @returns true when the chat has a terminal, so its own agent is not woken.
   */
  private nudgeTerminal(sessionId: string, text: string): boolean {
    return this.terminals()?.nudge?.(sessionId, text, () => this.store.unread(sessionId) > 0) === true
  }

  /** The terminal plugin, when composed; probed by name because comm takes no dependency on it. */
  private terminals(): TerminalsLike | undefined {
    return (this.ctx as unknown as { get(name: string): unknown }).get('idealizeTerminals') as TerminalsLike | undefined
  }

  /**
   * Whether every agent is paused (feedback 495cec0a): while it holds, notes
   * still land in their inboxes and wake nobody, and Resume wakes the chats
   * whose inbox filled meanwhile ({@link releaseHeldMail}).
   * @returns true from Pause until Resume.
   */
  private held(): boolean {
    const pause = (this.ctx as unknown as { get(name: string): unknown }).get('idealizePause') as { held?: () => boolean } | undefined
    return pause?.held?.() === true
  }

  /**
   * Resume's half of the wake hold: every chat outside `skip` with notes
   * waiting is woken the way its first note would have woken it. A stored chat
   * stays asleep, as it would have without the pause.
   * @param skip - the chats Resume is already telling to carry on.
   */
  async releaseHeldMail(skip: ReadonlySet<string>): Promise<void> {
    for (const entry of await this.roster()) {
      if (skip.has(entry.id) || this.store.unread(entry.id) === 0) continue
      const fromStudio = this.store.peek(entry.id).some(message => message.from === STUDIO_SENDER)
      const notice = fromStudio ? STUDIO_MAIL_NOTICE : MAIL_NOTICE
      if (this.nudgeTerminal(entry.id, notice)) continue
      if (entry.live === undefined || !wakeable(entry.live)) continue
      entry.live.followup(createUserMessage({
        content: [{ type: 'text', text: notice }],
        source: { kind: 'plugin', plugin: 'idealize-comm', form: 'notice', summary: fromStudio ? 'Studio mail' : 'Mail' },
      }))
    }
  }

  constructor(ctx: Context, options: { store: CommStore; config: () => CommConfig; noteLog?: NoteLog }) {
    super(ctx, 'idealizeComm')
    this.store = options.store
    this.noteLog = options.noteLog ?? new NoteLog(noteLogPath(dirname(dirname(options.store.path))))
    this.config = options.config
    ctx.effect(() => () => {
      for (const pending of this.pendingBackground.values()) clearTimeout(pending.timer)
      this.pendingBackground.clear()
    }, 'idealize-comm: cancel pending background notes')
  }

  /** The durable state, for listeners the plugin wires around this service. */
  get state(): CommStore {
    return this.store
  }

  /** Name draws in flight, so `session/created` and session start cannot both draw for one session. */
  private readonly naming = new Map<string, Promise<string>>()

  /**
   * Give a session its agent name if it has none: the project's pool is
   * recorded on first use and the draw is logged to the session so the model
   * and the sidebar both learn it.
   * @param session - the session to name.
   * @returns the name, new or existing.
   */
  ensureName(session: Session): Promise<string> {
    const id = String(session.header.id)
    const pending = this.naming.get(id)
    if (pending !== undefined) return pending
    const draw = this.drawName(session, id).finally(() => { this.naming.delete(id) })
    this.naming.set(id, draw)
    return draw
  }

  private async drawName(session: Session, id: string): Promise<string> {
    await this.store.load()
    // The Studio manager is Powell by name (2.0.0): a chat drawn a pool name
    // before the role moved to Powell's preset is renamed on its next start.
    const manager = this.store.role(id) === 'studio-agent' || roleOfPreset(resolveSessionPreset(session), this.config()) === 'studio-agent'
    const existing = this.store.name(id) ?? foldAgentName(session.events)
    if (existing !== undefined && (!manager || existing === STUDIO_AGENT_NAME)) {
      if (this.store.name(id) === undefined) await this.store.setName(id, existing)
      return existing
    }
    let name: string
    let pool: number
    if (manager) {
      name = STUDIO_AGENT_NAME
      pool = -1
    } else {
      const project = session.header.cwd ?? ''
      pool = poolFor(project, this.store.pools())
      if (this.store.pools()[project] === undefined) await this.store.setPool(project, pool)
      name = pickName(pool, this.store.takenNames())
    }
    await this.store.setName(id, name)
    try {
      // Ignorable: the comm store is the name's source of truth, so a build
      // without this event's vocabulary still reads the log (envelope contract
      // on SessionEvent.ignorable).
      session.append('idealize/agent-name', { name, pool }, { ignorable: true })
    } catch (error) {
      this.ctx.logger.warn(`idealize-comm: name for ${id} not logged: ${String(error)}`)
    }
    return name
  }

  /**
   * Record a role for a session whose preset carries one and give it the
   * role's task title. No-op for presets outside the mapping.
   * @param session - the session to take the role.
   * @param presetId - the session's preset id, matched against the role mapping.
   * @returns the adopted role, or `undefined` when the preset carries none.
   */
  async adoptRole(session: Session, presetId: string | undefined): Promise<CommRole | undefined> {
    const role = roleOfPreset(presetId, this.config())
    if (role === undefined) return undefined
    await this.store.load()
    const id = String(session.header.id)
    if (this.store.role(id) !== role) await this.store.setRole(id, role)
    // One Studio manager: an earlier coordinator chat gives the role up, so
    // Studio posts and the `studio-agent` alias reach Powell alone.
    if (role === 'studio-agent') {
      for (const [other, held] of Object.entries(this.store.roles())) {
        if (other !== id && held === 'studio-agent') await this.store.setRole(other, undefined)
      }
    }
    const titles = this.ctx.get('sessionTitle')
    if (titles !== undefined && titles.get(session)?.title !== ROLE_TITLES[role]) {
      try {
        titles.rename(session, ROLE_TITLES[role])
      } catch (error) {
        this.ctx.logger.warn(`idealize-comm: role title for ${id} not set: ${String(error)}`)
      }
    }
    return role
  }

  /**
   * Every addressable session: live agents first, then persisted sessions not currently live.
   * @returns the roster entries in address order.
   */
  /**
   * Every addressable chat. The Studio chat (the `studio` space) is the
   * person's own seat and never lists: it is neither named nor a delivery
   * target.
   * @returns the roster, live chats first.
   */
  async roster(): Promise<RosterEntry[]> {
    await this.store.load()
    const entries = new Map<string, RosterEntry>()
    const titles = this.ctx.get('sessionTitle')
    const agents = this.ctx.get('agents')
    for (const agent of agents?.roots() ?? []) {
      const header = agent.session.header
      if (header.origin === 'subagent' || foldSpace(agent.session.events) === 'studio') continue
      const id = String(header.id)
      const name = this.store.name(id) ?? foldAgentName(agent.session.events)
      entries.set(id, {
        id,
        ...name === undefined ? {} : { name },
        label: titles?.get(agent.session)?.title ?? this.store.title(id) ?? (header.cwd === undefined ? id : basename(header.cwd)),
        ...header.cwd === undefined ? {} : { cwd: header.cwd },
        role: this.store.role(id) ?? 'chat',
        running: agent.status === 'running',
        live: agent,
      })
    }
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence !== undefined) {
      const cache = this.ctx.get('sessionProjectionCache')
      for (const header of await persistence.list()) {
        const id = String(header.id)
        if (header.origin === 'subagent' || entries.has(id)) continue
        // The Studio chat is the person's seat, never a participant: a cold
        // listing reads its space off the projection checkpoint.
        if (cache?.cachedSnapshot(header)?.values.space?.space === 'studio') continue
        const name = this.store.name(id)
        entries.set(id, {
          id,
          ...name === undefined ? {} : { name },
          label: this.store.title(id) ?? (header.cwd === undefined ? id : basename(header.cwd)),
          ...header.cwd === undefined ? {} : { cwd: header.cwd },
          role: this.store.role(id) ?? 'chat',
          running: false,
          live: undefined,
        })
      }
    }
    return [...entries.values()]
  }

  /**
   * The notice naming the other chats open in a new chat's project.
   * @param session - the new chat.
   * @returns the notice, or undefined when it is alone there.
   */
  async peers(session: Session): Promise<string | undefined> {
    const roster = await this.roster()
    const roots = this.ctx.get('workspaceRegistry')?.list().map(workspace => workspace.path) ?? []
    return peersNotice(String(session.header.id), session.header.cwd, roster.map(entry => this.info(entry)).map(info => ({
      id: info.id,
      ...info.name === undefined ? {} : { name: info.name },
      title: info.title,
      ...info.projectPath === undefined ? {} : { projectPath: info.projectPath },
      role: info.role,
      status: info.status ?? (info.running ? 'working' : 'idle'),
      live: info.live,
    })), roots)
  }

  private info(entry: RosterEntry): CommSessionInfo {
    return {
      id: entry.id,
      ...entry.name === undefined ? {} : { name: entry.name },
      title: entry.label,
      ...entry.cwd === undefined ? {} : { projectPath: entry.cwd },
      // Cleaned again on the way out: a line stored before the cap still reads safely.
      status: Wire.cleanStatus(this.store.status(entry.id) ?? (entry.running ? 'working' : 'idle')),
      unread: this.store.unread(entry.id),
      role: entry.role,
      running: entry.running,
      live: entry.live !== undefined,
    }
  }

  /**
   * Add one line to the note log. A full or unwritable disk must not stop chats
   * talking to each other, so a failed write is logged and dropped.
   * @param entry - the act to record.
   */
  private async logNote(entry: NoteLogEntry): Promise<void> {
    try {
      await this.noteLog.append(entry)
    } catch (error) {
      this.ctx.logger.warn(`idealize-comm: note log not written: ${String(error)}`)
    }
  }

  /** Record a chat's refused attempt. */
  private logRefusal(request: CommRequest, reason: string): Promise<void> {
    return this.logNote({
      at: new Date().toISOString(),
      kind: 'refused',
      from: request.from ?? '?',
      command: request.command,
      ...request.target === undefined ? {} : { to: request.target },
      ...request.path === undefined ? {} : { body: request.path },
      reason,
    })
  }

  private async deliver(dest: RosterEntry, message: CommMessage): Promise<void> {
    await this.logNote({
      at: message.timestamp,
      kind: 'note',
      from: message.from,
      ...message.fromLabel === undefined ? {} : { fromLabel: message.fromLabel },
      to: dest.id,
      toLabel: dest.name ?? dest.label,
      body: message.body,
    })
    await this.store.deliver(dest.id, message)
    const unread = this.store.unread(dest.id)
    this.ctx.emit('idealize/comm-mail', dest.id, message, unread)
    this.ctx.get('idealizeBridge')?.buffer.push({
      kind: 'mail',
      title: `Message → ${dest.label}`,
      body: `${message.fromLabel ?? message.from}: ${message.body}`,
      sessionId: dest.id,
    })
  }

  /**
   * The board's rows, newest first.
   * @param scope - the project folder to keep, or undefined for every project.
   * @returns the board response.
   */
  private board(scope: string | undefined): CommResponse {
    const rows = this.store.rungs()
      .filter(row => scope === undefined || row.projectPath === scope)
      .sort((left, right) => right.updated.localeCompare(left.updated))
    return { ok: true, info: rows.length === 0 ? 'no pieces reported yet' : `${rows.length} piece(s)`, rungs: rows }
  }

  /**
   * Answer one wire request. Never throws for a caller mistake; those come back as `ok: false`.
   * A chat's shell also answers to the note limits, and what it tries past
   * its bounds goes in the note log.
   * @param request - the command envelope from the wire.
   * @param caller - who the host's launch gate proved sent it.
   * @returns the command's response payload.
   */
  async handle(request: CommRequest, caller: CommCaller = { shell: false }): Promise<CommResponse> {
    if (!caller.shell) return this.answer(request, caller)
    if (caller.claimedFrom !== undefined && caller.claimedFrom !== request.from) {
      await this.logRefusal(request, `claimed to be '${caller.claimedFrom}'; recorded as the chat its key proves`)
    }
    const sender = request.from ?? '?'
    const verdict = interrupts(request)
      ? this.attentionLimiter.take(sender)
      : NOTE_COMMANDS.has(request.command) || (request.command === 'people' && request.target !== undefined) ? this.noteLimiter.take(sender) : { ok: true as const }
    if (!verdict.ok) {
      const error = `this chat has sent too many messages for now. Wait ${String(verdict.retryAfterSeconds)} seconds, or put what you need to say in a note in the project's documentation folder`
      if (verdict.first) await this.logRefusal(request, error)
      return failure(error)
    }
    const response = await this.answer(request, caller)
    if (!response.ok && AUDITED_COMMANDS.has(request.command)) await this.logRefusal(request, response.error ?? 'refused')
    return response
  }

  /**
   * The app's lines of the note log, newest last, for the Studio to show.
   * @param limit - how many to return, at most 1000.
   * @returns the entries.
   */
  noteHistory(limit: number): Promise<NoteLogEntry[]> {
    return this.noteLog.read(Math.max(1, Math.min(limit, 1000)))
  }

  /** The Director's command handler, set once the Director starts. */
  private director: DirectorHandler | undefined

  /**
   * Hand the `director` command to the Director.
   * @param handler - runs one action and returns the text to print.
   */
  setDirector(handler: DirectorHandler | undefined): void {
    this.director = handler
  }

  private async answer(request: CommRequest, caller: CommCaller): Promise<CommResponse> {
    // Two commands read no roster, and building one walks every stored chat:
    // a ping, and a board nobody sent (its scope is the path alone). The bars
    // poll the second every couple of seconds.
    if (request.command === 'ping') return { ok: true, info: 'pong' }
    if (request.command === 'board' && request.from === undefined) return this.board(request.path)
    const roster = await this.roster()
    const me = request.from === undefined ? undefined : roster.find(entry => entry.id === request.from)
    const find = (target: string): { ok: true; session: RosterEntry } | { ok: false; error: string } => {
      const resolution = resolveTarget(target, roster, request.from)
      if (!resolution.ok) return resolution
      const entry = roster.find(candidate => candidate.id === resolution.session.id)
      return entry === undefined ? { ok: false, error: `no session matching '${target}'` } : { ok: true, session: entry }
    }

    switch (request.command) {
      case 'list':
        return { ok: true, sessions: roster.map(entry => this.info(entry)) }

      case 'notify': {
        const asked = caller.shell ? senderLabel(me) : undefined
        // A chat can't dress its message as the system's: its name is the title.
        const title = asked ?? request.title ?? 'IDEalize'
        const full = asked !== undefined ? `${asked}, a chat in IDEalize` : me === undefined ? title : `${title} · ${me.label}`
        const body = asked === undefined ? request.body ?? '' : Wire.clampNote(request.body ?? '')
        this.ctx.emit('idealize/comm-notify', full, body, asked === undefined && request.sound === true)
        this.ctx.get('idealizeBridge')?.buffer.push({
          kind: 'notify',
          title: full,
          body,
          ...me === undefined ? {} : { sessionId: me.id },
        })
        if (asked !== undefined) await this.askPerson(me, body)
        return { ok: true }
      }

      // A terminal agent's own hook reporting its turn (`idealize turn stop`
      // from Claude Code's Stop hook), so the done chime follows the agent
      // rather than a guess from its output (feedback 1047a635).
      case 'turn': {
        if (me === undefined) return failure('turn needs a chat')
        if (request.turn === undefined) return failure(`turn needs one of ${COMM_TURNS.join('|')}`)
        return this.terminals()?.turn?.(me.id, request.turn) === true ? { ok: true } : failure('this chat has no terminal open here')
      }

      case 'director': {
        // The Director's controls: anyone may read them; only the person
        // (the app) and the Studio manager may change them or answer a proposal.
        const handler = this.director
        if (handler === undefined) return failure('the Director is not running')
        const action = request.body ?? 'status'
        if (caller.shell && me?.role !== 'studio-agent' && !['status', 'lessons'].includes(action)) {
          return failure('only the person or the Studio manager can change the Director')
        }
        const result = await handler(action, request.target, request.title, request.name)
        return result.ok ? { ok: true, info: result.info } : failure(result.error)
      }

      case 'people': {
        const people = (this.ctx as unknown as { get(name: string): unknown }).get('idealizePeople') as PeopleLike | undefined
        if (people === undefined) return failure('People is not part of this build')
        try {
          if (request.target === undefined) {
            const names = await people.reachable()
            return { ok: true, info: names.length === 0 ? 'Nobody else has joined People yet.' : names.map(name => JSON.stringify(name)).join('\n') }
          }
          const reached = await people.tell(request.target, request.body ?? '', senderLabel(me))
          return { ok: true, info: `sent to ${JSON.stringify(reached)}; any reply goes to the person in their People tab` }
        } catch (error) {
          // The People service states its refusals in words fit to pass on (signed out, unknown name, blocked, rate limit).
          return failure(error instanceof Error ? error.message : String(error))
        }
      }

      case 'send': {
        if (request.target === undefined) return failure('missing target')
        const found = find(request.target)
        if (!found.ok) return failure(`${found.error}. If that is a person, send with \`idealize people send\`.`)
        const { text, truncated } = Wire.clamp(request.body ?? '')
        // The Studio chat's addressed post arrives as the person; the label
        // and the wake notice say so, since the reply belongs in the Studio.
        const fromStudio = request.from === STUDIO_SENDER
        const message: CommMessage = {
          from: request.from ?? '?',
          ...me !== undefined ? { fromLabel: me.name ?? me.label } : fromStudio ? { fromLabel: STUDIO_SENDER_LABEL } : {},
          body: text,
          timestamp: new Date().toISOString(),
          ...request.piece === undefined ? {} : { piece: request.piece },
          ...request.rung === undefined ? {} : { rung: request.rung },
          ...request.blocker === undefined ? {} : { blocker: request.blocker },
        }
        await this.deliver(found.session, message)
        // A live, idle recipient with nothing else waiting is invoked once, so
        // an agent another agent asks a question of answers instead of the
        // note sitting until the person next talks to it.
        const recipient = found.session.live
        const notice = fromStudio ? STUDIO_MAIL_NOTICE : MAIL_NOTICE
        const notSelf = found.session.id !== request.from
        const first = notSelf && this.store.unread(found.session.id) === 1
        // A Terminal chat's agent is the program in its shell: the notice is
        // typed there once, and its own agent behind the terminal stays asleep.
        const typed = first && !this.held() && this.nudgeTerminal(found.session.id, notice)
        // An idle chat is woken again when it has run a turn since its last
        // notice and still has notes unread: one that ended a turn without
        // reading its inbox would otherwise leave every later note (a second
        // Studio question) unanswered. Two notes before it starts its turn
        // still wake it once.
        const seen = recipient === undefined ? undefined : recipient.session.events.length
        if (typed && seen !== undefined) this.noticedAt.set(found.session.id, seen)
        const moved = seen !== undefined && this.noticedAt.get(found.session.id) !== seen
        if (notSelf && !typed && (first || moved) && !this.held() && recipient !== undefined && wakeable(recipient)) {
          recipient.followup(createUserMessage({
            content: [{ type: 'text', text: notice }],
            source: { kind: 'plugin', plugin: 'idealize-comm', form: 'notice', summary: fromStudio ? 'Studio mail' : 'Mail' },
          }))
          this.noticedAt.set(found.session.id, recipient.session.events.length)
        }
        return {
          ok: true,
          info: `delivered to ${found.session.label} (${found.session.id})`,
          ...truncated ? { warning: TRUNCATION_WARNING } : {},
        }
      }

      case 'inbox':
      case 'peek': {
        if (me === undefined) return failure('unknown sender session')
        const messages = request.command === 'inbox' ? await this.store.drain(me.id) : this.store.peek(me.id)
        const last = messages.at(-1)
        if (request.command === 'inbox' && last !== undefined) {
          this.ctx.emit('idealize/comm-mail', me.id, last, 0)
        }
        return { ok: true, messages }
      }

      // The inbox is emptied by reading it; a chat's own lines stay here.
      case 'notes': {
        if (me === undefined) return failure('unknown sender session')
        const notes = await this.noteLog.read(Math.max(1, Math.min(request.limit ?? 20, 100)), me.id)
        return { ok: true, notes }
      }

      case 'rung': {
        if (me === undefined) return failure('unknown sender session')
        const rawPiece = (request.piece ?? '').trim()
        if (rawPiece === '') return failure('missing piece')
        const piece = Wire.clampNote(rawPiece)
        const rung = Wire.normalise(request.rung ?? '')
        if (!Wire.rungs.includes(rung)) return failure(`unknown rung '${rung}' — one of: ${Wire.rungs.join(', ')}`)
        const blocker = Wire.normalise(request.blocker ?? 'none')
        if (!Wire.blockers.includes(blocker)) return failure(`unknown blocker '${blocker}' — one of: ${Wire.blockers.join(', ')}`)
        const note = request.body === undefined || request.body === '' ? undefined : Wire.clampNote(request.body)
        const state: CommRung = {
          piece,
          rung,
          blocker,
          ...note === undefined || note === '' ? {} : { note },
          session: me.id,
          sessionLabel: me.name ?? me.label,
          ...me.cwd === undefined ? {} : { projectPath: me.cwd },
          updated: new Date().toISOString(),
        }
        await this.store.setRung(me.id, state)
        const line = Wire.statusLine({
          ...me.cwd === undefined ? {} : { project: basename(me.cwd) },
          piece,
          rung,
          blocker,
          session: me.id,
          ...state.note === undefined ? {} : { note: state.note },
        })
        // The ladder's conduit is the group chat (JJ, 1 Sep): the status line
        // posts to the project timeline, visible to everyone and invoking
        // nobody. A chat outside a project records the board alone.
        const studio = this.ctx.get('idealizeStudio')
        if (studio !== undefined && me.cwd !== undefined && me.cwd !== '' && me.cwd !== '/') {
          await studio.record({ project: me.cwd, author: me.id, kind: 'message', body: line })
          return { ok: true, info: `${line}  → group chat` }
        }
        return { ok: true, info: line }
      }

      case 'board':
        return this.board(request.path ?? me?.cwd)

      case 'setStatus': {
        if (me === undefined) return failure('unknown sender session')
        const text = Wire.cleanStatus(request.body ?? '')
        await this.store.setStatus(me.id, text === '' ? undefined : text)
        return { ok: true }
      }

      case 'focus': {
        if (request.target === undefined) return failure('no session matching target')
        const found = find(request.target)
        if (!found.ok) return failure(found.error)
        // The person's screen moves on the person's say-so: a chat's shell can
        // only ask them to look.
        if (caller.shell) {
          const wanted = found.session.name ?? found.session.label
          await this.askPerson(me, `Please look at the chat ${wanted}.`)
          return { ok: true, info: `asked the person to look at ${wanted}; their screen did not change` }
        }
        this.ctx.emit('idealize/comm-focus', found.session.id)
        this.ctx.get('idealizeBridge')?.buffer.push({
          kind: 'focus',
          title: `Show ${found.session.label}`,
          body: '',
          sessionId: found.session.id,
        })
        return { ok: true }
      }

      case 'reveal':
        return this.reveal(request, roster, me, caller)

      case 'transcript': {
        const target = request.target ?? request.from
        if (target === undefined) return failure('unknown session')
        const found = find(target)
        if (!found.ok) return failure(found.error)
        if (caller.shell && !this.mayRead(me, found.session)) {
          return failure(`${found.session.name ?? found.session.label} is in another project, and a chat can only read the chats in its own`)
        }
        const limit = Math.max(1, Math.min(request.limit ?? 10, 50))
        const read = await this.exchangesOf(found.session)
        if (read === undefined) return failure(`no transcript available for ${found.session.id}`)
        const exchanges = read.exchanges.slice(-limit).map(exchange => ({
          ...exchange,
          ...exchange.answer !== undefined && exchange.answer.length > 4000
            ? { answer: `${exchange.answer.slice(0, 4000)}…` }
            : {},
        }))
        return { ok: true, exchanges }
      }

      case 'agents':
        return { ok: true, agents: await this.agents(request, roster, me, caller) }

      case 'spawn':
        return this.spawn(request, me, roster, caller)

      case 'task':
      case 'progress':
      case 'blocked':
      case 'need':
      case 'done':
      case 'post':
      case 'chat':
      case 'studio':
      case 'handoff':
      case 'accept':
      case 'reject':
      case 'decide':
      case 'synthesis':
        return this.studioCommand(request, me, roster, find)
    }
  }

  /**
   * The Studio task commands: assignments and reports write the project's
   * timeline through `ctx.idealizeStudio`; `studio` reads its folded state.
   * Reports record structured events and invoke nobody — routine status stays
   * off every other model's context until that chat reads the board itself.
   */
  private async studioCommand(
    request: CommRequest,
    me: RosterEntry | undefined,
    roster: readonly RosterEntry[],
    find: (target: string) => { ok: true; session: RosterEntry } | { ok: false; error: string },
  ): Promise<CommResponse> {
    const studio = this.ctx.get('idealizeStudio')
    if (studio === undefined) return failure('the Studio timeline is not composed')
    const label = (id: string): string | undefined => {
      const entry = roster.find(candidate => candidate.id === id)
      return entry === undefined ? undefined : entry.name ?? entry.label
    }

    // The Studio coordinator belongs to no project: its board, posts, decisions
    // and deliveries live on the Studio's own timeline, the one the person's
    // Studio chat reads and the phone relay forwards. Recording them on its
    // working folder (the harness home) put its replies where nothing looked
    // (JJ, 14 Sep 2026).
    const own = (entry: RosterEntry | undefined): string | undefined =>
      entry !== undefined && this.store.role(entry.id) === 'studio-agent' ? STUDIO_PROJECT : entry?.cwd
    if (request.command === 'studio') {
      const project = request.path !== undefined && request.path !== '' ? resolve(request.path) : own(me)
      if (project === undefined || project === '' || project === '/') return failure('this chat isn\'t in a project folder — pass --path')
      const state = await studio.state(project)
      const tasks: StudioTaskRow[] = state.tasks.map((task) => {
        const ownerLabel = label(task.owner)
        const attentionOwnerLabel = task.attentionOwner === undefined ? undefined : label(task.attentionOwner)
        return {
          id: task.id,
          goal: task.goal,
          owner: task.owner,
          ...ownerLabel === undefined ? {} : { ownerLabel },
          state: task.state,
          attention: task.attention,
          ...task.attentionOwner === undefined ? {} : { attentionOwner: task.attentionOwner },
          ...attentionOwnerLabel === undefined ? {} : { attentionOwnerLabel },
          updated: task.updated,
        }
      })
      return {
        ok: true,
        info: tasks.length === 0 ? 'no tasks yet' : `${tasks.length} task(s)`,
        tasks,
        ...state.synthesis === undefined
          ? {}
          : { synthesis: { body: state.synthesis.body, stale: state.synthesis.stale, at: state.synthesis.at } },
      }
    }

    if (me === undefined) return failure('unknown sender session')
    const project = own(me)
    if (project === undefined || project === '' || project === '/') return failure('this chat isn\'t in a project folder')

    if (request.command === 'decide') {
      const text = (request.body ?? '').trim()
      if (text === '') return failure('missing decision text')
      await studio.record({ project, author: me.id, kind: 'decision', subtype: 'accepted', body: text })
      return { ok: true, info: 'decision recorded' }
    }

    if (request.command === 'synthesis') {
      if (this.store.role(me.id) === undefined) return failure('only the coordinator publishes the synthesis')
      const text = (request.body ?? '').trim()
      if (text === '') return failure('missing synthesis text')
      await studio.record({ project, author: me.id, kind: 'synthesis', subtype: 'current', body: text })
      return { ok: true, info: 'synthesis published' }
    }

    if (request.command === 'post') {
      const text = (request.body ?? '').trim()
      if (text === '') return failure('missing post text')
      // A group post: on the timeline for everyone, invoking nobody.
      await studio.record({ project, author: me.id, kind: 'message', body: text })
      return { ok: true, info: 'posted to the group chat' }
    }

    if (request.command === 'chat') {
      const events = await studio.timeline(project)
      const wanted = Math.max(1, Math.min(request.limit ?? 20, 100))
      const lines = events
        .filter(event => event.kind === 'message')
        .slice(-wanted)
        .map((event) => {
          const author = label(event.author) ?? event.author
          const target = event.target === undefined ? '' : ` → ${label(event.target) ?? event.target}`
          return `[${event.at}] ${author}${target}: ${event.body ?? ''}`
        })
      return { ok: true, info: lines.length === 0 ? 'no group-chat messages yet' : lines.join('\n') }
    }

    if (request.command === 'task') {
      const goal = (request.body ?? '').trim()
      if (goal === '') return failure('missing task goal')
      if (request.target === undefined) return failure('missing --to owner')
      const found = find(request.target)
      if (!found.ok) return failure(found.error)
      const taskId = `t-${randomUUID().slice(0, 8)}`
      const { delivery } = await studio.deliver({
        project,
        author: me.id,
        kind: 'assignment',
        subtype: 'new-task',
        target: found.session.id,
        taskId,
        body: goal,
      })
      return { ok: true, info: `${taskId} → ${found.session.name ?? found.session.label} (${delivery})` }
    }

    const taskId = (request.task ?? '').trim()
    if (taskId === '') return failure('missing task id')
    const state = await studio.state(project)
    if (!state.tasks.some(task => task.id === taskId)) {
      return failure(`no task '${taskId}' in this project — run \`idealize studio\``)
    }

    switch (request.command) {
      case 'progress': {
        const note = (request.body ?? '').trim()
        await studio.record({
          project, author: me.id, kind: 'task-update', subtype: 'summary', taskId,
          ...note === '' ? {} : { body: note },
        })
        return { ok: true, info: `${taskId} → working` }
      }
      case 'blocked': {
        const cause = (request.body ?? '').trim()
        if (cause === '') return failure('missing blocker cause')
        let owner: RosterEntry | undefined
        if (request.owner !== undefined) {
          const found = find(request.owner)
          if (!found.ok) return failure(found.error)
          owner = found.session
        }
        await studio.record({
          project, author: me.id, kind: 'task-update', subtype: 'blocked', taskId, body: cause,
          ...owner === undefined ? {} : { target: owner.id },
        })
        return { ok: true, info: `${taskId} → waiting (blocked${owner === undefined ? ', unassigned' : ` on ${owner.name ?? owner.label}`})` }
      }
      case 'need': {
        const question = (request.body ?? '').trim()
        if (question === '') return failure('missing question')
        let target = 'user'
        let targetLabel = 'user'
        if (request.owner !== undefined && request.owner !== 'user') {
          const found = find(request.owner)
          if (!found.ok) return failure(found.error)
          target = found.session.id
          targetLabel = found.session.name ?? found.session.label
        }
        const subtype = request.action === true ? 'needs-action' : 'needs-input'
        await studio.record({ project, author: me.id, kind: 'request', subtype, taskId, target, body: question })
        return { ok: true, info: `${taskId} → waiting (${subtype} → ${targetLabel})` }
      }
      case 'done': {
        const outcome = (request.body ?? '').trim()
        if (outcome === '') return failure('missing outcome — say what was delivered')
        await studio.record({ project, author: me.id, kind: 'task-update', subtype: 'done', taskId, body: outcome })
        return { ok: true, info: `${taskId} → done (awaiting acknowledgement)` }
      }
      case 'handoff': {
        const task = state.tasks.find(candidate => candidate.id === taskId)
        if (task?.owner !== me.id) return failure('only the task\'s owner can offer it')
        if (task.handoff !== undefined) return failure(`already offered to ${label(task.handoff.to) ?? task.handoff.to}`)
        if (request.target === undefined) return failure('missing --to recipient')
        const found = find(request.target)
        if (!found.ok) return failure(found.error)
        if (found.session.id === me.id) return failure('a handoff names another chat')
        const reason = (request.body ?? '').trim()
        const { delivery } = await studio.deliver({
          project, author: me.id, kind: 'handoff', subtype: 'offered', target: found.session.id, taskId,
          ...reason === '' ? {} : { body: reason },
        })
        return { ok: true, info: `${taskId} offered to ${found.session.name ?? found.session.label} (${delivery})` }
      }
      case 'accept':
      case 'reject': {
        const task = state.tasks.find(candidate => candidate.id === taskId)
        const handoff = task?.handoff
        if (handoff === undefined) return failure(`no open handoff on '${taskId}'`)
        if (handoff.to !== me.id) return failure(`that handoff is addressed to ${label(handoff.to) ?? handoff.to}`)
        const reason = (request.body ?? '').trim()
        await studio.record({
          project, author: me.id, kind: 'handoff',
          subtype: request.command === 'accept' ? 'accepted' : 'rejected',
          taskId, source: { event: handoff.event },
          ...reason === '' ? {} : { body: reason },
        })
        return {
          ok: true,
          info: request.command === 'accept'
            ? `${taskId} is yours (was ${label(handoff.from) ?? handoff.from}'s)`
            : `${taskId} declined; ${label(handoff.from) ?? handoff.from} keeps it`,
        }
      }
      default:
        return failure(`unhandled studio command '${request.command}'`)
    }
  }

  private async eventsOf(entry: RosterEntry): Promise<readonly SessionEvent[] | undefined> {
    if (entry.live !== undefined) return entry.live.session.events
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) return undefined
    try {
      return (await persistence.inspect(SessionId(entry.id))).events
    } catch {
      return undefined
    }
  }

  /**
   * What a chat has been asked and has answered. A Terminal chat's own log
   * holds the terminal, so its CLI's conversation is read instead: Claude
   * Code's file, found from the chat's id (`claude-log.ts`).
   * @param entry - the chat.
   * @returns the exchanges and when the chat last moved, or undefined when nothing is readable.
   */
  private async exchangesOf(entry: RosterEntry): Promise<{ exchanges: CommExchange[]; at?: number } | undefined> {
    const events = await this.eventsOf(entry)
    const terminal = events !== undefined && foldSpace(events) === 'terminal'
    if (events !== undefined && !terminal) {
      const last = events.at(-1)?.time
      return { exchanges: foldExchanges(events), ...last === undefined ? {} : { at: last } }
    }
    try {
      const claude = await claudeExchanges(entry.id)
      if (claude !== undefined) return claude
    } catch (error) {
      this.ctx.logger.warn(`idealize-comm: could not read ${entry.id}'s conversation: ${String(error)}`)
    }
    return events === undefined ? undefined : { exchanges: [] }
  }

  /**
   * Every open chat the caller may read, with its last request and the end
   * of its latest reply: what Powell answers "what are the agents doing" from
   * (JJ, 16 Dec 2026). It reads logs and wakes nobody. The Studio manager
   * sees every project; any other chat sees its own project's chats.
   * @param request - `path` narrows the report to one project.
   * @param roster - every chat.
   * @param me - the asking chat.
   * @param caller - whether a chat's shell asked.
   * @returns the reports, by project, the most recently active first within each.
   */
  private async agents(
    request: CommRequest,
    roster: readonly RosterEntry[],
    me: RosterEntry | undefined,
    caller: CommCaller,
  ): Promise<CommAgentReport[]> {
    const roots = this.ctx.get('workspaceRegistry')?.list().map(workspace => workspace.path) ?? []
    const only = request.path !== undefined && request.path !== '' ? projectOf(resolve(request.path), roots) : undefined
    const working = new Set(this.terminals()?.working?.() ?? [])
    const chosen = roster.filter(entry => entry.live !== undefined
      && entry.id !== me?.id
      && entry.role !== 'studio-agent'
      && (!caller.shell || this.mayRead(me, entry))
      && (only === undefined || (entry.cwd !== undefined && projectOf(entry.cwd, roots) === only)))
    const reports = await Promise.all(chosen.map(async (entry): Promise<CommAgentReport & { at: number; project: string }> => {
      const read = await this.exchangesOf(entry)
      const last = read?.exchanges.at(-1)
      const status = this.store.status(entry.id)
      const at = read?.at ?? 0
      return {
        id: entry.id,
        ...entry.name === undefined ? {} : { name: entry.name },
        title: entry.label,
        ...entry.cwd === undefined ? {} : { projectPath: entry.cwd },
        state: entry.running || working.has(entry.id) ? 'working' : 'idle',
        ...status === undefined ? {} : { status: Wire.cleanStatus(status) },
        unread: this.store.unread(entry.id),
        ...at > 0 ? { lastActive: new Date(at).toISOString() } : {},
        ...last === undefined ? {} : { asked: noticeLabel(last.question) ?? clipStart(last.question, ASKED_CLIP) },
        ...last?.answer === undefined ? {} : { latest: clipEnd(last.answer, LATEST_CLIP) },
        at,
        project: entry.cwd === undefined ? '' : projectOf(entry.cwd, roots),
      }
    }))
    return reports
      .sort((a, b) => a.project.localeCompare(b.project) || b.at - a.at)
      .map(({ at: _at, project: _project, ...report }) => report)
  }

  /**
   * What the Director reads about one chat when it stops: whether it is
   * still busy or on a prompt, its unread notes, its project and role, and
   * its last request and reply in full.
   * @param chatId - the chat's session id.
   * @returns the view, or undefined when no open chat has that id.
   */
  async stopView(chatId: string): Promise<{
    id: string
    name: string
    project: string
    role: string | undefined
    busy: boolean
    waiting: boolean
    unread: number
    at: number
    asked: string | undefined
    reply: string | undefined
  } | undefined> {
    const entry = (await this.roster()).find(row => row.id === chatId)
    if (entry?.live === undefined) return undefined
    const terminals = this.terminals()
    const roots = this.ctx.get('workspaceRegistry')?.list().map(workspace => workspace.path) ?? []
    const read = await this.exchangesOf(entry)
    const last = read?.exchanges.at(-1)
    return {
      id: entry.id,
      name: entry.name ?? entry.label,
      project: entry.cwd === undefined ? '' : projectOf(entry.cwd, roots),
      role: entry.role,
      busy: entry.running || (terminals?.working?.() ?? []).includes(entry.id),
      waiting: (terminals?.waiting?.() ?? []).includes(entry.id),
      unread: this.store.unread(entry.id),
      at: read?.at ?? 0,
      asked: last === undefined ? undefined : noticeLabel(last.question) ?? last.question,
      reply: last?.answer,
    }
  }

  /**
   * Whether a chat's shell may read another chat's transcript: its own, any in
   * its project, and any for the Studio manager, which spans every project.
   * @param me - the reading chat, undefined when the roster does not hold it.
   * @param other - the chat to read.
   * @returns true when the read stays in bounds.
   */
  private mayRead(me: RosterEntry | undefined, other: RosterEntry): boolean {
    if (me === undefined) return false
    if (me.id === other.id || me.role === 'studio-agent') return true
    if (me.cwd === undefined || other.cwd === undefined) return false
    const roots = this.ctx.get('workspaceRegistry')?.list().map(workspace => workspace.path) ?? []
    return projectOf(me.cwd, roots) === projectOf(other.cwd, roots)
  }

  /**
   * Put a line from a chat in front of the person, the only way a chat's shell
   * reaches their attention: a request naming them on the project's Studio
   * timeline, under the chat's own name, which `@idealize/notify` raises as an
   * alert (the `needs-input` row of its table). Nothing on screen moves until
   * they open it.
   * @param me - the asking chat.
   * @param text - what it asks.
   * @returns true when the line reached a timeline.
   */
  private async askPerson(me: RosterEntry | undefined, text: string): Promise<boolean> {
    const studio = this.ctx.get('idealizeStudio')
    if (studio === undefined || me === undefined) return false
    const project = this.store.role(me.id) === 'studio-agent' ? STUDIO_PROJECT : me.cwd
    if (project === undefined || project === '' || project === '/') return false
    await studio.record({ project, author: me.id, kind: 'request', subtype: 'needs-input', target: 'user', body: text })
    return true
  }

  private async reveal(
    request: CommRequest,
    roster: readonly RosterEntry[],
    me: RosterEntry | undefined,
    caller: CommCaller,
  ): Promise<CommResponse> {
    const raw = request.target
    if (raw === undefined || raw === '') return failure('missing path')
    let path: string
    try {
      path = await realpath(resolve(raw))
    } catch {
      return failure(`no such file: ${resolve(raw)}`)
    }
    const owners: RosterEntry[] = []
    for (const entry of roster) {
      if (entry.cwd === undefined) continue
      let root: string
      try {
        root = await realpath(entry.cwd)
      } catch {
        continue
      }
      if (path === root || path.startsWith(`${root}${sep}`)) owners.push(entry)
    }
    const owner = owners.find(entry => entry.id === me?.id) ?? owners[0]
    if (owner === undefined) return failure(`${path} isn't inside any folder open in IDEalize`)
    // A chat's shell can point at a file. Opening it is the person's call, and
    // a file that would run when opened is refused outright.
    const askedToOpen = caller.shell && request.open === true
    if (askedToOpen && await runsWhenOpened(path)) {
      return failure(`${basename(path)} would run when opened, so a chat can't open it`)
    }
    const open = request.open === true && !askedToOpen
    this.ctx.emit('idealize/comm-reveal', path, open, owner.id)
    this.ctx.get('idealizeBridge')?.buffer.push({
      kind: 'reveal',
      title: `Look at ${basename(path)}`,
      body: path,
      sessionId: owner.id,
    })
    if (askedToOpen) {
      await this.askPerson(me, `Please open ${basename(path)}.`)
      return { ok: true, info: `revealed ${basename(path)} in ${owner.label} and asked the person to open it` }
    }
    return { ok: true, info: `revealed ${basename(path)} in ${owner.label}` }
  }

  /**
   * The one-line mailbox note a Studio event earns, or undefined for the
   * events that must not invoke anyone (FR-P0-15: routine status changes the
   * fold and wakes nobody).
   * @param event - the committed Studio event.
   * @returns the note, or undefined when the event is not a wake trigger.
   */
  private wakeLine(event: StudioEvent): string | undefined {
    if (event.author === 'idealize') return undefined
    const body = event.body === undefined || event.body === '' ? '' : `: ${event.body}`
    if (event.kind === 'task-update' && event.subtype === 'blocked' && event.target === undefined) {
      return `unowned blocker on ${event.taskId ?? '?'}${body}`
    }
    if (event.kind === 'task-update' && event.subtype === 'done') return `${event.taskId ?? '?'} reported done${body}`
    if (event.kind === 'decision') return `decision recorded${body}`
    if (event.kind === 'delivery') return `delivery linked on ${event.taskId ?? '?'}${body}`
    if (event.kind === 'handoff' && event.subtype === 'accepted') return `${event.taskId ?? '?'} changed hands (accepted by ${event.author})`
    // A group post is addressed to everyone, so the coordinator hears about
    // it (JJ, 2 Sep); an addressed message reached its own recipient instead.
    if (event.kind === 'message' && event.target === undefined) return `group post from ${event.author}${body}`
    return undefined
  }

  /**
   * Wake the project's coordinator for a qualifying Studio event: a mailbox
   * note always, plus one model invocation when the coordinator is live,
   * idle, and had an empty mailbox — so a burst invokes it once and the rest
   * waits in the inbox. The event's own author is never woken.
   * @param event - the committed Studio event.
   */
  async wakeCoordinator(event: StudioEvent): Promise<void> {
    const line = this.wakeLine(event)
    if (line === undefined) return
    const roster = await this.roster()
    const coordinator = roster.find(entry => entry.role === 'project-agent' && entry.cwd === event.project)
    if (coordinator === undefined || coordinator.id === event.author) return
    await this.deliver(coordinator, {
      from: 'studio',
      fromLabel: 'Studio',
      body: `[studio] ${line}`,
      timestamp: new Date().toISOString(),
    })
    if (this.store.unread(coordinator.id) !== 1 || this.held() || this.nudgeTerminal(coordinator.id, WAKE_NOTICE)) return
    if (coordinator.live !== undefined && wakeable(coordinator.live)) {
      coordinator.live.followup(createUserMessage({
        content: [{ type: 'text', text: WAKE_NOTICE }],
        source: { kind: 'plugin', plugin: 'idealize-comm', form: 'notice', summary: 'Studio wake' },
      }))
    }
  }

  /**
   * The safety net under the prompt's posting rule: when a turn that called a
   * generation tool ends and the agent posted nothing to the Studio during it,
   * one `idealize`-authored `message` on the project's timeline says who
   * generated what, with the artefact ids, and links the agent's chat through
   * `source.thread`. Nothing is recorded for a turn with no generation call,
   * a generation that stored no artefact (its failure is in the agent's own
   * chat), a chat outside a project, the Studio chat, or a turn in which the
   * agent posted itself (any `message` it authored, a `rung` line included).
   * The system author keeps the coordinator asleep: the line reports an act
   * and asks nobody to do anything. An artefact stored after the turn ended
   * (a `run_in_background` generation) takes the {@link noteBackgroundArtefact} path.
   * @param session - the session whose turn ended; its log is read up to that turn's end.
   * @param turn - the ended turn's number.
   * @returns the recorded line, or undefined when nothing was recorded.
   */
  async reportFinishedTurn(session: Session, turn: number): Promise<string | undefined> {
    const events = session.events
    const project = postingProject(session)
    if (project === undefined) return undefined
    const start = events.find(event => event.type === 'turn/start' && event.data.turn === turn)
    if (start === undefined) return undefined
    let generated = false
    const records: ArtefactSummary[] = []
    for (const event of events) {
      if (event.seq <= start.seq) continue
      if (event.type === 'turn/end' && event.data.turn === turn) break
      if (event.type === 'tool/call' && GENERATION_TOOLS.has(event.data.name)) generated = true
      else if (event.type === 'artefact/created') records.push(summarise(event.data.record))
    }
    if (!generated || records.length === 0) return undefined
    const studio = this.ctx.get('idealizeStudio')
    if (studio === undefined) return undefined
    const id = String(session.header.id)
    const posted = (await studio.timeline(project)).some(event =>
      event.kind === 'message' && event.author === id && Date.parse(event.at) >= start.time)
    if (posted) return undefined
    return this.postSystemLine(session, project, name => `${name} generated ${describeArtefacts(records)}`)
  }

  /**
   * The safety net's second path: a generation tool run with
   * `run_in_background` stores its artefacts after the turn that started it
   * has ended, where {@link reportFinishedTurn} never sees them. An
   * `artefact/created` event whose record names a generation tool as its
   * source, and whose own turn (`sourceTask.turnSeq`) has already ended,
   * joins the session's pending batch; the batch's window
   * (`backgroundPostDelayMs`) restarts on every arrival, and when it closes
   * one `idealize`-authored `message` reports the batch. An artefact whose
   * own turn is still running (every foreground generation), a chat outside a
   * project, and the Studio chat are ignored.
   * Disposing the plugin, or the session ({@link forgetSession}), drops a
   * pending batch unposted.
   * @param session - the session whose log gained the event; its log decides whether a turn is open.
   * @param event - the `artefact/created` event as appended.
   */
  noteBackgroundArtefact(session: Session, event: SessionEvent<'artefact/created'>): void {
    const record = event.data.record
    if (!GENERATION_TOOLS.has(record.sourceTask.toolName)) return
    if (!sourceTurnEnded(session.events, record.sourceTask.turnSeq, event.seq)) return
    if (postingProject(session) === undefined) return
    const id = String(session.header.id)
    const pending = this.pendingBackground.get(id)
    if (pending !== undefined) clearTimeout(pending.timer)
    const records = pending?.records ?? []
    records.push(summarise(record))
    const timer = setTimeout(() => {
      this.pendingBackground.delete(id)
      this.postBackgroundBatch(session, records).catch((error: unknown) => {
        this.ctx.logger.warn(`idealize-comm: background note failed: ${String(error)}`)
      })
    }, this.config().backgroundPostDelayMs)
    timer.unref()
    this.pendingBackground.set(id, { session, records, timer })
  }

  /**
   * Drop a session's pending background batch: the session is gone, so its
   * line would name a chat the Studio row cannot open.
   * @param session - the disposed session.
   */
  forgetSession(session: Session): void {
    const id = String(session.header.id)
    const pending = this.pendingBackground.get(id)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    this.pendingBackground.delete(id)
  }

  /**
   * Post the closed batch. The project is re-read at post time in case the
   * session's log changed while the window was open.
   * @returns the recorded line, or undefined when the Studio is not composed or the session no longer posts.
   */
  private async postBackgroundBatch(session: Session, records: readonly ArtefactSummary[]): Promise<string | undefined> {
    const project = postingProject(session)
    if (project === undefined) return undefined
    return this.postSystemLine(session, project, name => `${name} finished generating ${describeArtefacts(records)} in the background`)
  }

  /**
   * Record one system-authored line on the project's timeline, naming the
   * agent from the store, else the log, else the session id, and linking the
   * chat through `source.thread`.
   * @returns the recorded body, or undefined when no Studio service is composed.
   */
  private async postSystemLine(session: Session, project: string, compose: (name: string) => string): Promise<string | undefined> {
    const studio = this.ctx.get('idealizeStudio')
    if (studio === undefined) return undefined
    const id = String(session.header.id)
    await this.store.load()
    const body = compose(this.store.name(id) ?? foldAgentName(session.events) ?? id)
    await studio.record({ project, author: SYSTEM_AUTHOR, kind: 'message', body, source: { thread: id } })
    return body
  }

  /**
   * Start a new chat in a project with an opening brief. The child opens in
   * the background (no focus event), so the caller keeps the person's
   * attention; its task title is the caller's `--name`, else one read off the
   * brief. `--coordinator` starts the role chat on its Activity Agent
   * instead, or answers the existing one's id (one coordinator per project).
   */
  /**
   * What a role's chat is composed from: the agent registry, the role's
   * Activity Agent preset (when presets are composed) and the model, the
   * default selection unless the request names one. A Studio space (`ownModel`)
   * starts on Studio's own model instead. Shared by a fresh spawn
   * and a resume so the two never drift.
   */
  private async composition(role: CommRole | undefined, model: string | undefined, spacePreset?: string, ownModel?: 'studio'): Promise<
    | { ok: true; agents: Context['agents']; presets: Context['agentPresets'] | undefined; presetId: string | undefined; selection: { provider: string; model: string } }
    | { ok: false; failure: CommResponse }
  > {
    // Late-mounted plugins settle before the child composes, as the cron runner does.
    const loader = this.ctx.get('loader') as unknown as { await?: () => Promise<void> } | undefined
    await loader?.await?.()
    const agents = this.ctx.get('agents')
    const defaultModel = this.ctx.get('agentDefaultModel')
    if (agents === undefined || defaultModel === undefined) {
      return { ok: false, failure: failure('agent services unavailable (tree still composing or tearing down)') }
    }
    // A Studio chat starts on Studio's own model, which never follows Chat's. A model the request names belongs to Chat's route.
    const spaceModels = this.ctx.get('idealizeDefaultModel') as {
      forSpace?: (space: 'studio') => Promise<{ provider: string; model: string } | undefined>
    } | undefined
    const own = ownModel === undefined || model !== undefined ? undefined : await spaceModels?.forSpace?.(ownModel)
    const fallback = own ?? defaultModel.currentSelection()
    const selection = { provider: fallback.provider, model: model ?? fallback.model }
    const presets = this.ctx.get('agentPresets')
    let presetId: string | undefined
    if (presets !== undefined) {
      const wanted = role === undefined ? spacePreset : presetOfRole(role, this.config())
      try {
        presetId = (await presets.resolve(wanted)).id
      } catch (error) {
        const which = role === undefined ? spacePreset ?? 'default' : ROLE_TITLES[role]
        return { ok: false, failure: failure(`the ${which} Activity Agent is unavailable: ${error instanceof Error ? error.message : String(error)}`) }
      }
    }
    return { ok: true, agents, presets, presetId, selection }
  }

  /**
   * Resume a stored role chat on its own persisted history, composed as a
   * fresh one would be, and wake it once when its mailbox already holds
   * mail: `send` invokes only a live recipient with exactly one unread note,
   * so a backlog left from an earlier run would otherwise wait for the
   * person's next note and then still not be read.
   * @param existing - the stored roster entry (not live).
   * @param role - the role it carries.
   * @param model - the model the request names, if any.
   * @returns the resumed session's id, or why it could not be resumed.
   */
  private async revive(existing: RosterEntry, role: CommRole, model: string | undefined): Promise<CommResponse> {
    const composed = await this.composition(role, model)
    if (!composed.ok) return composed.failure
    const { agents, presets, presetId, selection } = composed
    let agent: Agent
    try {
      agent = (await agents.resume({
        resumeSessionId: SessionId(existing.id),
        agentOptions: { provider: selection.provider, model: selection.model },
        setup: async (agentCtx) => {
          const selected: ModelSelectionRef = { current: selection, assembled: undefined }
          installModelSelection(agentCtx, selected)
          if (presets !== undefined && presetId !== undefined) await presets.mount(agentCtx, presetId)
        },
      })).agent
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error))
    }
    if (this.store.unread(existing.id) > 0 && wakeable(agent) && !this.held()) {
      const fromStudio = this.store.peek(existing.id).some(message => message.from === STUDIO_SENDER)
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: fromStudio ? STUDIO_MAIL_NOTICE : MAIL_NOTICE }],
        source: { kind: 'plugin', plugin: 'idealize-comm', form: 'notice', summary: fromStudio ? 'Studio mail' : 'Mail' },
      }))
    }
    return { ok: true, info: existing.id }
  }

  private async spawn(
    request: CommRequest,
    me: RosterEntry | undefined,
    roster: readonly RosterEntry[],
    caller: CommCaller,
  ): Promise<CommResponse> {
    // The Studio coordinator belongs to no project: it is found by its role
    // alone, there is one, and it runs in the harness home because the Studio's
    // own records live there and it owns no project's files.
    const studio = request.studio === true
    // Powell runs in the home folder and acts across every project, so a chat
    // that reads hostile text must not be able to start it or hand it words
    // that read as the person's (security pass, 4 Nov 2026). A chat's shell
    // only learns its id; the person's own window starts it.
    if (studio && caller.shell) {
      if ((request.body ?? '').trim() !== '') return failure('a chat can\'t give Powell a brief. Send it a note instead with `idealize send studio-agent <text>`')
      const running = roster.find(entry => entry.role === 'studio-agent' && entry.live !== undefined)
      return running === undefined
        ? failure('Powell isn\'t running and a chat can\'t start it. A note sent with `idealize send studio-agent <text>` waits until it opens')
        : { ok: true, info: running.id }
    }
    // Powell owns the Studio manager's chat (2.0.0): it starts or resumes it
    // with its own brain, guide and tools, which a plain spawn would lack.
    // Read structurally, so comm needs no dependency on Powell's package.
    const services = this.ctx as unknown as { get(name: string): unknown }
    const powell = studio ? services.get('idealizePowell') as { ensureAgent?: () => Promise<Agent> } | undefined : undefined
    if (powell?.ensureAgent !== undefined) {
      try {
        const agent = await powell.ensureAgent()
        const brief = (request.body ?? '').trim()
        if (brief !== '') {
          agent.followup(createUserMessage({ content: [{ type: 'text', text: brief }], source: { kind: 'user' } }))
        }
        return { ok: true, info: String(agent.session.header.id) }
      } catch (error) {
        return failure(`couldn't start Powell: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const project = studio
      ? await studioCoordinatorFolder()
      : request.path !== undefined && request.path !== '' ? resolve(request.path) : me?.cwd
    if (project === undefined) return failure('no project folder to spawn in — pass a path')
    let canonical: string
    try {
      canonical = await realpath(project)
      if (!(await stat(canonical)).isDirectory()) throw new Error('not a directory')
    } catch {
      return failure(`'${project}' isn't a real project folder to spawn a chat in`)
    }
    // A chat's sandbox root is its folder, so a chat started in the home
    // folder or above it may write anywhere the person can, and one started
    // by another chat could go wherever that chat pointed it (security
    // audit, 9 Oct 2026). Chats asking start chats only inside projects the
    // person has opened; the app itself may still open a new folder.
    if (!studio) {
      const home = homedir()
      const holder = canonical.endsWith(sep) ? canonical : canonical + sep
      if (canonical === home || home.startsWith(holder)) {
        return failure(`a chat can't start in '${canonical}': it is the home folder or holds it`)
      }
      if (caller.shell) {
        const roots = this.ctx.get('workspaceRegistry')?.list().map(workspace => workspace.path) ?? []
        if (!roots.some(root => canonical === root || canonical.startsWith(root + sep))) {
          return failure(`a chat can only start chats inside a project the person has opened; '${canonical}' isn't one`)
        }
      }
    }
    const role: CommRole | undefined = studio
      ? 'studio-agent'
      : request.coordinator === true ? 'project-agent' : undefined
    if (role !== undefined) {
      const existing = roster.find(entry => role === 'studio-agent'
        ? entry.role === role
        : entry.role === role && entry.cwd === canonical)
      if (existing?.live !== undefined) return { ok: true, info: existing.id }
      // A stored coordinator outlives the app run that started it. Answering
      // its id alone left every later note in a mailbox nothing read: the
      // Studio posted to it after a restart and nobody replied (JJ, 14 Sep
      // 2026: "nothing happens when you message in the app"). It is resumed
      // on its own history, and woken once when mail is already waiting.
      if (existing !== undefined) {
        const revived = await this.revive(existing, role, request.model)
        if (revived.ok) return revived
        this.ctx.logger.warn(`idealize-comm: ${existing.id} could not be resumed (${revived.error ?? 'unknown'}); starting a fresh ${ROLE_TITLES[role]}`)
      }
    }
    // A chat can start an image, sound or video chat for work it cannot do
    // itself (feedback 553ae5fb, 13 Oct 2026): it runs that space's agent.
    let space: SpaceId | undefined
    if (role === undefined && request.space !== undefined) {
      space = spaceOfRequest(request.space)
      if (space === undefined) return failure(`unknown space '${request.space}' — one of: images, sounds, video, chat`)
      if (caller.shell && spaceById(space).composition === 'media') {
        if (this.mediaSpawns >= MEDIA_SPAWNS_PER_LAUNCH) {
          return failure(`chats have started ${String(MEDIA_SPAWNS_PER_LAUNCH)} image, sound or video chats since the app last opened, `
            + 'which is the limit because each can charge the person\'s account. Ask the person to start this one from that space')
        }
        this.mediaSpawns += 1
      }
    }
    const brief = (request.body ?? '').trim() || (role === undefined ? '' : ROLE_OPENING[role])
    const ownModel = space === undefined || spaceById(space).composition !== 'media' ? undefined : 'studio' as const
    const composed = await this.composition(role, request.model, space === undefined ? undefined : spaceById(space).agentPreset, ownModel)
    if (!composed.ok) return composed.failure
    const { agents, presets, presetId, selection } = composed
    const sessionId = SessionId(`session-${randomUUID()}`)
    let agent: Agent
    try {
      agent = (await agents.create({
        sessionId,
        meta: { cwd: canonical, ...presetId === undefined ? {} : { agentPreset: presetId } },
        agentOptions: { provider: selection.provider, model: selection.model },
        setup: async (agentCtx) => {
          const selected: ModelSelectionRef = { current: selection, assembled: undefined }
          installModelSelection(agentCtx, selected)
          if (presets !== undefined && presetId !== undefined) await presets.mount(agentCtx, presetId)
        },
      })).agent
    } catch (error) {
      return failure(`couldn't start a chat: ${error instanceof Error ? error.message : String(error)}`)
    }
    const workspaces = studio ? undefined : this.ctx.get('workspaceRegistry')
    if (workspaces !== undefined) {
      try {
        const workspace = workspaces.list().find(candidate => candidate.path === canonical) ?? await workspaces.create(canonical)
        await workspace.attachSession(sessionId)
      } catch (error) {
        this.ctx.logger.warn(`idealize-comm: spawned ${String(sessionId)} but could not attach it to a project: ${String(error)}`)
      }
    }
    // A chat started by a chat stays inside its project unless its starter holds
    // Full access (JJ, 4 Nov 2026). Read by shape: `confineStartedChat` is new, and
    // an older presets package without it must still load.
    if (caller.shell) {
      const permissions = this.ctx.get('permissionPresets') as {
        confineStartedChat?(session: Agent['session'], options: { starterEvents?: readonly unknown[] | undefined }): boolean
      } | undefined
      if (permissions !== undefined && permissions.confineStartedChat === undefined) {
        this.ctx.logger.warn('idealize-comm: this build\'s permission presets cannot confine a started chat')
      }
      permissions?.confineStartedChat?.(agent.session, { starterEvents: me?.live?.session.events })
    }
    const title = role !== undefined
      ? ROLE_TITLES[role]
      : (request.name === undefined ? undefined : chatNameFromTask(request.name))
        ?? (brief === '' ? undefined : chatNameFromTask(brief))
    if (title !== undefined) {
      await this.store.setTitle(String(sessionId), title)
      try {
        this.ctx.get('sessionTitle')?.rename(agent.session, title)
      } catch (error) {
        this.ctx.logger.warn(`idealize-comm: title for ${String(sessionId)} not set: ${String(error)}`)
      }
    }
    if (role !== undefined) await this.store.setRole(String(sessionId), role)
    if (space !== undefined) {
      const brain = presetId === undefined ? {} : { brain: presetId }
      recordSelection(agent.session, { ok: true, sessionId: String(sessionId), space, ...brain })
    }
    if (brief !== '') {
      if (caller.shell) {
        await this.logNote({
          at: new Date().toISOString(),
          kind: 'brief',
          from: request.from ?? '?',
          ...me === undefined ? {} : { fromLabel: me.name ?? me.label },
          to: String(sessionId),
          ...title === undefined ? {} : { toLabel: title },
          body: brief,
        })
      }
      // An image or video chat a chat starts can begin from the person's pictures in that chat: their latest
      // message that carries any. Only the person's own: a brief that reached the sender stays where it was.
      const latest = space === undefined || space === 'soundstage' || spaceById(space).composition !== 'media'
        ? undefined
        : me?.live?.session.events.findLast(event => event.type === 'user/message' && event.data.source.kind === 'user'
          && event.data.content.some(block => block.type === 'image'))
      const pictures = latest?.type === 'user/message' ? latest.data.content.filter((block): block is ImageBlock => block.type === 'image') : []
      // The app's own window starts a chat for the person, so that brief is theirs.
      agent.followup(caller.shell
        ? chatBriefMessage(brief, me, request.from, pictures)
        : createUserMessage({ content: [{ type: 'text', text: brief }], source: { kind: 'user' } }))
    }
    return { ok: true, info: String(sessionId) }
  }
}
