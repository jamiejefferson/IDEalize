// @vitest-environment jsdom
/**
 * A project picked in the sidebar turns the Files pane to that project:
 * its files, its documentation and its archived chats. Opening a chat hands
 * the pane back to the chat's project (feedback, 7 Dec 2026).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { notifyProjectViewed, PROJECT_VIEWED_EVENT as RAISED_EVENT } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { createBarViewStore } from '../src/client/bar-store.ts'
import { FilesPanel } from '../src/client/FilesPanel.tsx'
import { followPickedProject, PROJECT_VIEWED_EVENT } from '../src/client/project-viewed.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function pick(path: unknown): void {
  document.dispatchEvent(new CustomEvent(PROJECT_VIEWED_EVENT, { detail: { path } }))
}

describe('the picked project', () => {
  it('hears the signal the sidebar raises', () => {
    expect(PROJECT_VIEWED_EVENT).toBe(RAISED_EVENT)
    const store = createBarViewStore()
    const chats = createSnapshotStore<{ current?: string | undefined }>({ current: undefined })
    const dispose = followPickedProject(store, chats)
    notifyProjectViewed('/w/proj')
    dispose()
    expect(store.getSnapshot().viewedProject).toBe('/w/proj')
  })

  it('is recorded on a pick, cleared when the open chat changes, and dropped with the disposer', () => {
    const store = createBarViewStore()
    const chats = createSnapshotStore<{ current?: string | undefined; ids: string[] }>({ current: 'a', ids: ['a'] })
    const dispose = followPickedProject(store, chats)

    pick('/w/other')
    expect(store.getSnapshot().viewedProject).toBe('/w/other')

    // A change to the list that keeps the open chat leaves the pick alone.
    chats.update((draft) => { draft.ids = ['a', 'b'] })
    expect(store.getSnapshot().viewedProject).toBe('/w/other')

    chats.update((draft) => { draft.current = 'b' })
    expect(store.getSnapshot().viewedProject).toBeNull()

    pick('')
    pick(undefined)
    expect(store.getSnapshot().viewedProject).toBeNull()

    dispose()
    pick('/w/other')
    expect(store.getSnapshot().viewedProject).toBeNull()
  })
})

describe('the Files pane on a change of project', () => {
  it('lists the new project and creates in it', async () => {
    const calls: string[] = []
    const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push(url)
      if (url.startsWith('/idealize/bar/aliases')) {
        return Promise.resolve(json({
          tabs: [{
            id: 'project', state: 'ok',
            roots: [{ name: 'proj', path: '/w/proj' }, { name: 'other', path: '/w/other' }],
          }],
        }))
      }
      if (url.startsWith('/idealize/bar/files')) return Promise.resolve(json({ entries: [] }))
      return Promise.resolve(new Response('{}', { status: 404 }))
    }))
    const props = {
      canReveal: true, canTrash: true, canOpenExternal: false,
      pickDirectory: () => Promise.resolve(null),
      onOpenFile: () => {}, onAddToChat: () => true, onIdealize: () => {},
      reveal: null, onRevealDone: () => {}, externalReload: 0,
      t: (key: string) => key,
    }
    const listed = (path: string): boolean => calls.includes(`/idealize/bar/files?path=${encodeURIComponent(path)}`)
    const view = render(<FilesPanel {...props} currentCwd="/w/proj" />)
    await waitFor(() => { expect(listed('/w/proj')).toBe(true) })
    expect(listed('/w/other')).toBe(false)
    const target = (): string | null | undefined => view.container.querySelector('[class*="toolbarTarget"]')?.textContent
    await waitFor(() => { expect(target()).toBe('proj') })

    view.rerender(<FilesPanel {...props} currentCwd="/w/other" />)
    await waitFor(() => { expect(listed('/w/other')).toBe(true) })
    await waitFor(() => { expect(target()).toBe('other') })
  })
})
