/**
 * What the Director keeps between runs: its settings, the person's rules,
 * the one open proposal, each kind of step's record, the stops it has
 * already judged, and a log of every decision. One JSON document beside
 * comm.json, written atomically and serially like it.
 * @module @idealize/comm/director/store
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { STEP_KINDS, type Lesson, type StepKind } from './decide.ts'

/** Off, or proposing every reply for the person to approve. */
export type DirectorMode = 'off' | 'learning'

/** The person's settings. */
export interface DirectorSettings {
  mode: DirectorMode
  /** Every open project, or the project folders named. */
  projects: 'all' | string[]
  /** Minutes a chat must have been stopped before the Director looks. */
  quietMinutes: number
  /** Most proposals sent in one day. */
  dailyLimit: number
  /** The OpenRouter model that judges stops; chosen by the 18 Dec replay test. */
  model: string
  /** Kinds of step the Director may propose replies for. */
  kinds: Record<StepKind, boolean>
}

export const DEFAULT_SETTINGS: DirectorSettings = {
  mode: 'learning',
  projects: 'all',
  quietMinutes: 3,
  dailyLimit: 20,
  model: 'anthropic/claude-haiku-5.5',
  kinds: { 'next-stage': true, commit: true, tests: true, retry: true, answer: false, other: true },
}

/** A reply waiting for the person. */
export interface Proposal {
  id: string
  at: string
  chat: string
  name: string
  project: string
  /** When the chat's turn stopped, so a newer stop is judged afresh. */
  stopAt: string
  asked: string
  reply: string
  message: string
  kind: StepKind
  /** The rule it leaned on, when one applied. */
  rule?: string
  status: 'open' | 'sent' | 'changed' | 'skipped' | 'stale'
  /** The Studio event that shows it. */
  eventId?: string
}

/** One decision, for the log view and the record. */
export interface LogEntry {
  at: string
  chat: string
  name: string
  project: string
  outcome: 'proposed' | 'sent' | 'changed' | 'skipped' | 'needs-you' | 'finished' | 'rule-skipped' | 'unreadable' | 'stale' | 'error'
  message?: string
  why?: string
  kind?: StepKind
  costUsd?: number
}

/** A kind of step's record while learning. */
export interface KindRecord {
  /** Approvals in a row with no correction. */
  run: number
  reviewed: number
}

export interface DirectorState {
  settings: DirectorSettings
  lessons: Lesson[]
  proposals: Proposal[]
  kinds: Record<StepKind, KindRecord>
  /** Chat id to the stop time it last judged. */
  judged: Record<string, string>
  /** Chat id to the reply sent there and the end of the reply it answered, so a second stop the same way goes to the person. */
  sentFor: Record<string, { message: string; tail: string }>
  log: LogEntry[]
}

const MAX_LOG = 500
const MAX_PROPOSALS = 200

function emptyKinds(): Record<StepKind, KindRecord> {
  return Object.fromEntries(STEP_KINDS.map(kind => [kind, { run: 0, reviewed: 0 }])) as Record<StepKind, KindRecord>
}

function emptyState(): DirectorState {
  return { settings: structuredClone(DEFAULT_SETTINGS), lessons: [], proposals: [], kinds: emptyKinds(), judged: {}, sentFor: {}, log: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read a stored document, keeping what parses and defaulting the rest.
 * @param text - the JSON text.
 * @returns the state.
 */
export function parseDirectorState(text: string): DirectorState {
  const state = emptyState()
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return state }
  if (!isRecord(raw)) return state
  if (isRecord(raw.settings)) {
    const s = raw.settings
    state.settings = {
      ...state.settings,
      ...s.mode === 'off' || s.mode === 'learning' ? { mode: s.mode } : {},
      ...s.projects === 'all' || (Array.isArray(s.projects) && s.projects.every(p => typeof p === 'string')) ? { projects: s.projects } : {},
      ...typeof s.quietMinutes === 'number' && s.quietMinutes >= 1 ? { quietMinutes: s.quietMinutes } : {},
      ...typeof s.dailyLimit === 'number' && s.dailyLimit >= 0 ? { dailyLimit: s.dailyLimit } : {},
      ...typeof s.model === 'string' && s.model !== '' ? { model: s.model } : {},
      kinds: { ...state.settings.kinds, ...isRecord(s.kinds) ? Object.fromEntries(Object.entries(s.kinds).filter(([k, v]) => (STEP_KINDS as readonly string[]).includes(k) && typeof v === 'boolean')) : {} },
    }
  }
  if (Array.isArray(raw.lessons)) state.lessons = raw.lessons.filter((l): l is Lesson => isRecord(l) && typeof l.id === 'string' && typeof l.words === 'string')
  if (Array.isArray(raw.proposals)) state.proposals = raw.proposals.filter((p): p is Proposal => isRecord(p) && typeof p.id === 'string' && typeof p.chat === 'string')
  if (isRecord(raw.kinds)) {
    for (const kind of STEP_KINDS) {
      const rec = raw.kinds[kind]
      if (isRecord(rec) && typeof rec.run === 'number' && typeof rec.reviewed === 'number') state.kinds[kind] = { run: rec.run, reviewed: rec.reviewed }
    }
  }
  if (isRecord(raw.judged)) state.judged = Object.fromEntries(Object.entries(raw.judged).filter((e): e is [string, string] => typeof e[1] === 'string'))
  if (isRecord(raw.sentFor)) {
    state.sentFor = Object.fromEntries(Object.entries(raw.sentFor).filter((e): e is [string, { message: string; tail: string }] =>
      isRecord(e[1]) && typeof e[1].message === 'string' && typeof e[1].tail === 'string'))
  }
  if (Array.isArray(raw.log)) state.log = raw.log.filter((e): e is LogEntry => isRecord(e) && typeof e.at === 'string').slice(-MAX_LOG)
  return state
}

/**
 * Where the Director's document lives.
 * @param dshHome - the harness home.
 * @returns the path.
 */
export function directorStorePath(dshHome: string): string {
  return join(dshHome, 'idealize', 'director.json')
}

/** The Director's document, loaded once and written serially. */
export class DirectorStore {
  private state: DirectorState = emptyState()
  private loaded: Promise<void> | undefined
  private chain: Promise<void> = Promise.resolve()

  constructor(readonly path: string) {}

  load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        this.state = parseDirectorState(await readFile(this.path, 'utf8'))
      } catch {
        this.state = emptyState()
      }
    })()
    return this.loaded
  }

  /** A copy of the state, for reading. */
  async read(): Promise<DirectorState> {
    await this.load()
    return structuredClone(this.state)
  }

  /**
   * Change the state and write it.
   * @param change - edits the live state; its return value is passed back.
   * @returns what `change` returned.
   */
  async update<T>(change: (state: DirectorState) => T): Promise<T> {
    await this.load()
    const result = change(this.state)
    this.state.log = this.state.log.slice(-MAX_LOG)
    this.state.proposals = this.state.proposals.slice(-MAX_PROPOSALS)
    const snapshot = JSON.stringify(this.state, null, 2)
    this.chain = this.chain.then(async () => {
      await mkdir(dirname(this.path), { recursive: true })
      const tmp = `${this.path}.${randomUUID()}.tmp`
      await writeFile(tmp, `${snapshot}\n`)
      await rename(tmp, this.path)
    })
    await this.chain
    return result
  }
}

/**
 * Today's sends, for the daily limit.
 * @param log - the log.
 * @param now - the time now.
 * @returns how many replies went out since local midnight.
 */
export function sentToday(log: readonly LogEntry[], now: Date): number {
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  return log.filter(entry => (entry.outcome === 'sent' || entry.outcome === 'changed') && Date.parse(entry.at) >= midnight.getTime()).length
}
