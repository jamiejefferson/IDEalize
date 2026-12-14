/**
 * The model a new Studio or 3D chat starts on when the person has chosen none
 * for that space. It is read from the connected models alone, so neither space
 * ever follows the model chosen for Chat.
 *
 * Studio's chat model writes the brief and calls the tool that makes the
 * picture, clip or sound, so a light model serves it. A 3D chat writes Blender
 * code, so its pick is scored for hard coding work under the person's own
 * Cheaper to Smarter setting.
 * @module @idealize/router/space-default
 */

import type { Candidate, Weights } from './decide.ts'
import { rowFor, score, viaGateway } from './decide.ts'
import { isExcluded } from './company.ts'
import type { ScoreRow } from './score-table.ts'
import type { TaskReading } from './tasks.ts'

/** The spaces that keep a chat model of their own. */
export type OwnModelSpace = 'studio' | '3d'

/** The speed in the score table at which a family counts as light: every mini, flash and haiku row sits above it, and no flagship does. */
export const LIGHT_SPEED = 0.85

/** A brief counts cost, speed and quality alike. */
const BRIEF_WEIGHTS: Weights = { cost: 1, speed: 1, intelligence: 1 }

const READING: Record<OwnModelSpace, Pick<TaskReading, 'task' | 'difficulty'>> = {
  'studio': { task: 'writing', difficulty: 'simple' },
  '3d': { task: 'code', difficulty: 'hard' },
}

/**
 * Models a company lists beside its chat models that hold no ordinary chat:
 * picture, sound and live-voice ones, and ones that only drive a browser or
 * write research reports.
 */
const ONE_JOB = /-(?:image|live|audio|tts|computer-use|embedding|transcribe|realtime)(?:-|$)|(?:^|\/)(?:deep-research|gpt-audio)/

/** Whether `one` is a later version than `other`, a finished model counting as later than its preview. */
function isNewer(one: string, other: string): boolean {
  const settled = (id: string): string => id.replace(/-preview\b.*$/, '')
  const order = settled(one).localeCompare(settled(other), 'en', { numeric: true })
  return order === 0 ? one.length < other.length : order > 0
}

/** What {@link spaceDefault} chooses from. */
export interface SpaceDefaultInput {
  /** Every connected model that has not refused a turn lately. */
  candidates: readonly Candidate[]
  /** The `provider/model` keys the person unticked. */
  excluded: readonly string[]
  /** The person's priorities, for the 3D pick. */
  weights: Weights
  table?: readonly ScoreRow[]
}

/**
 * Choose the model for one space. Each step narrows the list only when
 * something is left: the organisation's key gateway, then models the score
 * table knows, then light ones (Studio alone), then ones that see pictures,
 * since both spaces work from them. The best score of what remains wins,
 * and the newer model of two that score the same. Models made for one job are
 * left out, and so are OpenRouter's `:free` ones, because they are often
 * rate-limited and many take no tools.
 * @param space - the space asked about.
 * @param input - the connected models and the person's settings.
 * @returns the model, or undefined when none is connected.
 */
export function spaceDefault(space: OwnModelSpace, input: SpaceDefaultInput): Candidate | undefined {
  const { candidates, excluded, weights, table } = input
  const narrow = (from: readonly Candidate[], keep: (candidate: Candidate) => boolean): readonly Candidate[] => {
    const kept = from.filter(keep)
    return kept.length > 0 ? kept : from
  }
  let pool: readonly Candidate[] = candidates.filter(candidate => !isExcluded(candidate, excluded) && !candidate.model.endsWith(':free') && !ONE_JOB.test(candidate.model))
  pool = narrow(pool, viaGateway)
  pool = narrow(pool, candidate => rowFor(candidate, table).known)
  if (space === 'studio') pool = narrow(pool, candidate => rowFor(candidate, table).row.speed >= LIGHT_SPEED)
  pool = narrow(pool, candidate => candidate.images === true)
  let best: { candidate: Candidate; total: number } | undefined
  for (const candidate of pool) {
    const { total } = score(candidate, READING[space], space === 'studio' ? BRIEF_WEIGHTS : weights, table)
    const wins = best === undefined || total > best.total
      || (total === best.total && isNewer(candidate.model, best.candidate.model))
    if (wins) best = { candidate, total }
  }
  return best?.candidate
}
