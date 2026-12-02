/**
 * Closing a project puts its chats away with it. Each chat is archived
 * first, so none is left listed under no project, and all of them are found
 * again under the folder's archived chats once the folder is opened.
 */
import type { IWorkspaces, WorkspaceId } from '@deepseek-ai/dsh-client-runtime/client'

/**
 * Archive a project's chats, then remove the project from the list. A chat
 * that fails to archive stops the close, so the project stays with its chats.
 * @param workspaces - the runtime's project service.
 * @param workspaceId - the project to close.
 */
export async function closeProject(
  workspaces: Pick<IWorkspaces, 'list' | 'archiveSession' | 'delete'>,
  workspaceId: WorkspaceId,
): Promise<void> {
  const { items, archivedSessionIds } = workspaces.list.getSnapshot()
  const archived = new Set(archivedSessionIds)
  for (const sessionId of items.find(item => item.workspaceId === workspaceId)?.sessionIds ?? []) {
    if (!archived.has(sessionId)) await workspaces.archiveSession(sessionId)
  }
  await workspaces.delete(workspaceId)
}
