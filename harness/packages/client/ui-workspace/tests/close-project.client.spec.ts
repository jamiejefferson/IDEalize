import { describe, expect, it, vi } from 'vitest'
import type { SessionId, WorkspaceId } from '@deepseek-ai/dsh-client-runtime/client'
import { closeProject } from '../src/client/close-project.ts'

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId

function service(archiveFails = false) {
  const calls: string[] = []
  const snapshot = {
    items: [
      { workspaceId: wid('alpha'), sessionIds: [sid('one'), sid('already'), sid('two')] },
      { workspaceId: wid('beta'), sessionIds: [sid('other')] },
    ],
    archivedSessionIds: [sid('already')],
  }
  return {
    calls,
    workspaces: {
      list: { getSnapshot: () => snapshot, subscribe: () => () => {} },
      archiveSession: vi.fn((id: SessionId) => {
        calls.push(`archive ${id}`)
        return archiveFails ? Promise.reject(new Error('archive refused')) : Promise.resolve()
      }),
      delete: vi.fn((id: WorkspaceId) => { calls.push(`delete ${id}`); return Promise.resolve() }),
    } as never,
  }
}

describe('closeProject', () => {
  it('archives the project\'s unarchived chats, then removes the project', async () => {
    const s = service()
    await closeProject(s.workspaces, wid('alpha'))
    // Another project's chats are left alone, and an archived chat is not archived twice.
    expect(s.calls).toEqual(['archive one', 'archive two', 'delete alpha'])
  })

  it('keeps the project when a chat cannot be archived', async () => {
    const s = service(true)
    await expect(closeProject(s.workspaces, wid('alpha'))).rejects.toThrow('archive refused')
    expect(s.calls).toEqual(['archive one'])
  })
})
