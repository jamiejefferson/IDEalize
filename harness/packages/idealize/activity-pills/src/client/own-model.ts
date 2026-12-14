/**
 * The chat model a Studio or 3D chat runs on, apart from Chat's. Models holds
 * one default for each of the two spaces; a model picked inside a chat belongs
 * to that chat. A chat that was opened on the default follows it when it
 * changes, until something else moves the chat.
 * @module @idealize/activity-pills/client/own-model
 */

import type { SpaceId } from '@idealize/spaces/client'

/** A model on a route, as the model directory names it. */
export interface OwnModelRef { provider: string; model: string }

/** The two spaces whose chats keep a chat model apart from Chat's. */
export type OwnModelSpace = 'studio' | '3d'

/** Which of the two a chat's view belongs to; a view missing here runs on Chat's model. */
export const OWN_MODEL_SPACE: Readonly<Partial<Record<SpaceId, OwnModelSpace>>> = {
  gallery: 'studio', soundstage: 'studio', motion: 'studio', '3d': '3d',
}

/** The document event raised after a model choice changes (restated; `@idealize/ui-bar` owns it). */
export const BRAINS_CHANGED_EVENT = 'idealize:brains-changed'

/** Whether a pick holds for the one chat, or becomes the default every other chat of the space starts on. */
export type PickScope = 'chat' | 'default'

/** A pick, or a chat moving after a default somebody else already stored. */
export type RecordScope = PickScope | 'follow'

/** What the chip knows about one chat's model choice. */
export interface OwnModelState {
  /** Whether a person picked this chat's model inside it. */
  picked: boolean
  /** The default the chat was put on and still follows; null when it follows none. */
  follows: OwnModelRef | null
  /** The space's default, and whether the app chose it. */
  standing: OwnModelRef & { automatic: boolean } | null
  /** The model the app suggests for the space. */
  suggested: OwnModelRef | null
}

const HEADERS = { 'x-idealize-auth': '1', 'content-type': 'application/json' }
const PICKS_PATH = '/idealize/generate/picks'

/**
 * Whether two references name one model on one route.
 * @param one - a reference, or null.
 * @param other - the other.
 * @returns false when either is null.
 */
export function sameRef(one: OwnModelRef | null, other: OwnModelRef | null): boolean {
  return one !== null && other !== null && one.provider === other.provider && one.model === other.model
}

/**
 * The model a chat should move to because the default it follows changed.
 * @param state - the chat's choice.
 * @param model - the model the chat runs on now.
 * @returns the new default, or null while the chat stays where it is. A default the app picks for itself never moves a chat.
 */
export function followedMove(state: OwnModelState, model: OwnModelRef | null): OwnModelRef | null {
  const { standing, follows, picked } = state
  if (picked || standing === null || standing.automatic || !sameRef(follows, model) || sameRef(standing, model)) return null
  return { provider: standing.provider, model: standing.model }
}

/** A model as the picks route names it. */
interface PickedRef { backend: string; model: string }

const toRef = (value: PickedRef | null | undefined): OwnModelRef | null =>
  value === null || value === undefined ? null : { provider: value.backend, model: value.model }

/**
 * Read one chat's choice and the default behind it.
 * @param sessionId - the chat.
 * @param space - `studio` or `3d`.
 * @returns the state, or null where the host has neither route.
 */
export async function readOwnModel(sessionId: string, space: OwnModelSpace): Promise<OwnModelState | null> {
  const [picks, standing] = await Promise.all([
    fetch(`${PICKS_PATH}?sessionId=${encodeURIComponent(sessionId)}`),
    fetch(`/idealize/models/space-default?space=${space}`),
  ]).catch(() => [undefined, undefined])
  if (picks?.ok !== true || standing?.ok !== true) return null
  const held = await picks.json() as { picks: { chat?: PickedRef | null }; chatDefault: PickedRef | null }
  const now = await standing.json() as OwnModelRef & { automatic: boolean; suggested?: OwnModelRef } | null
  return {
    picked: held.picks.chat !== undefined,
    follows: toRef(held.chatDefault),
    standing: now === null ? null : { provider: now.provider, model: now.model, automatic: now.automatic },
    suggested: now?.suggested ?? null,
  }
}

/**
 * Record what a person chose: the chat's own model, or the space's default, which this chat then follows.
 * @param sessionId - the chat.
 * @param space - `studio` or `3d`.
 * @param scope - where the choice holds; `follow` records that the chat moved to a default already stored.
 * @param model - the model the chat now runs on.
 */
export async function recordOwnModel(sessionId: string, space: OwnModelSpace, scope: RecordScope, model: OwnModelRef): Promise<void> {
  if (scope === 'default') {
    await fetch('/idealize/models/default', { method: 'POST', headers: HEADERS, body: JSON.stringify({ space, ...model }) }).catch(() => undefined)
  }
  await fetch(PICKS_PATH, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ sessionId, slot: 'chat', scope: scope === 'chat' ? 'chat' : 'default', model: { backend: model.provider, model: model.model } }),
  }).catch(() => undefined)
  if (scope === 'default') document.dispatchEvent(new CustomEvent(BRAINS_CHANGED_EVENT))
}
