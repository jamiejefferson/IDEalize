/**
 * The models one chat uses in place of the defaults. Models holds a default
 * for the chat model, pictures, video and sound; a pick made inside a chat is
 * one `generation/model-pick` event in that chat's log, so it survives a
 * reload and no other chat sees it. A chat with no pick follows the default,
 * including after the default changes.
 * @module @idealize/generate/picks
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { MEDIA_PRESET_IDS, storedMediaModel } from './media.ts'
import type { ActivityModelsSectionFace } from './media.ts'
import type { GenModelRef } from './types.ts'

/** The slot of the chat model itself; the other slots are the media preset ids. */
export const CHAT_SLOT = 'chat'

/** Every slot a chat may pick a model for. */
export const PICK_SLOTS: readonly string[] = [CHAT_SLOT, ...MEDIA_PRESET_IDS]

/** Payload of `generation/model-pick`. */
export interface ModelPickData {
  /** `chat`, or a media preset id. */
  readonly slot: string
  /** `chat` while the chat has its own pick, `default` once it follows Models again. */
  readonly scope: 'chat' | 'default'
  /**
   * The model picked; null lets the app choose for each request. Under `default` it is null for a media slot, and
   * for the `chat` slot it names the default the chat was put on, so a later change of default can tell a chat that
   * still follows it from one that something else has moved.
   */
  readonly model: GenModelRef | null
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** A person chose the model this chat uses for one kind of work, or put the chat back on the default. */
    'generation/model-pick': ModelPickData
  }
}

/**
 * The picks a chat holds now.
 * @param events - the chat's log.
 * @returns one entry per slot with a pick of its own; null means the app chooses for each request.
 */
export function foldModelPicks(events: readonly SessionEvent[]): Record<string, GenModelRef | null> {
  const picks = new Map<string, GenModelRef | null>()
  for (const event of events) {
    if (event.type !== 'generation/model-pick') continue
    const { slot, scope, model } = event.data
    if (scope === 'default') picks.delete(slot)
    else picks.set(slot, model)
  }
  return Object.fromEntries(picks)
}

/**
 * The default chat model a chat was last put on, while it has no pick of its own.
 * @param events - the chat's log.
 * @returns the model, or null when the chat was never put on a default or has since picked its own.
 */
export function foldChatDefault(events: readonly SessionEvent[]): GenModelRef | null {
  const last = events.findLast(event => event.type === 'generation/model-pick' && event.data.slot === CHAT_SLOT)
  return last?.type === 'generation/model-pick' && last.data.scope === 'default' ? last.data.model : null
}

/**
 * The model a chat's generations of one kind run on.
 * @param section - the resolved `idealize-activity-pills` section, which holds the defaults.
 * @param events - the chat's log; undefined reads the default alone.
 * @param id - the media preset id.
 * @returns the chat's pick, else the default; null lets the app choose. `own` says whether the chat picked it.
 */
export function mediaModelFor(
  section: ActivityModelsSectionFace | undefined,
  events: readonly SessionEvent[] | undefined,
  id: string,
): { model: GenModelRef | null; own: boolean } {
  const pick = events === undefined ? undefined : foldModelPicks(events)[id]
  return pick === undefined ? { model: storedMediaModel(section, id), own: false } : { model: pick, own: true }
}

/**
 * Validate a POST body for the picks route.
 * @param body - the parsed JSON body (wire boundary: untrusted).
 * @returns the pick and the chat it belongs to, or the refusal to send back as a 400.
 */
export function parseModelPick(body: unknown): { ok: true; sessionId: string; pick: ModelPickData } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null) return { ok: false, error: 'body must be a JSON object' }
  const { sessionId, slot, scope, model } = body as { sessionId?: unknown; slot?: unknown; scope?: unknown; model?: unknown }
  if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, error: 'sessionId must name a chat' }
  if (typeof slot !== 'string' || !PICK_SLOTS.includes(slot)) return { ok: false, error: `slot must be one of: ${PICK_SLOTS.join(', ')}` }
  if (scope !== 'chat' && scope !== 'default') return { ok: false, error: 'scope must be chat or default' }
  if (scope === 'default' && (slot !== CHAT_SLOT || model === undefined)) return { ok: true, sessionId, pick: { slot, scope, model: null } }
  if (model === null) return { ok: true, sessionId, pick: { slot, scope, model: null } }
  const { backend, model: id } = (typeof model === 'object' && model !== null ? model : {}) as { backend?: unknown; model?: unknown }
  if (typeof backend !== 'string' || backend === '' || typeof id !== 'string' || id === '') {
    return { ok: false, error: 'model must be {backend, model} or null' }
  }
  return { ok: true, sessionId, pick: { slot, scope, model: { backend, model: id } } }
}
