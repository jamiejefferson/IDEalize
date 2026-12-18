// @vitest-environment jsdom
/**
 * The Director in the Studio pane: a proposal row carries Send it / Change it
 * / Skip, each answering through the host, and the header's Director button
 * opens its settings, where "Acts on its own" stays shut.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { StudioView } from '../src/client/StudioView.tsx'
import { refreshDirector, type DirectorView } from '../src/client/Director.tsx'
import { createStudioStore } from '../src/client/store.ts'
import type { EventRow, StateResponse, StudioTranslate } from '../src/client/studio-model.ts'
import { en } from '../src/client/locales.ts'

const t: StudioTranslate = makeTranslate(en, commonEn)
Element.prototype.scrollIntoView = vi.fn()

const EMPTY: StateResponse = { tasks: [], agents: {}, deliveries: {}, presence: {} }
const PROPOSAL_ROW: EventRow = {
  id: 'se-9', seq: 9, at: '2026-12-18T12:00:00.000Z', project: 'studio', author: 'sess-powell', kind: 'request',
  subtype: 'director-proposal', body: 'R2-D2 (idealize) stopped. I\'d send: "Yes, commit it and start stage 4."', source: { thread: 'sess-r2' },
}

function directorView(open = true): DirectorView {
  return {
    settings: { mode: 'learning', quietMinutes: 3, dailyLimit: 20, model: 'anthropic/claude-haiku-5.5', kinds: { commit: true } },
    proposals: open
      ? [{ id: '1a2b3c4d', chat: 'sess-r2', name: 'R2-D2', project: '/p/idealize', message: 'Yes, commit it and start stage 4.', kind: 'commit', status: 'open', eventId: 'se-9' }]
      : [],
    kinds: [{ kind: 'commit', label: 'commit finished work', on: true, run: 2, reviewed: 3 }],
    lessons: [],
    alwaysYours: ['Deploying, publishing, releasing or launching'],
    sentToday: 1,
  }
}

const posts: { url: string; body: unknown }[] = []
let served: DirectorView

beforeEach(() => {
  posts.length = 0
  served = directorView()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'POST') {
      const body: unknown = JSON.parse(init.body ?? '{}')
      posts.push({ url, body })
      served = directorView(false)
      return new Response(JSON.stringify({ ok: true, ...served }), { status: 200 })
    }
    if (url === '/idealize/director') return new Response(JSON.stringify(served), { status: 200 })
    return new Response('{}', { status: 404 })
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function pane() {
  const store = createStudioStore()
  store.state.update((draft) => {
    draft.loading = false
    draft.loaded = true
    draft.projects = [{ project: 'studio', lastSeq: 9, state: EMPTY, recent: [PROPOSAL_ROW] }]
  })
  const view = render(
    <StudioView
      useStudio={bindSnapshotSelector(store.state)}
      sync={async () => {}}
      openThread={vi.fn()}
      takeFocus={store.takeFocus}
      markRead={vi.fn()}
      useNames={selector => selector({ 'sess-powell': 'Powell' })}
      address={vi.fn()}
      t={t}
    />,
  )
  await act(async () => { await refreshDirector() })
  return view
}

describe('the Director in the Studio pane', () => {
  it('sends the proposed reply on Send it, and says so on the row', async () => {
    const view = await pane()
    expect(view.getByText('I\'d send')).toBeTruthy()
    expect(view.getByText('Kind: commit finished work')).toBeTruthy()
    await act(async () => { fireEvent.click(view.getByText('Send it')) })
    expect(posts).toEqual([{ url: '/idealize/director/action', body: { id: '1a2b3c4d', action: 'send' } }])
    await waitFor(() => { expect(view.getByText('Sent')).toBeTruthy() })
    expect(view.queryByText('Send it')).toBeNull()
  })

  it('sends the person\'s own words with the scope they chose on Change it', async () => {
    const view = await pane()
    fireEvent.click(view.getByText('Change it'))
    fireEvent.change(view.getByRole('textbox'), { target: { value: 'Commit it, then run the 3D checks.' } })
    fireEvent.click(view.getByText('This project'))
    await act(async () => { fireEvent.click(view.getByText('Send and remember')) })
    expect(posts).toEqual([{
      url: '/idealize/director/action',
      body: { id: '1a2b3c4d', action: 'change', text: 'Commit it, then run the 3D checks.', scope: 'project' },
    }])
  })

  it('skips without sending', async () => {
    const view = await pane()
    await act(async () => { fireEvent.click(view.getByText('Skip')) })
    expect(posts).toEqual([{ url: '/idealize/director/action', body: { id: '1a2b3c4d', action: 'skip' } }])
  })

  it('marks a row whose proposal went stale, after a reload, with no buttons', async () => {
    served = { ...directorView(false), settled: { 'se-9': 'stale' } }
    const view = await pane()
    expect(view.getByText('The agent moved on, so nothing was sent')).toBeTruthy()
    expect(view.queryByText('Send it')).toBeNull()
  })

  it('opens the settings from the header, saves a kind switched off, and keeps "Acts on its own" shut', async () => {
    const view = await pane()
    fireEvent.click(view.getByText('Director'))
    expect(view.getByText('Always comes to you')).toBeTruthy()
    expect(view.getByText('2 approved in a row')).toBeTruthy()
    expect((view.getByText('Acts on its own') as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { fireEvent.click(view.getByRole('checkbox')) })
    expect(posts).toEqual([{ url: '/idealize/director', body: { kinds: { commit: false } } }])
  })
})
