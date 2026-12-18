/**
 * The Director: when a chat stops and stays quiet, read it, ask a cheap model
 * what the person would reply, and put that reply to the person as a
 * proposal on the Studio timeline (Send it / Change it / Skip), or say the
 * stop needs them. Learning mode only: nothing reaches an agent until the
 * person approves it, and every approval or correction is recorded so each
 * kind of step can earn trust later.
 *
 * Code, not the model, holds the limits: one open proposal at a time, one
 * nudge per stop, a daily cap, no chat on a permission prompt or with unread
 * notes, and {@link needsPerson} on every proposed reply.
 * @module @idealize/comm/director/director
 */

import { randomUUID } from 'node:crypto'
import { STUDIO_PROJECT } from '@idealize/studio'
import { lessonsFor, MEANING_ROLE, meaningPrompt, needsPerson, parseVerdict, DIRECTOR_ROLE, STEP_KIND_LABELS, stopPrompt, type Lesson, type StepKind, type StopView } from './decide.ts'
import { sentToday, type DirectorSettings, type DirectorState, type DirectorStore, type LogEntry, type Proposal } from './store.ts'

/** What the Director reads about a chat (comm's `stopView`). */
export interface ChatView {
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
}

/** The parts of the app the Director uses, passed in so tests can stand them in. */
export interface DirectorPorts {
  /** One chat's state, or undefined when it is not open. */
  view(chatId: string): Promise<ChatView | undefined>
  /** Every open chat's id. */
  chats(): Promise<string[]>
  /** The Studio manager's session id, to author the Director's posts as Powell. */
  powell(): Promise<string | undefined>
  /** Ask a model; resolves to its text. */
  ask(model: string, system: string, prompt: string): Promise<string>
  /** Record an event on the Studio timeline; resolves to its id. */
  record(input: { project: string; author: string; kind: 'message' | 'request'; subtype?: string; body: string; source?: { thread?: string }; messageId?: string }): Promise<string>
  /** Deliver a message to a chat as the person. */
  deliver(input: { project: string; target: string; body: string; messageId: string }): Promise<void>
  /** Tell other surfaces (Telegram, the Studio view) that proposals changed. */
  changed(proposal: Proposal): void
  now(): Date
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
  warn(message: string): void
}

/** How a proposal is answered. */
export type Answer =
  | { action: 'send' }
  | { action: 'change'; text: string; scope?: Lesson['scope'] }
  | { action: 'skip' }

const STALE_AFTER_MS = 48 * 60 * 60 * 1000
const TAIL_CHARS = 200

const norm = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase()
const tailOf = (text: string): string => norm(text).slice(-TAIL_CHARS)

/** The Director service. */
export class Director {
  private readonly timers = new Map<string, unknown>()
  /** Chats that stopped while a proposal was open, judged when it closes. */
  private readonly waitingTurn = new Set<string>()
  private busy = false

  constructor(private readonly store: DirectorStore, private readonly ports: DirectorPorts) {}

  /** Stop every pending timer. */
  dispose(): void {
    for (const handle of this.timers.values()) this.ports.clearTimer(handle)
    this.timers.clear()
  }

  /**
   * A chat's turn ended. Look again once the quiet window passes, so a person
   * who is typing gets there first.
   * @param chatId - the chat that stopped.
   */
  async stopped(chatId: string): Promise<void> {
    const { settings } = await this.store.read()
    if (settings.mode === 'off') return
    const prior = this.timers.get(chatId)
    if (prior !== undefined) this.ports.clearTimer(prior)
    this.timers.set(chatId, this.ports.setTimer(() => {
      this.timers.delete(chatId)
      void this.check(chatId).catch((error: unknown) => { this.ports.warn(`director: check failed: ${String(error)}`) })
    }, settings.quietMinutes * 60_000))
  }

  /**
   * Look at every open chat now, without the quiet window.
   * @returns how many chats were judged.
   */
  async look(): Promise<number> {
    let judged = 0
    for (const chat of await this.ports.chats()) {
      if (await this.check(chat, true)) judged += 1
    }
    return judged
  }

  /**
   * Judge one chat when it qualifies: open, idle, not on a prompt, no unread
   * notes, not a coordinator, in focus, and a stop not judged before.
   * @param chatId - the chat.
   * @param now - true for a Look now, which skips the quiet window.
   * @returns true when the chat was judged.
   */
  async check(chatId: string, now = false): Promise<boolean> {
    const state = await this.store.read()
    const { settings } = state
    if (settings.mode === 'off') return false
    const view = await this.ports.view(chatId)
    if (view === undefined || !this.inFocus(view, settings)) return false
    if (view.busy || view.waiting || view.unread > 0) return false
    if (view.reply === undefined || view.reply.trim() === '' || view.at === 0) return false
    const age = this.ports.now().getTime() - view.at
    if (age > STALE_AFTER_MS) return false
    if (!now && age < settings.quietMinutes * 60_000 - 1000) return false
    const stopKey = String(view.at)
    if (state.judged[chatId] === stopKey) return false
    // A chat that ran again since its proposal opened has moved on: that proposal can no longer be sent.
    const moved = state.proposals.find(p => p.status === 'open' && p.chat === chatId && p.stopAt !== stopKey)
    if (moved !== undefined) await this.settle(moved.id, 'stale', { outcome: 'stale', why: 'the chat ran again before an answer' })
    if ((await this.store.read()).proposals.some(p => p.status === 'open')) {
      this.waitingTurn.add(chatId)
      return false
    }
    if (this.busy) {
      this.waitingTurn.add(chatId)
      return false
    }
    this.busy = true
    try {
      await this.judge(view, state, stopKey)
      return true
    } finally {
      this.busy = false
    }
  }

  private inFocus(view: ChatView, settings: DirectorSettings): boolean {
    if (view.role === 'studio-agent' || view.role === 'project-agent') return false
    return settings.projects === 'all' || settings.projects.includes(view.project)
  }

  private async judge(view: ChatView, state: DirectorState, stopKey: string): Promise<void> {
    const { settings } = state
    const mark = async (entry: Omit<LogEntry, 'at' | 'chat' | 'name' | 'project'>): Promise<void> => {
      await this.store.update((draft) => {
        draft.judged[view.id] = stopKey
        draft.log.push({ at: this.ports.now().toISOString(), chat: view.id, name: view.name, project: view.project, ...entry })
      })
    }
    if (sentToday(state.log, this.ports.now()) >= settings.dailyLimit) {
      await mark({ outcome: 'needs-you', why: 'daily limit reached' })
      return
    }
    const stop: StopView = { name: view.name, project: lastSegment(view.project), asked: view.asked ?? '', reply: view.reply ?? '' }
    // A second stop the same way after a reply the Director sent goes to the person.
    const sent = state.sentFor[view.id]
    if (sent !== undefined && norm(stop.asked) === norm(sent.message) && tailOf(stop.reply) === sent.tail) {
      await mark({ outcome: 'needs-you', why: 'stopped the same way after my reply' })
      await this.needsYou(view, 'it stopped the same way again after my reply, so I have left it for you.')
      return
    }
    const lessons = lessonsFor(state.lessons, view.id, view.project)
    let text: string
    try {
      text = await this.ports.ask(settings.model, DIRECTOR_ROLE, stopPrompt(stop, lessons))
    } catch (error) {
      await mark({ outcome: 'error', why: error instanceof Error ? error.message : String(error) })
      return
    }
    const verdict = parseVerdict(text)
    if (verdict.outcome === 'finished') return mark({ outcome: 'finished', ...verdict.why === undefined ? {} : { why: verdict.why } })
    if (verdict.outcome === 'skipped') return mark({ outcome: 'rule-skipped', ...verdict.why === undefined ? {} : { why: verdict.why } })
    if (verdict.outcome === 'unreadable') return mark({ outcome: 'unreadable', why: text.slice(0, 200) })
    if (verdict.outcome === 'needs-you') {
      await mark({ outcome: 'needs-you', ...verdict.why === undefined ? {} : { why: verdict.why } })
      await this.needsYou(view, verdict.why === undefined || verdict.why === '' ? 'this one is yours to decide.' : `${verdict.why}.`)
      return
    }
    const message = verdict.message ?? ''
    const kind: StepKind = verdict.kind ?? 'other'
    const outward = needsPerson(message, stop.reply)
    if (outward !== undefined) {
      await mark({ outcome: 'needs-you', message, kind, why: `"${outward}" is yours to decide` })
      await this.needsYou(view, `it is asking about "${outward}", which is yours to decide.`)
      return
    }
    if (!settings.kinds[kind]) {
      await mark({ outcome: 'needs-you', message, kind, why: `${STEP_KIND_LABELS[kind]} is switched off` })
      await this.needsYou(view, `it wants to ${STEP_KIND_LABELS[kind]}, which you have switched off for me.`)
      return
    }
    const rule = lessons[0]
    const proposal: Proposal = {
      id: randomUUID().slice(0, 8),
      at: this.ports.now().toISOString(),
      chat: view.id,
      name: view.name,
      project: view.project,
      stopAt: stopKey,
      asked: stop.asked,
      reply: stop.reply,
      message,
      kind,
      ...rule === undefined ? {} : { rule: rule.words },
      status: 'open',
    }
    const author = await this.ports.powell() ?? 'director'
    const eventId = await this.ports.record({
      project: STUDIO_PROJECT,
      author,
      kind: 'request',
      subtype: 'director-proposal',
      body: `${view.name} (${stop.project}) stopped. I'd send: "${message}"`,
      source: { thread: view.id },
      messageId: `director:${proposal.id}`,
    })
    proposal.eventId = eventId
    await this.store.update((draft) => {
      draft.judged[view.id] = stopKey
      draft.proposals.push(proposal)
      draft.log.push({ at: proposal.at, chat: view.id, name: view.name, project: view.project, outcome: 'proposed', message, kind })
    })
    this.ports.changed(proposal)
  }

  private async needsYou(view: ChatView, why: string): Promise<void> {
    const author = await this.ports.powell() ?? 'director'
    await this.ports.record({
      project: STUDIO_PROJECT,
      author,
      kind: 'message',
      subtype: 'director-needs-you',
      body: `Needs you: ${view.name} (${lastSegment(view.project)}) — ${why}`,
      source: { thread: view.id },
    })
  }

  /**
   * The person answered a proposal.
   * @param id - the proposal's id.
   * @param answer - send it, send other words instead, or skip.
   * @returns the settled proposal, or an error the surface can show.
   */
  async answer(id: string, answer: Answer): Promise<{ ok: true; proposal: Proposal } | { ok: false; error: string }> {
    const state = await this.store.read()
    const proposal = state.proposals.find(p => p.id === id)
    if (proposal === undefined) return { ok: false, error: 'no such proposal' }
    if (proposal.status !== 'open') return { ok: false, error: `already ${proposal.status}` }
    if (answer.action !== 'skip') {
      // Re-check right before sending: a chat that started again, or that the person wrote to, gets nothing.
      const view = await this.ports.view(proposal.chat)
      if (view === undefined || view.busy || String(view.at) !== proposal.stopAt) {
        await this.settle(proposal.id, 'stale', { outcome: 'stale', why: 'the chat moved on before the answer' })
        void this.next()
        return { ok: false, error: `${proposal.name} has moved on since, so nothing was sent.` }
      }
    }
    if (answer.action === 'skip') {
      const settled = await this.settle(id, 'skipped', { outcome: 'skipped' }, (draft) => { draft.kinds[proposal.kind].reviewed += 1 })
      void this.next()
      return settled === undefined ? { ok: false, error: 'no such proposal' } : { ok: true, proposal: settled }
    }
    const text = answer.action === 'send' ? proposal.message : answer.text.trim()
    if (text === '') return { ok: false, error: 'nothing to send' }
    await this.ports.deliver({ project: proposal.project === '' ? STUDIO_PROJECT : proposal.project, target: proposal.chat, body: text, messageId: `director-send:${proposal.id}` })
    let lesson: Lesson | undefined
    if (answer.action === 'change') {
      const scope = answer.scope ?? 'chat'
      const meaning = await this.ports.ask((await this.store.read()).settings.model, MEANING_ROLE,
        meaningPrompt(
          { name: proposal.name, project: lastSegment(proposal.project), asked: proposal.asked, reply: proposal.reply },
          proposal.message,
          text,
        ))
        .then(reply => reply.trim().split('\n')[0]?.trim() ?? '')
        .catch(() => '')
      lesson = {
        id: randomUUID().slice(0, 8),
        at: this.ports.now().toISOString(),
        scope,
        target: scope === 'chat' ? proposal.chat : scope === 'project' ? proposal.project : '',
        words: text,
        meaning,
      }
    }
    const settled = await this.settle(id, answer.action === 'send' ? 'sent' : 'changed', { outcome: answer.action === 'send' ? 'sent' : 'changed', message: text }, (draft) => {
      const record = draft.kinds[proposal.kind]
      record.reviewed += 1
      record.run = answer.action === 'send' ? record.run + 1 : 0
      draft.sentFor[proposal.chat] = { message: text, tail: tailOf(proposal.reply) }
      if (lesson !== undefined) draft.lessons.push(lesson)
    })
    const author = await this.ports.powell() ?? 'director'
    await this.ports.record({
      project: STUDIO_PROJECT,
      author,
      kind: 'message',
      subtype: 'director-sent',
      body: `Sent ${proposal.name}: "${text}"${lesson === undefined ? '' : ` I'll remember: ${lesson.meaning === '' ? lesson.words : lesson.meaning}`}`,
      source: { thread: proposal.chat },
    })
    void this.next()
    return settled === undefined ? { ok: false, error: 'no such proposal' } : { ok: true, proposal: settled }
  }

  /**
   * The person wrote to a chat with an open proposal themselves: their words
   * stand as the correction, kept for that chat only.
   * @param chatId - the chat written to.
   * @param text - what they wrote.
   */
  async personWrote(chatId: string, text: string): Promise<void> {
    const state = await this.store.read()
    const open = state.proposals.find(p => p.status === 'open' && p.chat === chatId)
    if (open === undefined) return
    const lesson: Lesson = { id: randomUUID().slice(0, 8), at: this.ports.now().toISOString(), scope: 'chat', target: chatId, words: text.trim(), meaning: '' }
    await this.settle(open.id, 'changed', { outcome: 'changed', message: text.trim(), why: 'the person replied themselves' }, (draft) => {
      const record = draft.kinds[open.kind]
      record.reviewed += 1
      record.run = 0
      if (lesson.words !== '') draft.lessons.push(lesson)
    })
    void this.next()
  }

  private async settle(
    id: string,
    status: Proposal['status'],
    entry: Omit<LogEntry, 'at' | 'chat' | 'name' | 'project'>,
    extra?: (draft: DirectorState) => void,
  ): Promise<Proposal | undefined> {
    const settled = await this.store.update((draft) => {
      const proposal = draft.proposals.find(p => p.id === id)
      if (proposal === undefined) return undefined
      proposal.status = status
      draft.log.push({
        at: this.ports.now().toISOString(),
        chat: proposal.chat,
        name: proposal.name,
        project: proposal.project,
        ...entry,
        ...entry.kind === undefined ? { kind: proposal.kind } : {},
      })
      extra?.(draft)
      return structuredClone(proposal)
    })
    if (settled !== undefined) this.ports.changed(settled)
    return settled
  }

  /** Judge the next chat that stopped while a proposal was open. */
  private async next(): Promise<void> {
    const queued = [...this.waitingTurn]
    this.waitingTurn.clear()
    for (const chat of queued) {
      if (await this.check(chat, true)) return
    }
  }
}

function lastSegment(folder: string): string {
  return folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder
}
