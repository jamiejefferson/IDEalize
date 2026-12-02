/**
 * Which chats the Files pane lists as archived. A chat is put away when it is
 * archived, or when its folder is no longer a project: the sidebar lists
 * neither, so this list is the one place both are found again.
 */

/** The fields of a chat this list reads (structural: the runtime's session summary satisfies it). */
export interface ArchivedChatSource {
  id: string
  displayTitle?: string | undefined
  title?: string | undefined
  cwd?: string | undefined
  updatedAt: number
  blank: boolean
  origin?: string | undefined
  agentPreset?: string | undefined
  projectionValues?: { space?: { space?: string | undefined } | undefined } | undefined
}

/** The fields of a project this list reads. */
export interface ArchivedChatProject {
  path: string
  title: string
  sessionIds: readonly string[]
}

/** One row of the list. */
export interface ArchivedChat {
  id: string
  title: string
  /** The chat's folder; undefined for a chat that never had one. */
  folder: string | undefined
  /** The folder's last path segment, or the project's name while the folder is a project. */
  folderName: string
  updatedAt: number
  /** In the host's archive list; a chat whose folder was merely closed is not. */
  archived: boolean
}

/**
 * The last segment of a host path.
 * @param path - a POSIX or Windows path.
 * @returns the segment, or the path itself when it has none.
 */
function lastSegment(path: string): string {
  return path.split(/[\\/]/).filter(part => part !== '').at(-1) ?? path
}

/**
 * The chats put away, newest first.
 * @param sessions - every chat the host lists.
 * @param projects - the open projects.
 * @param archivedIds - the host's archive list.
 * @param projectPath - limit the list to this project's folder; undefined lists every folder.
 * @returns the rows.
 */
export function archivedChats(
  sessions: readonly ArchivedChatSource[],
  projects: readonly ArchivedChatProject[],
  archivedIds: readonly string[],
  projectPath: string | undefined,
): ArchivedChat[] {
  const archived = new Set(archivedIds)
  const owner = new Map<string, ArchivedChatProject>()
  for (const project of projects) for (const id of project.sessionIds) owner.set(id, project)
  const rows: ArchivedChat[] = []
  for (const session of sessions) {
    // Subagent runs travel with their parent; Powell and a project's Studio chat are never rows; an unused blank chat holds nothing.
    if (session.origin === 'subagent' || session.agentPreset === 'powell') continue
    if (session.projectionValues?.space?.space === 'studio') continue
    if (session.blank && session.projectionValues?.space?.space !== 'terminal') continue
    const project = owner.get(session.id)
    const isArchived = archived.has(session.id)
    if (!isArchived && project !== undefined) continue
    const folder = project?.path ?? session.cwd
    if (projectPath !== undefined && folder !== projectPath) continue
    rows.push({
      id: session.id,
      title: session.displayTitle ?? session.title ?? '',
      folder,
      folderName: project?.title ?? (folder === undefined ? '' : lastSegment(folder)),
      updatedAt: session.updatedAt,
      archived: isArchived,
    })
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
}
