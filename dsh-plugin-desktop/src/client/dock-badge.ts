/**
 * Dock badge, renderer half: count the chats that need the person and report
 * the number to the Host, which puts it on the Dock icon.
 *
 * A chat needs the person when it waits on an answer (an approval, a question
 * or a plan to review) or has finished and not been opened since, which is the
 * sidebar's "done" reminder. A Terminal chat that is waiting arrives as a
 * pending question in the same list, so it is counted with no change here.
 * The number is reported only when it changes.
 */
import type { ClientContext, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { DESKTOP_DOCK_BADGE_PATH } from '../dock-badge-contract.ts'

/** One chat of the session list, as `ctx.sessions.list` carries it. */
type Chat = ReturnType<ClientContext['sessions']['list']['getSnapshot']>['byId'][SessionId]

/** The part of the session list the count reads. */
export interface DockBadgeChats {
  ids: readonly SessionId[]
  byId: Readonly<Record<SessionId, Chat>>
}

/** The route the harness serves each project's look under; a look carries `muted` since 1.1. */
export const PROJECT_LOOK_PATH = '/idealize/project-look'

/** Raised on `window` by the sidebar after a project is muted or unmuted. */
export const PROJECT_MUTE_EVENT = 'idealize:project-mute-changed'

/** Nothing is muted: the default for a count taken without the projects' looks. */
export function chatIsMuted(_chat: Chat): boolean {
  return false
}

/**
 * The ids of the chats that sit in a muted project.
 * @param projects - the opened projects with their chats.
 * @param mutedProjects - the ids of the projects the person muted.
 * @returns every chat id of a muted project.
 */
export function mutedChatIds(
  projects: readonly { workspaceId: string; sessionIds: readonly string[] }[],
  mutedProjects: ReadonlySet<string>,
): Set<string> {
  const ids = new Set<string>()
  for (const project of projects) {
    if (mutedProjects.has(project.workspaceId)) for (const id of project.sessionIds) ids.add(id)
  }
  return ids
}

/**
 * Whether a finished chat has a row the person can open to clear its reminder.
 * A subagent's run travels with its parent, and Powell and a project's Studio
 * chat are never rows, so their finishing asks nothing of the person.
 */
function hasOwnRow(chat: Chat): boolean {
  if (chat.origin === 'subagent' || chat.agentPreset === 'powell') return false
  const space = (chat.projectionValues as { space?: { space?: string } } | undefined)?.space?.space
  return space !== 'studio'
}

/**
 * Count the chats that need the person.
 * @param chats - the session list.
 * @param muted - whether a chat is in a muted project; defaults to {@link chatIsMuted}.
 * @returns chats waiting on an answer, plus chats finished and not yet opened.
 */
export function countChatsNeedingYou(chats: DockBadgeChats, muted: (chat: Chat) => boolean = chatIsMuted): number {
  let count = 0
  for (const id of chats.ids) {
    const chat = chats.byId[id]
    if (chat === undefined || muted(chat)) continue
    if (chat.pendingInteraction !== undefined || (chat.completed === true && hasOwnRow(chat))) count += 1
  }
  return count
}

/**
 * Keep the Dock badge on the count of chats that need the person.
 * @param ctx - active browser Cordis context.
 * @param request - fetch used for the loopback badge and look routes (test seam).
 * @param events - where the sidebar raises the mute event; the window (test seam).
 * @returns disposer stopping the reports.
 */
export function installDockBadge(
  ctx: ClientContext,
  request: typeof globalThis.fetch = globalThis.fetch,
  events: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> = typeof window === 'undefined' ? new EventTarget() : window,
): () => void {
  let disposed = false
  let sending = false
  /** The count the Host last accepted; undefined until the first report lands. */
  let reported: number | undefined
  /** The projects the person muted, as the look route last reported them. */
  let mutedProjects: ReadonlySet<string> = new Set()

  const consider = (): void => {
    if (disposed || sending) return
    const muted = mutedChatIds(ctx.workspaces.list.getSnapshot().items, mutedProjects)
    const count = countChatsNeedingYou(ctx.sessions.list.getSnapshot(), chat => muted.has(chat.id))
    if (count === reported) return
    sending = true
    void request(DESKTOP_DOCK_BADGE_PATH, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count }),
    }).then((response) => {
      sending = false
      if (!response.ok) return
      reported = count
      // The list may have moved on while this report was in flight.
      consider()
    }, () => {
      // Best-effort: a failed report leaves the badge as it was, and the next
      // change of the list reports again.
      sending = false
    })
  }

  /** Read which projects are muted. A host without the route, or a failed read, keeps the last answer. */
  const readMuted = (): void => {
    void request(PROJECT_LOOK_PATH, { cache: 'no-store' }).then(async (response) => {
      if (disposed || !response.ok) return
      const body = await response.json() as { items?: Record<string, { muted?: boolean }> }
      const next = new Set(Object.entries(body.items ?? {}).filter(([, look]) => look.muted === true).map(([id]) => id))
      const changed = next.size !== mutedProjects.size || [...next].some(id => !mutedProjects.has(id))
      mutedProjects = next
      if (changed) consider()
    }).catch(() => undefined)
  }

  const unsubscribe = ctx.sessions.list.subscribe(consider)
  const unsubscribeProjects = ctx.workspaces.list.subscribe(consider)
  events.addEventListener(PROJECT_MUTE_EVENT, readMuted)
  consider()
  readMuted()
  return () => {
    disposed = true
    unsubscribe()
    unsubscribeProjects()
    events.removeEventListener(PROJECT_MUTE_EVENT, readMuted)
  }
}
