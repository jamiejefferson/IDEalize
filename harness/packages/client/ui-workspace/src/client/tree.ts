/**
 * Derives the workspace browser tree from Host Workspace order and membership.
 * Unassigned Sessions trail under Ungrouped; only the selected blank Session
 * remains visible.
 */
import {
  indexSubagentDescendants, type PendingInteractionStatus, type SessionId, type SessionListState,
  type SessionSearchResultItem, type SessionSummary, type SubagentDescendantSummary,
  type WorkspaceId, type WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: the token-meter SessionProjectionMap merge (contextPressure).
import type {} from '@deepseek-ai/dsh-token-meter/client'
// Type-only: the command surface's SessionProjectionMap merge (agentName).
import type {} from '@idealize/comm/client'
// Type-only: the spaces SessionProjectionMap merge (space) and its id union.
// Erased at build, so the client bundle never inlines a second copy of the
// space table (a cross-@idealize value import would, silently).
import type { SpaceId } from '@idealize/spaces/client'

export type { SpaceId } from '@idealize/spaces/client'

/** Group key for Sessions outside every Workspace. */
export const UNGROUPED_KEY = ''

/** Display label for the ungrouped bucket row. */
export const UNGROUPED_LABEL = 'Ungrouped'

/**
 * Group key for Powell's own chat. Powell works across every project, so its
 * chat runs from the home folder and no project owns it; it gets a group of
 * its own at the top of the list (JJ, 5 Oct 2026) instead of reading as a
 * chat that fell out of its project.
 */
export const POWELL_KEY = 'powell'

/** Powell's name, which is also its group's label. */
export const POWELL_LABEL = 'Powell'

/** The agent preset Powell's session is composed from (`@idealize/powell`). */
const POWELL_PRESET = 'powell'

/** Whether a chat is Powell's own. */
function isPowell(session: SessionSummary): boolean {
  return session.agentPreset === POWELL_PRESET
}

/**
 * The space a row falls back to before its projection arrives, matching
 * `@idealize/spaces`' `DEFAULT_SPACE`. Restated as a literal because that
 * constant is a value: importing it here would inline a duplicate of the space
 * table into the client bundle rather than fail the purity gate.
 */
const FALLBACK_SPACE: SpaceId = 'chat'

/** One top-level session row in a group or the flat list. */
export interface SessionNode {
  id: SessionId
  /** Stored display title; the renderer substitutes the localized New Session label for blank rows. */
  title: string
  /** The provisional blank session (renderer shows the localized New Session title). */
  blank: boolean
  /** A started Terminal chat with no prompt and so no title of its own; the renderer names it. */
  shellOnly: boolean
  /** The runtime Session list reports an interaction awaiting this user. */
  pendingInteraction?: PendingInteractionStatus
  running: boolean
  /** Running descendants connected through uninterrupted subagent-origin lineage. */
  runningSubagentCount: number
  /** Finished running while not selected and not yet opened (the green "done" reminder dot). */
  completed: boolean
  updatedAt: number
  /** Context-window occupancy 0–100 from the host's contextPressure projection, when known. */
  contextPercent?: number
  /** The chat's agent name from the host's agentName projection, once assigned. */
  agentName?: string
  /** Powell's own chat, which Powell finds by id: it never moves to a project. */
  powell?: true
  /**
   * The space this chat is in, from the host's space projection. Required, not
   * optional: the sidebar's icon lane is fixed-width and always carries a
   * glyph, so a row never changes height or shifts when the projection lands.
   * A chat made before spaces existed resolves through the host's derivation
   * ladder, which answers Chat rather than nothing.
   */
  space: SpaceId
}

/** Session order selected by the Workspace browser. */
export type SessionOrderBy = 'manual' | 'updated'

/** One workspace group section: header row facts + visible top-level session rows. */
export interface GroupNode {
  /** Group key: the workspace id, {@link POWELL_KEY} or {@link UNGROUPED_KEY}. */
  key: string
  /** Backing Workspace id; absent only for the ungrouped bucket. */
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  /** Workspace creation time (epoch ms); absent only for the ungrouped bucket. */
  createdAt: number | undefined
  label: string
  /** Total visible sessions in the group. */
  sessionCount: number
  expanded: boolean
  /** The group contains the selected session (active folder tint; supplied here so the renderer never scans). */
  containsCurrent: boolean
  /** Visible session rows (empty while the group is folded). */
  sessions: readonly SessionNode[]
  /**
   * What the group's chats need noticing for, counted while folded too: a chat
   * waiting on the person, else one running, else one finished and not yet
   * opened. Absent when every chat is idle.
   */
  activity?: GroupActivity
}

/** The most pressing state among a group's chats. */
export type GroupActivity = 'waiting' | 'running' | 'finished'

/**
 * The most pressing state among a group's chats.
 * @param sessions - the group's unarchived chats.
 * @param descendants - running subagents by root chat.
 * @returns the state, or undefined when every chat is idle.
 */
function groupActivity(
  sessions: readonly SessionSummary[],
  descendants: ReadonlyMap<SessionId, SubagentDescendantSummary>,
): GroupActivity | undefined {
  if (sessions.some(s => s.pendingInteraction !== undefined)) return 'waiting'
  if (sessions.some(s => s.running || (descendants.get(s.id)?.runningCount ?? 0) > 0)) return 'running'
  if (sessions.some(s => s.completed === true)) return 'finished'
  return undefined
}

/** One flat search row combining list metadata with an optional content match. */
export interface SearchResultNode {
  id: SessionId
  title: string
  workspace: string
  /** The runtime Session list reports an interaction awaiting this user. */
  pendingInteraction?: PendingInteractionStatus
  running: boolean
  /** Running descendants connected through uninterrupted subagent-origin lineage. */
  runningSubagentCount: number
  /** Finished running while not selected and not yet opened (the green "done" reminder dot). */
  completed: boolean
  snippet?: string
}

/** Bounded merged search projection plus the refine-query hint bit. */
export interface SearchResultSet {
  items: readonly SearchResultNode[]
  hasMore: boolean
}

/** Viewing state consumed by the derivation. */
export interface TreeView {
  /** Groups the user folded; every other group shows its sessions. */
  collapsedGroups: readonly string[]
}

interface Group {
  key: string
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  createdAt: number | undefined
  label: string
  sessions: SessionSummary[]
}

/**
 * Directory display label: basename of the path (both separators accepted).
 * Ungrouped-bucket fallback for surfaces without a workspace title.
 * @param cwd - directory path, or undefined for the ungrouped bucket.
 * @returns basename, the raw cwd when it has no basename, or the ungrouped label.
 */
export function workspaceLabel(cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return UNGROUPED_LABEL
  const base = cwd.replace(/[/\\]+$/, '').split(/[/\\]/).pop()
  return base !== undefined && base !== '' ? base : cwd
}

/** Recency comparator: newest first, id as the deterministic tiebreak (ids are unique per group). */
function byRecency(a: SessionSummary, b: SessionSummary): number {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
  return a.id < b.id ? -1 : 1
}

/**
 * Whether a chat is still the provisional New chat placeholder. A blank chat
 * becomes a chat at its first accepted prompt — except in Terminal, where
 * keystrokes go to the shell and no prompt is ever accepted: a Terminal chat
 * is started the moment it launches, its shell live from then on, so it
 * keeps a row of its own and the row verbs (JJ, 2 Sep 2026: "Terminal chats
 * cannot be closed").
 */
function provisional(session: SessionSummary): boolean {
  return session.blank && (session.projectionValues?.space?.space ?? FALLBACK_SPACE) !== 'terminal'
}

/**
 * Ordinary sessions are visible; among provisional sessions, only the current
 * one is visible. Subagent children use their parent header catalog; archived
 * sessions are visible nowhere, while their accounting slots remain so
 * unarchiving restores position. A project's Studio chat (the `studio` space)
 * is never a row: the pinned Studio card above the list is how it opens.
 */
function sessionVisible(session: SessionSummary, current: SessionId | undefined, archived: ReadonlySet<SessionId>): boolean {
  return session.origin !== 'subagent'
    && !archived.has(session.id)
    && session.projectionValues?.space?.space !== 'studio'
    && (!provisional(session) || session.id === current)
}

/**
 * A blank session is the selected Workspace's provisional New Session row;
 * its canonical title never enters search (blank rows are query-excluded)
 * and the renderer localizes its display label.
 */
function sessionTitle(session: SessionSummary): string {
  // A blank chat with a title of its own (a named Terminal chat) keeps it.
  return session.blank && session.title === undefined ? 'New Session' : session.displayTitle
}

/** Build one group without projecting session lineage into presentation. */
function buildGroup(
  key: string,
  workspaceId: WorkspaceId | undefined,
  cwd: string | undefined,
  createdAt: number | undefined,
  label: string,
  members: readonly SessionSummary[],
  order: 'account' | 'recency',
): Group {
  const sessions = [...members]
  // Real Workspace order comes from sessionIds. Ungrouped falls back to
  // recency until the browser supplies its persisted local order.
  if (order === 'recency') sessions.sort(byRecency)
  return { key, workspaceId, cwd, createdAt, label, sessions }
}

/**
 * Group Sessions by Host Workspace: one group per entity in stable Host
 * order, with members resolved from sessionIds in their stored order. Sessions
 * outside every Workspace trail in the browser-local Ungrouped order, which
 * falls back to recency before that order is initialized.
 */
function groupByWorkspace(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archived: ReadonlySet<SessionId>,
): Group[] {
  const groups: Group[] = []
  const accounted = new Set<SessionId>()
  for (const workspace of workspaces) {
    const members: SessionSummary[] = []
    for (const id of workspace.sessionIds) {
      const summary = list.byId[id]
      if (summary === undefined) continue // account may lead the list pull; the row appears when the summary lands
      accounted.add(id)
      if (!sessionVisible(summary, list.current, archived)) continue
      members.push(summary)
    }
    groups.push(buildGroup(
      workspace.workspaceId, workspace.workspaceId, workspace.path,
      Date.parse(workspace.createdAt), workspace.title, members, 'account',
    ))
  }
  const loose = list.ids
    .map(id => list.byId[id])
    .filter((s): s is SessionSummary =>
      s !== undefined && !accounted.has(s.id) && sessionVisible(s, list.current, archived))
  const powell = loose.filter(isPowell)
  if (powell.length > 0) {
    groups.unshift(buildGroup(POWELL_KEY, undefined, undefined, undefined, POWELL_LABEL, powell, 'recency'))
  }
  // A chat whose folder is no project is put away with the archived ones (the
  // Files pane lists both), so no bucket of them trails the projects. The one
  // exception is the chat on screen: hiding its row would leave the person in
  // a chat the sidebar denies exists.
  const stray = loose.filter(s => !isPowell(s) && s.id === list.current)
  if (stray.length > 0) {
    groups.push(buildGroup(UNGROUPED_KEY, undefined, undefined, undefined, UNGROUPED_LABEL, stray, 'recency'))
  }
  return groups
}

/** Occupancy percent from a contextPressure projection value, if complete. */
function contextPercent(s: SessionSummary): number | undefined {
  const pressure = s.projectionValues?.contextPressure
  if (pressure === undefined) return undefined
  const used = pressure.projectedTokens ?? pressure.pressureTokens
  if (used === undefined || pressure.contextWindow === undefined || pressure.contextWindow <= 0) return undefined
  return Math.min(100, Math.round(used / pressure.contextWindow * 100))
}

function sessionNode(
  s: SessionSummary,
  descendants: ReadonlyMap<SessionId, SubagentDescendantSummary>,
): SessionNode {
  const percent = contextPercent(s)
  const agentName = s.projectionValues?.agentName?.name
  return {
    space: s.projectionValues?.space?.space ?? FALLBACK_SPACE,
    id: s.id,
    title: sessionTitle(s),
    blank: provisional(s),
    // A terminal chat named from what was typed into it shows that name.
    shellOnly: s.blank && !provisional(s) && s.title === undefined,
    running: s.running,
    runningSubagentCount: descendants.get(s.id)?.runningCount ?? 0,
    completed: s.completed === true,
    updatedAt: s.updatedAt,
    ...(s.pendingInteraction === undefined ? {} : { pendingInteraction: s.pendingInteraction }),
    ...(percent === undefined ? {} : { contextPercent: percent }),
    ...(agentName === undefined ? {} : { agentName }),
    ...(isPowell(s) ? { powell: true as const } : {}),
  }
}

/**
 * Derive the workspace browser groups with every session as a top-level row.
 *
 * Every group shows; sessions populate under expanded groups in the selected
 * local order. Blank sessions are excluded except for the selected
 * provisional New Session row; archived sessions are excluded everywhere.
 * Content search lives outside this derivation
 * (see {@link deriveSearchResults}).
 * @param list - sessions list snapshot (`current` feeds containsCurrent).
 * @param workspaces - real workspaces in stable Host order.
 * @param archivedSessionIds - registry-global archive set.
 * @param view - local expansion arrays.
 * @returns group sections in render order.
 */
export function deriveGroups(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[],
  view: TreeView,
): GroupNode[] {
  const archived = new Set(archivedSessionIds)
  const collapsedGroups = new Set(view.collapsedGroups)
  const descendants = indexSubagentDescendants(list.byId)
  const currentSummary = list.current === undefined ? undefined : list.byId[list.current]
  const currentGroup = list.current === undefined
    ? undefined
    : (workspaces.find(w => w.sessionIds.includes(list.current as SessionId))?.workspaceId as string | undefined)
        ?? (currentSummary !== undefined && isPowell(currentSummary) ? POWELL_KEY : UNGROUPED_KEY)
  const groups: GroupNode[] = []
  for (const g of groupByWorkspace(list, workspaces, archived)) {
    const expanded = !collapsedGroups.has(g.key)
    const activity = groupActivity(g.sessions, descendants)
    groups.push({
      ...activity === undefined ? {} : { activity },
      key: g.key,
      workspaceId: g.workspaceId,
      cwd: g.cwd,
      createdAt: g.createdAt,
      label: g.label,
      sessionCount: g.sessions.length,
      expanded,
      containsCurrent: g.key === currentGroup,
      sessions: expanded ? g.sessions.map(session => sessionNode(session, descendants)) : [],
    })
  }
  return groups
}

/**
 * Derive the flat session list ("In one list" mode): every session — fork
 * children included — as a top-level row, strictly newest-first. No grouping,
 * no parent/child adjacency. Content search lives outside this derivation
 * (see {@link deriveSearchResults}).
 * @param list - sessions list snapshot.
 * @param archivedSessionIds - registry-global archive set.
 * @returns flat rows in render order.
 */
export function deriveFlat(
  list: SessionListState,
  archivedSessionIds: readonly SessionId[],
): SessionNode[] {
  const archived = new Set(archivedSessionIds)
  const descendants = indexSubagentDescendants(list.byId)
  const rows: SessionSummary[] = []
  for (const id of list.ids) {
    const s = list.byId[id]
    if (s === undefined || !sessionVisible(s, list.current, archived)) continue
    rows.push(s)
  }
  rows.sort(byRecency)
  return rows.map(session => sessionNode(session, descendants))
}

/** Relative-time bucket of a session row's trailing label. */
export type RelativeTimeUnit = 'now' | 'minutes' | 'hours' | 'days' | 'months' | 'years'

/** Structured relative time: the bucket plus its magnitude (0 for 'now'). */
export interface RelativeTime {
  unit: RelativeTimeUnit
  n: number
}

/**
 * Merge immediate title/Workspace substring matches with ranked Host content
 * matches. Local rows lead newest-first, content-only rows retain backend
 * order, and duplicate sessions receive the backend snippet in place.
 * @param list - session metadata authority.
 * @param workspaces - Workspace membership and display labels.
 * @param query - caller text; surrounding whitespace is ignored.
 * @param archivedSessionIds - registry-global archive set (members never match).
 * @param content - ranked Host content-search page.
 * @param limit - protocol-owned maximum merged row count.
 * @returns bounded deduplicated flat rows and a refine-query hint bit.
 */
export function deriveSearchResults(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  query: string,
  archivedSessionIds: readonly SessionId[],
  content: { items: readonly SessionSearchResultItem[]; hasMore: boolean },
  limit: number,
): SearchResultSet {
  const q = query.trim().toLowerCase()
  if (q === '') return { items: [], hasMore: false }
  const archived = new Set(archivedSessionIds)
  const descendants = indexSubagentDescendants(list.byId)

  const workspaceBySession = new Map<SessionId, string>()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace.title)
    }
  }
  const labelOf = (summary: SessionSummary): string =>
    workspaceBySession.get(summary.id) ?? (isPowell(summary) ? POWELL_LABEL : workspaceLabel(summary.cwd))
  const contentBySession = new Map<SessionId, SessionSearchResultItem>()
  for (const item of content.items) {
    if (!contentBySession.has(item.sessionId)) contentBySession.set(item.sessionId, item)
  }

  const local: SessionSummary[] = []
  for (const id of list.ids) {
    const summary = list.byId[id]
    // Blank placeholders never match a query (their canonical title displays
    // localized, so matching it would tie search to one language).
    if (summary === undefined || summary.blank || !sessionVisible(summary, list.current, archived)) continue
    if (
      sessionTitle(summary).toLowerCase().includes(q)
      || labelOf(summary).toLowerCase().includes(q)
    ) {
      local.push(summary)
    }
  }
  local.sort(byRecency)

  const ordered: SessionSummary[] = []
  const included = new Set<SessionId>()
  const include = (summary: SessionSummary): void => {
    if (included.has(summary.id)) return
    included.add(summary.id)
    ordered.push(summary)
  }
  for (const summary of local) include(summary)
  for (const item of content.items) {
    const summary = list.byId[item.sessionId]
    if (summary !== undefined && !summary.blank && sessionVisible(summary, list.current, archived)) include(summary)
  }

  return {
    items: ordered.slice(0, limit).map((summary) => {
      const match = contentBySession.get(summary.id)
      return {
        id: summary.id,
        title: sessionTitle(summary),
        workspace: labelOf(summary),
        running: summary.running,
        runningSubagentCount: descendants.get(summary.id)?.runningCount ?? 0,
        ...(summary.pendingInteraction === undefined
          ? {}
          : { pendingInteraction: summary.pendingInteraction }),
        completed: summary.completed === true,
        ...match === undefined ? {} : { snippet: match.snippet },
      }
    }),
    hasMore: content.hasMore || ordered.length > limit,
  }
}

/**
 * Compact relative time for session rows, as a structured bucket the
 * renderer localizes ("now"/"5min"/"3h"/"2d"/"4mo"/"1y" in en).
 * @param updatedAt - epoch ms of the session's last activity.
 * @param now - current epoch ms (injected for pure rendering).
 * @returns the row's trailing time bucket and magnitude.
 */
export function relativeTime(updatedAt: number, now: number): RelativeTime {
  const MIN = 60_000
  const HOUR = 3_600_000
  const DAY = 86_400_000
  const diff = Math.max(0, now - updatedAt)
  if (diff < MIN) return { unit: 'now', n: 0 }
  if (diff < HOUR) return { unit: 'minutes', n: Math.floor(diff / MIN) }
  if (diff < DAY) return { unit: 'hours', n: Math.floor(diff / HOUR) }
  if (diff < 30 * DAY) return { unit: 'days', n: Math.floor(diff / DAY) }
  if (diff < 365 * DAY) return { unit: 'months', n: Math.floor(diff / (30 * DAY)) }
  return { unit: 'years', n: Math.floor(diff / (365 * DAY)) }
}
