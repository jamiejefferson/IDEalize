// The Dock badge's renderer half: count the chats that need the person and
// report the number to the Host only when it changes.
import { describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { chatIsMuted, countChatsNeedingYou, installDockBadge, mutedChatIds, PROJECT_MUTE_EVENT, type DockBadgeChats } from '../src/client/dock-badge.ts'

type Chat = DockBadgeChats['byId'][keyof DockBadgeChats['byId']]

/** Build a session list from short chat descriptions, in order. */
function list(chats: Record<string, object>): DockBadgeChats {
  return {
    ids: Object.keys(chats),
    byId: Object.fromEntries(Object.entries(chats).map(([id, chat]) => [id, { id, running: false, blank: false, ...chat }])),
  } as unknown as DockBadgeChats
}

type Project = { workspaceId: string; sessionIds: string[] }

function sessionsDouble(init: DockBadgeChats, projects: Project[] = []) {
  let state = init
  let items = projects
  const projectListeners = new Set<() => void>()
  const workspaces = {
    list: {
      getSnapshot: () => ({ items }),
      subscribe: (fn: () => void) => {
        projectListeners.add(fn)
        return () => { projectListeners.delete(fn) }
      },
    },
  }
  const setProjects = (next: Project[]): void => {
    items = next
    for (const fn of [...projectListeners]) fn()
  }
  const listeners = new Set<() => void>()
  const sessions = {
    list: {
      getSnapshot: () => state,
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    },
  }
  const set = (next: DockBadgeChats): void => {
    state = next
    for (const fn of [...listeners]) fn()
  }
  return { ctx: { sessions, workspaces } as unknown as ClientContext, set, setProjects }
}

function fetchDouble() {
  const posts: { path: string; count: unknown; headers: unknown }[] = []
  const outcome = { ok: true, fail: false }
  /** What the look route answers: the looks by project id, or a failure. */
  const looks: { items: Record<string, { muted?: boolean }> | undefined; ok: boolean; fail: boolean } = { items: {}, ok: true, fail: false }
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/idealize/project-look') {
      if (looks.fail) throw new Error('host gone')
      return { ok: looks.ok, json: async () => (looks.items === undefined ? {} : { items: looks.items }) }
    }
    posts.push({ path, count: (JSON.parse(String(init?.body)) as { count: unknown }).count, headers: init?.headers })
    if (outcome.fail) throw new Error('host gone')
    return { ok: outcome.ok }
  }) as unknown as typeof globalThis.fetch
  return { request, posts, outcome, looks }
}

const settle = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('counting the chats that need the person', () => {
  it('counts a chat waiting on an answer and a chat finished and not yet opened', () => {
    expect(countChatsNeedingYou(list({
      idle: {},
      working: { running: true },
      approval: { pendingInteraction: 'approval' },
      question: { pendingInteraction: 'question' },
      plan: { pendingInteraction: 'plan-review' },
      done: { completed: true },
      seen: { completed: false },
    }))).toBe(4)
  })

  it('counts a chat once when it is both waiting and finished', () => {
    expect(countChatsNeedingYou(list({ both: { pendingInteraction: 'question', completed: true } }))).toBe(1)
  })

  it('counts nothing in an empty list, and skips a row the list does not carry', () => {
    expect(countChatsNeedingYou(list({}))).toBe(0)
    expect(countChatsNeedingYou({ ids: ['gone'], byId: {} } as unknown as DockBadgeChats)).toBe(0)
  })

  it('leaves out finished chats that have no row to open, and keeps their questions', () => {
    expect(countChatsNeedingYou(list({
      subagentDone: { completed: true, origin: 'subagent' },
      powellDone: { completed: true, agentPreset: 'powell' },
      studioDone: { completed: true, projectionValues: { space: { space: 'studio' } } },
      terminalDone: { completed: true, projectionValues: { space: { space: 'terminal' } } },
      subagentAsks: { pendingInteraction: 'approval', origin: 'subagent' },
    }))).toBe(2)
  })

  it('leaves out the chats of a muted project', () => {
    const chats = list({
      loud: { pendingInteraction: 'question', cwd: '/work/loud' },
      quiet: { pendingInteraction: 'question', cwd: '/work/quiet' },
      quietDone: { completed: true, cwd: '/work/quiet' },
    })
    expect(countChatsNeedingYou(chats, chat => chat.cwd === '/work/quiet')).toBe(1)
  })

  it('mutes nothing when no looks are given', () => {
    expect(chatIsMuted({ cwd: '/work/quiet' } as Chat)).toBe(false)
  })

  it('names the chats of the muted projects', () => {
    const projects = [
      { workspaceId: 'loud', sessionIds: ['a'] },
      { workspaceId: 'quiet', sessionIds: ['b', 'c'] },
    ]
    expect([...mutedChatIds(projects, new Set(['quiet']))]).toEqual(['b', 'c'])
    expect([...mutedChatIds(projects, new Set())]).toEqual([])
  })
})

describe('reporting the Dock badge', () => {
  it('reports the first count, zero included, so an old badge is cleared', async () => {
    const { ctx } = sessionsDouble(list({ idle: {} }))
    const { request, posts } = fetchDouble()
    installDockBadge(ctx, request)
    await settle()
    expect(posts).toEqual([{ path: '/_dsh/desktop/badge', count: 0, headers: { 'content-type': 'application/json' } }])
  })

  it('reports again only when the count changes', async () => {
    const { ctx, set } = sessionsDouble(list({ a: {}, b: {} }))
    const { request, posts } = fetchDouble()
    installDockBadge(ctx, request)
    await settle()

    set(list({ a: { pendingInteraction: 'approval' }, b: {} }))
    await settle()
    // The list changes and the count stays at one: a different chat waits.
    set(list({ a: {}, b: { completed: true } }))
    set(list({ a: { running: true }, b: { completed: true } }))
    await settle()
    set(list({ a: {}, b: {} }))
    await settle()

    expect(posts.map(post => post.count)).toEqual([0, 1, 0])
  })

  it('sends one report at a time and catches up with the latest count', async () => {
    const { ctx, set } = sessionsDouble(list({ a: {}, b: {}, c: {} }))
    const { request, posts } = fetchDouble()
    installDockBadge(ctx, request)
    set(list({ a: { completed: true }, b: {}, c: {} }))
    set(list({ a: { completed: true }, b: { completed: true }, c: {} }))
    set(list({ a: { completed: true }, b: { completed: true }, c: { completed: true } }))
    await settle()
    expect(posts.map(post => post.count)).toEqual([0, 3])
  })

  it('reports the same count again after a failed or refused report', async () => {
    const { ctx, set } = sessionsDouble(list({ a: { completed: true } }))
    const { request, posts, outcome } = fetchDouble()
    outcome.fail = true
    installDockBadge(ctx, request)
    await settle()
    outcome.fail = false
    outcome.ok = false
    set(list({ a: { completed: true } }))
    await settle()
    outcome.ok = true
    set(list({ a: { completed: true } }))
    await settle()
    set(list({ a: { completed: true } }))
    await settle()
    expect(posts.map(post => post.count)).toEqual([1, 1, 1])
  })

  it('leaves a muted project off the badge, and follows a mute, an unmute and a moved chat', async () => {
    const { ctx, setProjects } = sessionsDouble(
      list({ a: { pendingInteraction: 'question' }, b: { completed: true } }),
      [{ workspaceId: 'loud', sessionIds: ['a'] }, { workspaceId: 'quiet', sessionIds: ['b'] }],
    )
    const { request, posts, looks } = fetchDouble()
    looks.items = { quiet: { muted: true }, loud: {} }
    const events = new EventTarget()
    installDockBadge(ctx, request, events)
    await settle()
    await settle()
    looks.items = {}
    events.dispatchEvent(new Event(PROJECT_MUTE_EVENT))
    await settle()
    await settle()
    looks.items = { quiet: { muted: true } }
    events.dispatchEvent(new Event(PROJECT_MUTE_EVENT))
    await settle()
    await settle()
    setProjects([{ workspaceId: 'loud', sessionIds: ['a', 'b'] }, { workspaceId: 'quiet', sessionIds: [] }])
    await settle()
    expect(posts.map(post => post.count)).toEqual([2, 1, 2, 1, 2])
  })

  it('keeps the last muted answer when the look route fails, refuses or names no looks', async () => {
    const { ctx } = sessionsDouble(list({ b: { completed: true } }), [{ workspaceId: 'quiet', sessionIds: ['b'] }])
    const { request, posts, looks } = fetchDouble()
    looks.items = { quiet: { muted: true } }
    const events = new EventTarget()
    installDockBadge(ctx, request, events)
    await settle()
    await settle()
    looks.fail = true
    events.dispatchEvent(new Event(PROJECT_MUTE_EVENT))
    await settle()
    looks.fail = false
    looks.ok = false
    events.dispatchEvent(new Event(PROJECT_MUTE_EVENT))
    await settle()
    expect(posts.map(post => post.count)).toEqual([1, 0])
    looks.ok = true
    looks.items = undefined
    events.dispatchEvent(new Event(PROJECT_MUTE_EVENT))
    await settle()
    await settle()
    expect(posts.map(post => post.count)).toEqual([1, 0, 1])
  })

  it('stops reporting once disposed', async () => {
    const { ctx, set } = sessionsDouble(list({ a: {} }))
    const { request, posts } = fetchDouble()
    const events = new EventTarget()
    const dispose = installDockBadge(ctx, request, events)
    await settle()
    dispose()
    events.dispatchEvent(new Event(PROJECT_MUTE_EVENT))
    set(list({ a: { completed: true } }))
    await settle()
    expect(posts.map(post => post.count)).toEqual([0])
  })
})
