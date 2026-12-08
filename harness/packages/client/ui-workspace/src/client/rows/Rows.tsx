/**
 * Workspace browser tree row components (figma Cell set 14:3080): pure presentational —
 * all data and callbacks arrive via props. Hover swaps (folder->chevron,
 * time->ellipsis, action buttons) are CSS-only. Row ... menus are visual-only
 * except workspace Rename/Delete and session Rename/Fork/Archive; the session
 * and workspace hover cards are suppressed while a menu is open.
 */
import { useState } from 'react'
import clsx from 'clsx'
import {
  HoverCard, IconArchiveOutline20, IconBranchOutline16, IconEditOutline16,
  IconEllipsisOutline16, IconFolderClose16, IconPlusOutline16,
  IconTriangleRightFill14, Menu, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { WorkspaceBrowserProps } from '../contract/slots.ts'
import type { WorkspaceId } from '@deepseek-ai/dsh-client-runtime/client'
import type { GroupActivity, GroupNode, SearchResultNode, SessionNode } from '../tree.ts'
import { POWELL_KEY, relativeTime } from '../tree.ts'
import { SpaceGlyph } from './SpaceGlyph.tsx'
import { MuteGlyph, ProjectSlot, setProjectMuted, useProjectLook } from './ProjectLook.tsx'
import css from './Rows.module.css'

/** The glyph a folded project shows for each state: the same marks its chat rows use. */
const ACTIVITY_GLYPH: Record<GroupActivity, StateDotState> = { waiting: 'warning', running: 'ongoing', finished: 'done' }

/** The standard locale seat, prop-passed from the browser root. */
type RowTranslate = WorkspaceBrowserProps['t']

/** Row display title: blank rows show the localized New Session label. */
function displayTitle(node: SessionNode, t: RowTranslate): string {
  return node.blank ? t('session.new') : node.shellOnly ? t('session.terminal') : node.title
}

/** Localized compact relative time ("刚刚"/"5分钟" in zh, "now"/"5min" in en). */
function timeLabel(updatedAt: number, now: number, t: RowTranslate): string {
  const { unit, n } = relativeTime(updatedAt, now)
  return unit === 'now' ? t('time.now') : t(`time.${unit}`, { n })
}

/** Hover-card variant: distances wrap in the ago template; the now bucket stays bare (no "now ago"). */
function hoverTimeLabel(updatedAt: number, now: number, t: RowTranslate): string {
  const { unit, n } = relativeTime(updatedAt, now)
  return unit === 'now' ? t('time.now') : t('time.ago', { t: t(`time.${unit}`, { n }) })
}

/**
 * Absolute creation time through the dictionary's date template (the message
 * clock pattern): `toLocaleString` would follow the browser language, not the
 * app locale, and produce mixed-language text after a switch.
 */
function createdLabel(createdAt: number, t: RowTranslate): string {
  const d = new Date(createdAt)
  const pad2 = (v: number): string => String(v).padStart(2, '0')
  const date = t('date.ymd', { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() })
  return t('hover.created', { time: `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` })
}

/** Hover-card body: workspace title, full directory path, absolute creation time. */
function WorkspaceHoverContent({ label, cwd, createdAt, t }: {
  label: string
  cwd: string | undefined
  createdAt: number
  t: RowTranslate
}) {
  return (
    <div className={css.hoverContent}>
      <div className={css.hoverTitle}>{label}</div>
      <div className={css.hoverPath}>{cwd}</div>
      <div className={css.hoverTime}>{createdLabel(createdAt, t)}</div>
    </div>
  )
}

/**
 * Row drag wiring supplied by the tree owner. `drop` reports the half of the
 * row where the pointer released so the owner can resolve an insert anchor.
 */
export interface RowDragProps {
  /** Start dragging this row. */
  start: () => void
  /** A compatible row drag is in flight. */
  active: boolean
  /** Current marker on this row: insert line above, below, or none. */
  marker: 'before' | 'after' | null
  /** Report the hovered half while a compatible drag passes over this row. */
  hover: (half: 'before' | 'after') => void
  drop: (half: 'before' | 'after') => void
  end: () => void
}

/** Drag lifecycle owned by a workspace row; its enclosing group owns hit testing. */
interface WorkspaceRowDragProps {
  start: () => void
  end: () => void
}

/** Pointer-position half of a row (insert line above or below). */
function rowHalf(e: { clientY: number; currentTarget: HTMLElement }): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

/**
 * Project (workspace) header row: folder + title;
 * hover reveals the chevron and create button, and dwelling on a real
 * Workspace shows its hover card (the ungrouped bucket has none).
 * `containsCurrent` arrives on the node (derivation fact, no renderer scan).
 * @param props.group - derived group node.
 * @param props.onToggle - expand/collapse the group.
 * @param props.onCreate - start a frontend Session inside this Workspace.
 * @param props.archiveAll - archive every started chat in the ungrouped bucket; its menu's only row.
 * @param props.drag - optional workspace-row drag wiring.
 * @param props.t - the browser root's locale seat.
 * @returns the row element.
 */
export function ProjectRowItem({ group, onToggle, onCreate, actions, archiveAll, drag, t }: {
  group: GroupNode
  onToggle: () => void
  onCreate: () => void
  /** Real-Workspace actions; absent for the ungrouped bucket. */
  actions?: { rename: () => void; look?: (() => void) | undefined; delete: () => void } | undefined
  /** Ungrouped-bucket action; absent for real Workspaces. The menu is absent when both are. */
  archiveAll?: { count: number; run: () => void } | undefined
  /** Present only for real Workspace rows in the grouped view. */
  drag?: WorkspaceRowDragProps | undefined
  t: RowTranslate
}) {
  const row = group
  // The ungrouped bucket has no workspace title: its label is dictionary copy.
  // Powell's group carries Powell's name, which no locale translates.
  const label = row.workspaceId === undefined && row.key !== POWELL_KEY ? t('group.ungrouped') : row.label
  const active = group.expanded && group.containsCurrent
  const [menuOpen, setMenuOpen] = useState(false)
  // The mute row shows once the host has answered for this project, so a
  // build without the route offers nothing it cannot keep.
  const look = useProjectLook(row.workspaceId)
  const muted = look?.muted === true
  const workspaceId = row.workspaceId
  // Neither row is destructive (the folder and chat logs remain; archive only
  // hides rows through the registry-global archive set): no danger styling.
  const workspaceMenuItems = archiveAll === undefined
    ? [
      { id: 'rename', label: t('rename'), icon: <IconEditOutline16 /> },
      ...actions?.look === undefined ? [] : [{ id: 'look', label: t('look.menu'), icon: <IconFolderClose16 /> }],
      ...look === undefined || workspaceId === undefined
        ? []
        : [{ id: 'mute', label: t(muted ? 'mute.off' : 'mute.on'), icon: <MuteGlyph struck={!muted} /> }],
      { id: 'delete', label: t('delete.workspace'), icon: <IconArchiveOutline20 size={16} /> },
    ]
    : [{
      id: 'archiveAll',
      label: t('menu.archiveAll', { n: archiveAll.count }),
      icon: <IconArchiveOutline20 size={16} />,
    }]
  const workspaceMenuActions: Record<string, (() => void) | undefined> = {
    rename: actions?.rename, look: actions?.look, delete: actions?.delete, archiveAll: archiveAll?.run,
    mute: workspaceId === undefined ? undefined : () => { void setProjectMuted(workspaceId, !muted) },
  }
  const ownRow = (
    <div
      className={clsx(css.projectRow, menuOpen && css.menuOpen)}
      role="treeitem"
      aria-expanded={row.expanded}
      onClick={onToggle}
      draggable={drag !== undefined}
      onDragStart={drag === undefined
        ? undefined
        : (e) => {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', row.key)
          drag.start()
        }}
      onDragEnd={drag?.end}
    >
      <ProjectSlot workspaceId={row.workspaceId} expanded={row.expanded} active={active} />
      <span className={clsx(css.slot, css.chevron)}>
        <IconTriangleRightFill14 className={clsx(css.arrow, row.expanded && css.arrowOpen)} />
      </span>
      <span className={css.projectText}>
        <span className={css.title}>{label}</span>
      </span>
      {/* A folded project hides its chats' own marks, so the row carries the most pressing one. */}
      {!row.expanded && row.activity !== undefined && (
        <span className={css.projectActivity} data-project-activity={row.activity} title={t(`project.activity.${row.activity}`)}>
          <StatusGlyph state={ACTIVITY_GLYPH[row.activity]} />
          <span className={css.visuallyHidden}>{t(`project.activity.${row.activity}`)}</span>
        </span>
      )}
      <span className={css.rowActions}>
        {(actions !== undefined || archiveAll !== undefined) && (
          <Menu
            open={menuOpen}
            onClose={() => { setMenuOpen(false) }}
            items={workspaceMenuItems}
            onSelect={(id) => {
              setMenuOpen(false)
              // Each id dispatches by name: a future menu row must not
              // inherit another action as an else fallback.
              /* v8 ignore next -- the menu lists exactly the ids in this table. */
              workspaceMenuActions[id]?.()
            }}
            portal
            closeOnPointerLeave
            anchor={(
              <Tooltip label={t('actions.workspace.aria', { name: label })} side="bottom" delayMs={500} disabled={menuOpen}>
                <button
                  type="button"
                  className={css.iconButton}
                  aria-label={t('actions.workspace.aria', { name: label })}
                  onClick={(e) => { e.stopPropagation(); setMenuOpen(v => !v) }}
                >
                  <IconEllipsisOutline16 />
                </button>
              </Tooltip>
            )}
          />
        )}
        <Tooltip label={t('actions.newSession.aria', { name: label })} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('actions.newSession.aria', { name: label })}
            onClick={(e) => { e.stopPropagation(); onCreate() }}
          >
            <IconPlusOutline16 />
          </button>
        </Tooltip>
      </span>
    </div>
  )
  // The ungrouped bucket has no backing Workspace: no card to show.
  if (row.createdAt === undefined) return ownRow
  return (
    <HoverCard
      anchor={ownRow}
      content={<WorkspaceHoverContent label={row.label} cwd={row.cwd} createdAt={row.createdAt} t={t} />}
      disabled={menuOpen}
      copyText={row.cwd}
      copyLabel={t('copy')}
      copiedLabel={t('hover.copied')}
    />
  )
}

/* v8 ignore next 3 -- closed-union backstop; only reached if the status is forged */
function assertNever(value: never): never {
  throw new Error(`unknown pending interaction: ${String(value)}`)
}

interface SessionStatus {
  state: StateDotState
  label: string
}

/**
 * Session status presentation; pending interaction is primary and live activity
 * outranks completion reminders.
 */
function sessionStatuses(
  node: Pick<SessionNode, 'pendingInteraction' | 'running' | 'runningSubagentCount' | 'completed'>,
  t: RowTranslate,
): readonly [SessionStatus, ...SessionStatus[]] {
  const subagents: SessionStatus | undefined = node.runningSubagentCount === 0
    ? undefined
    : {
      state: 'ongoing',
      label: t(
        node.runningSubagentCount === 1
          ? 'status.subagentsRunning.one'
          : 'status.subagentsRunning.other',
        { n: node.runningSubagentCount },
      ),
    }
  let pending: SessionStatus | undefined
  switch (node.pendingInteraction) {
    case 'approval':
      pending = { state: 'warning', label: t('status.waitingApproval') }
      break
    case 'plan-review':
      pending = { state: 'warning', label: t('status.planReview') }
      break
    case 'question':
      pending = { state: 'warning', label: t('status.waitingAnswer') }
      break
    case undefined: break
    /* v8 ignore next -- closed PendingInteractionStatus union */
    default: return assertNever(node.pendingInteraction)
  }
  if (pending !== undefined) return subagents === undefined ? [pending] : [pending, subagents]
  if (node.running) {
    const primary: SessionStatus = { state: 'ongoing', label: t('status.running') }
    return subagents === undefined ? [primary] : [primary, subagents]
  }
  if (subagents !== undefined) return [subagents]
  if (node.completed) return [{ state: 'done', label: t('status.completed') }]
  return [{ state: 'done', label: t('status.idle') }]
}

/**
 * V0's badge glyphs on the row's leading slot: a pulsing bell while an
 * interaction waits on the user, a checkmark for finished-but-unviewed, and
 * the pixel chase for live activity. State colours ride the StateDot tokens.
 */
function StatusGlyph({ state }: { state: StateDotState }) {
  if (state === 'warning') {
    return (
      <svg className={css.bellGlyph} data-state="warning" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M8 2a4 4 0 0 0-4 4v2.6L2.8 10.8a.6.6 0 0 0 .5.9h9.4a.6.6 0 0 0 .5-.9L12 8.6V6a4 4 0 0 0-4-4zM6.6 13a1.5 1.5 0 0 0 2.8 0"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (state === 'done') {
    return (
      <svg className={css.checkGlyph} data-state="done" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3 8.5 6.5 12 13 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return <StateDot state={state} />
}

/** Primary status glyph plus every status's screen-reader label, shared by the search and session rows. */
function SessionStatusDots({ statuses }: { statuses: readonly [SessionStatus, ...SessionStatus[]] }) {
  return (
    <>
      <StatusGlyph state={statuses[0].state} />
      {statuses.map(status => (
        <span className={css.visuallyHidden} key={status.label}>{status.label}</span>
      ))}
    </>
  )
}

/**
 * Hover-card body: the agent's name as an eyebrow, the full chat summary,
 * the chat's space, relative time, and every relevant live status.
 */
function SessionHoverContent({ node, now, t }: { node: SessionNode; now: number; t: RowTranslate }) {
  const statuses = sessionStatuses(node, t)
  return (
    <div className={css.hoverContent}>
      {node.agentName !== undefined && !node.blank && <div className={css.hoverEyebrow}>{node.agentName}</div>}
      <div className={css.hoverTitle}>{displayTitle(node, t)}</div>
      <div className={css.hoverTime}>{t(`space.${node.space}`)}</div>
      {/* Same placeholder rule as the row's trailing cell: no timestamp
          before the first prompt. */}
      {!node.blank && <div className={css.hoverTime}>{hoverTimeLabel(node.updatedAt, now, t)}</div>}
      {statuses.map(status => (
        <div className={css.hoverStatus} key={status.label}>
          <StateDot state={status.state} />
          <span>{status.label}</span>
        </div>
      ))}
      {node.contextPercent !== undefined && (
        <div className={css.hoverTime}>{t('status.context', { percent: node.contextPercent })}</div>
      )}
    </div>
  )
}

/**
 * One flat search result: title, Workspace context, and optional content
 * excerpt. Search navigation opens the session only; it does not address an
 * event inside the conversation.
 * @param props.result - merged local/content search row.
 * @param props.currentId - selected session id.
 * @param props.onOpen - open the selected session.
 * @param props.t - Workspace-browser translation seat.
 * @returns the result button.
 */
export function SearchResultItem({ result, currentId, onOpen, t }: {
  result: SearchResultNode
  currentId: string | undefined
  onOpen: (id: SearchResultNode['id']) => void
  t: RowTranslate
}) {
  const selected = result.id === currentId
  const statuses = sessionStatuses(result, t)
  const primaryStatus = statuses[0]
  return (
    <button
      type="button"
      className={clsx(css.searchResultRow, selected && css.selected)}
      role="treeitem"
      aria-selected={selected}
      onClick={() => { onOpen(result.id) }}
    >
      <span className={css.searchResultHeading}>
        <span className={css.slot}>
          {(primaryStatus.state !== 'done' || result.completed) && (
            <SessionStatusDots statuses={statuses} />
          )}
        </span>
        <span className={css.searchResultTitle}>{result.title}</span>
      </span>
      <span className={css.searchResultMeta}>
        <span className={css.searchResultWorkspace}>{result.workspace}</span>
        {result.snippet !== undefined && (
          <span className={css.searchResultSnippet}>{result.snippet}</span>
        )}
      </span>
    </button>
  )
}

/**
 * One top-level 34px session row: status dot (pending user interaction outranks
 * own or descendant activity), title, relative time, and the row actions menu.
 * @param props.node - derived session node.
 * @param props.currentId - selected session id (row highlight).
 * @param props.now - epoch ms for relative-time formatting.
 * @param props.onOpen - open a session by id.
 * @param props.onRename - open the session rename dialog (id + current title).
 * @param props.onFork - fork a session at its last completed turn.
 * @param props.onArchive - archive a session by id.
 * @param props.drag - optional draggable-row wiring.
 * @param props.flat - omit the empty status slot in the hierarchy-free flat list.
 * @param props.t - the browser root's locale seat.
 * @returns the session row.
 */
export function SessionNodeItem({ node, currentId, now, onOpen, onRename, onFork, onArchive, moveTargets, onMove, drag, flat = false, t }: {
  node: SessionNode
  currentId: string | undefined
  now: number
  onOpen: (id: SessionNode['id']) => void
  /** Open the browser-owned session rename dialog (row menu action). */
  onRename: (id: SessionNode['id'], currentTitle: string) => void
  /** Fork a session at its last completed turn (row menu action). */
  onFork: (id: SessionNode['id']) => void
  /** Archive this session (row menu action; commits without a dialog). */
  onArchive: (id: SessionNode['id']) => void
  /**
   * Projects this chat can move to: every project but its own. Absent or
   * empty (Powell's own chat), the row has no Move to project item.
   */
  moveTargets?: readonly { workspaceId: WorkspaceId; label: string }[] | undefined
  /** Continue this chat in another project (row menu action). */
  onMove?: ((id: SessionNode['id'], workspaceId: WorkspaceId) => void) | undefined
  /** Present only on draggable rows (workspace-group sessions outside search). */
  drag?: RowDragProps | undefined
  /** The row is rendered without a parent Workspace header. */
  flat?: boolean | undefined
  t: RowTranslate
}) {
  const row = node
  const title = displayTitle(node, t)
  const selected = node.id === currentId
  const statuses = sessionStatuses(node, t)
  const primaryStatus = statuses[0]
  const showStatus = primaryStatus.state !== 'done' || row.completed
  const [menuOpen, setMenuOpen] = useState(false)
  // Archive hides the row through the registry-global archive set and never
  // touches the session log, so it is not styled as destructive and needs no
  // confirmation dialog.
  const sessionMenuItems = [
    { id: 'rename', label: t('rename'), icon: <IconEditOutline16 /> },
    { id: 'fork', label: t('menu.fork'), icon: <IconBranchOutline16 /> },
    // A chat's folder is fixed when it starts, so moving one continues it in
    // the chosen project's folder: a copy carrying its history, the original
    // archived. A Terminal chat's history lives in the program running in
    // its shell, which cannot follow it, so Terminal rows have no Move item.
    ...moveTargets === undefined || moveTargets.length === 0 || onMove === undefined || node.space === 'terminal'
      ? []
      : [{
        id: 'move',
        label: t('menu.move'),
        icon: <IconFolderClose16 />,
        submenu: moveTargets.map(target => ({ id: `move:${target.workspaceId}`, label: target.label })),
      }],
    // 20-native glyph in the menu's 16px icon slot (Menu.module.css .itemIcon).
    { id: 'archive', label: t('menu.archiveSession'), icon: <IconArchiveOutline20 size={16} /> },
  ]
  // Figma session cell: pad 8, status slot 16, then a 4px title gap.
  const ownRow = (
    <div
      className={clsx(
        css.sessionRow, selected && css.selected, menuOpen && css.menuOpen,
        node.agentName !== undefined && !row.blank && css.named,
        drag?.marker === 'before' && css.dropBefore, drag?.marker === 'after' && css.dropAfter,
      )}
      role="treeitem"
      aria-selected={selected}
      onClick={() => { onOpen(node.id) }}
      draggable={drag !== undefined}
      onDragStart={drag === undefined
        ? undefined
        : (e) => {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', node.id)
          drag.start()
        }}
      onDragEnd={drag?.end}
      onDragOver={drag === undefined
        ? undefined
        : (e) => {
          if (!drag.active) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          drag.hover(rowHalf(e))
        }}
      onDrop={drag === undefined
        ? undefined
        : (e) => {
          if (!drag.active) return
          e.preventDefault()
          drag.drop(rowHalf(e))
        }}
    >
      {/* The space lane leads the row because it is the only place the chat's
          space shows: the chat header deliberately carries no space chip. It
          renders on every row, ahead of the conditional status slot, so the
          lane holds one x position all the way down the list. */}
      <SpaceGlyph space={node.space} t={t} />
      {/* Pending interaction and own or descendant activity outrank the
          finished-but-unviewed reminder, which returns after activity stops
          and is cleared by opening the session. */}
      {(!flat || showStatus) && (
        <span className={css.slot}>
          {showStatus && <SessionStatusDots statuses={statuses} />}
        </span>
      )}
      {/* Named card: the agent's name as an eyebrow over the chat summary,
          which is the dominant line (JJ, 2026-08-28); a blank or unnamed row
          keeps the single title line. */}
      {node.agentName === undefined || row.blank
        ? <span className={css.title}>{title}</span>
        : (
          <span className={clsx(css.title, css.who)}>
            <span className={css.agentName}>{node.agentName}</span>
            <span className={css.task}>{title}</span>
          </span>
        )}
      {/* V0's context capsule: 26×4, filling with the session's context-window
          occupancy; colour steps at 60% and 85%. */}
      {!row.blank && node.contextPercent !== undefined && (
        <span
          className={css.contextCapsule}
          data-level={node.contextPercent >= 85 ? 'high' : node.contextPercent >= 60 ? 'mid' : 'low'}
          role="img"
          aria-label={t('status.context', { percent: node.contextPercent })}
        >
          <span className={css.contextFill} style={{ width: `${node.contextPercent}%` }} />
        </span>
      )}
      {/* A blank New Session row is a provisional placeholder: nothing has
          happened in it yet, so a "now" timestamp and the row verbs
          (rename/fork/archive) would all act on content that does not
          exist — both trailing cells stay off until the first prompt. */}
      {!row.blank && <span className={css.time}>{timeLabel(row.updatedAt, now, t)}</span>}
      {!row.blank && (
        <span className={css.rowActions}>
          <Menu
            open={menuOpen}
            onClose={() => { setMenuOpen(false) }}
            items={sessionMenuItems}
            onSelect={(id) => {
              setMenuOpen(false)
              if (id === 'rename') onRename(node.id, row.title)
              if (id === 'fork') onFork(node.id)
              if (id === 'archive') onArchive(node.id)
              if (id.startsWith('move:')) onMove?.(node.id, id.slice('move:'.length) as WorkspaceId)
            }}
            portal
            closeOnPointerLeave
            anchor={(
              <Tooltip label={t('actions.session.aria', { name: title })} side="bottom" delayMs={500} disabled={menuOpen}>
                <button
                  type="button"
                  className={css.iconButton}
                  aria-label={t('actions.session.aria', { name: title })}
                  onClick={(e) => { e.stopPropagation(); setMenuOpen(v => !v) }}
                >
                  <IconEllipsisOutline16 />
                </button>
              </Tooltip>
            )}
          />
        </span>
      )}
    </div>
  )
  return (
    <HoverCard
      anchor={ownRow}
      content={<SessionHoverContent node={node} now={now} t={t} />}
      disabled={menuOpen || drag?.active === true}
      copyText={row.blank ? undefined : row.title}
      copyLabel={t('copy')}
      copiedLabel={t('hover.copied')}
    />
  )
}
