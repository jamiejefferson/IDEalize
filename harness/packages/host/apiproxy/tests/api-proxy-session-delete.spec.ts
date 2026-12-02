/**
 * workspace.unarchiveSession and workspace.deleteSession over the real
 * session store, JSONL session persistence, and workspace registry, so the
 * assertions are about files on disk and frames on the host stream. Only the
 * agent is a stub: its handle disposes the way the real factory's does,
 * taking the session out of the store.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory, AgentStatus } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import type { HostFrame } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { RpcRequest, RpcResponse } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import JsonlSessionPersistence from '../../../session/session-persistence-jsonl/src/index.ts'
import { appendLog, meta, oneTurnLog } from '../../../session/session-persistence/tests/contract.ts'

let nextRpc = 1

function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`session-delete-${String(nextRpc++)}`), payload }
}

function expectOk<T>(response: RpcResponse<T>): T {
  expect(response.result.ok).toBe(true)
  if (!response.result.ok) throw new Error('unreachable')
  return response.result.value
}

/** A stub agent whose status the test can flip to model a turn in flight. */
function stubAgent(session: Session): Agent & { status: AgentStatus } {
  return {
    id: session.id,
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: job => job(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

/** Compose the API over real session, persistence, storage, and workspace services. */
async function harness() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-apiproxy-session-delete-')))
  const logs = join(root, 'logs')
  const project = join(root, 'project')
  mkdirSync(project)
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  await ctx.plugin(JsonlSessionPersistence, { root: logs, compression: 'none' })
  await ctx.plugin(WorkspaceRegistry)

  const agents = new Map<SessionId, Agent & { status: AgentStatus }>()
  const factory: AgentFactory = {
    async createAgent(_ownerCtx, options) {
      // The session lives in its own fiber so the handle can take it out of
      // the store, as the real factory's teardown does.
      let session!: Session
      const fiber = await ctx.plugin(Object.assign((inner: Context) => {
        session = inner.sessions.create(
          options.sessionId,
          options.meta === undefined ? {} : { meta: options.meta },
        )
      }, { inject: ['sessions'] }))
      const agent = stubAgent(session)
      agents.set(session.id, agent)
      const unregister = ctx.agents.register(agent)
      return {
        agent,
        dispose: async () => {
          unregister()
          await fiber.dispose()
        },
      }
    },
    async resume() {
      throw new Error('this harness resumes nothing')
    },
  }
  ctx.agents.setFactory(factory)
  const api = createApiProxy(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
    cwd: root,
  })
  const workspace = expectOk(await api.workspace.create(request({ path: project }))).workspace

  /** Create a chat through the API and give it a persisted turn. */
  const loadedChat = async (id: string): Promise<SessionId> => {
    const sessionId = SessionId(id)
    expectOk(await api.sessions.create(request({ workspaceId: workspace.workspaceId, sessionId })))
    const session = ctx.sessions.get(sessionId)!
    appendLog(session, oneTurnLog())
    await ctx.sessions.flush(session)
    return sessionId
  }
  /** Write a chat straight to disk: stored, never loaded in this run. */
  const storedChat = async (id: string, extra: Partial<SessionHeader> = {}): Promise<SessionId> => {
    const header = { ...meta(id, project), ...extra }
    await ctx.sessionPersistence.create(header)
    await ctx.sessionPersistence.append(header.id, oneTurnLog())
    return header.id
  }
  /** The directory the JSONL backend keeps for one chat in the project. */
  const chatDir = (sessionId: SessionId): string =>
    dirname(ctx.sessionPersistence.locate(meta(sessionId, project))!.path)
  /** Every host frame pushed from now on, in order. */
  const watchHost = (): { frames: HostFrame[]; stop: () => void } => {
    const abort = new AbortController()
    const frames: HostFrame[] = []
    void (async () => {
      for await (const envelope of api.events.host(request({}), abort.signal)) frames.push(envelope.payload)
    })().catch(() => {})
    return { frames, stop: () => { abort.abort() } }
  }
  const listedSessionIds = async (): Promise<SessionId[]> =>
    expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId)
  const accountedSessionIds = async (): Promise<SessionId[]> =>
    expectOk(await api.workspace.list(request({}))).items.flatMap(item => item.sessionIds)

  return {
    api, ctx, agents, workspace, loadedChat, storedChat, chatDir, watchHost, listedSessionIds, accountedSessionIds,
  }
}

describe('workspace.unarchiveSession', () => {
  it('shrinks the archive set, streams the shrunk set once, and is idempotent', async () => {
    const { api, loadedChat, watchHost, accountedSessionIds } = await harness()
    const first = await loadedChat('session-first')
    const second = await loadedChat('session-second')
    expectOk(await api.workspace.archiveSession(request({ sessionId: first })))
    expectOk(await api.workspace.archiveSession(request({ sessionId: second })))
    const host = watchHost()

    expect(expectOk(await api.workspace.unarchiveSession(request({ sessionId: first }))).archivedSessionIds)
      .toEqual([second])
    await vi.waitFor(() => {
      expect(host.frames).toEqual([{ type: 'host/archived-sessions-changed', archivedSessionIds: [second] }])
    })
    expect(expectOk(await api.workspace.list(request({}))).archivedSessionIds).toEqual([second])
    // The account kept the slot, so the chat is back where it was.
    expect(await accountedSessionIds()).toEqual([second, first])

    // A repeat, and an id the host never knew, both succeed without a frame.
    expect(expectOk(await api.workspace.unarchiveSession(request({ sessionId: first }))).archivedSessionIds)
      .toEqual([second])
    expect(expectOk(await api.workspace.unarchiveSession(request({ sessionId: SessionId('session-ghost') })))
      .archivedSessionIds).toEqual([second])
    expectOk(await api.workspace.unarchiveSession(request({ sessionId: second })))
    await vi.waitFor(() => { expect(host.frames).toHaveLength(2) })
    expect(host.frames[1]).toEqual({ type: 'host/archived-sessions-changed', archivedSessionIds: [] })
    host.stop()
  })
})

describe('workspace.deleteSession', () => {
  it('refuses a chat that is not archived and leaves its log, its session, and every list alone', async () => {
    const { api, ctx, loadedChat, storedChat, chatDir, watchHost, listedSessionIds, accountedSessionIds } = await harness()
    const open = await loadedChat('session-open')
    const stored = await storedChat('session-stored')
    const host = watchHost()

    for (const sessionId of [open, stored, SessionId('session-ghost')]) {
      const refused = await api.workspace.deleteSession(request({ sessionId }))
      expect(refused.result).toMatchObject({
        ok: false,
        error: { code: 'session-not-archived', details: { sessionId } },
      })
    }
    expect(existsSync(join(chatDir(open), 'session.jsonl'))).toBe(true)
    expect(existsSync(join(chatDir(stored), 'session.jsonl'))).toBe(true)
    // The loaded chat was not unloaded either: the gate runs before the unload.
    expect(ctx.sessions.get(open)).toBeDefined()
    expect(ctx.agents.get(open)).toBeDefined()
    expect(await listedSessionIds()).toEqual(expect.arrayContaining([open, stored]))
    expect(await accountedSessionIds()).toContain(open)
    expect(host.frames).toEqual([])
    host.stop()
  })

  it('unloads an idle archived chat, erases its directory, and drops it from every list', async () => {
    const { api, ctx, loadedChat, chatDir, watchHost, listedSessionIds, accountedSessionIds } = await harness()
    const gone = await loadedChat('session-gone')
    const kept = await loadedChat('session-kept')
    const goneDir = chatDir(gone)
    expectOk(await api.workspace.archiveSession(request({ sessionId: kept })))
    expectOk(await api.workspace.archiveSession(request({ sessionId: gone })))
    expect(existsSync(join(goneDir, 'session.jsonl'))).toBe(true)
    const host = watchHost()

    expect(expectOk(await api.workspace.deleteSession(request({ sessionId: gone }))).archivedSessionIds)
      .toEqual([kept])
    expect(existsSync(goneDir)).toBe(false)
    // Only that chat's directory went: its neighbour and the project folder stay.
    expect(readdirSync(dirname(goneDir))).toEqual([chatDir(kept).split('/').at(-1)])
    expect(existsSync(join(chatDir(kept), 'session.jsonl'))).toBe(true)
    expect(ctx.sessions.get(gone)).toBeUndefined()
    expect(ctx.agents.get(gone)).toBeUndefined()
    expect(ctx.sessions.get(kept)).toBeDefined()

    const lists = expectOk(await api.workspace.list(request({})))
    expect(lists.archivedSessionIds).toEqual([kept])
    expect(await accountedSessionIds()).toEqual([kept])
    expect(await listedSessionIds()).toEqual([kept])

    // A connected client learns all three facts without asking again.
    await vi.waitFor(() => {
      expect(host.frames).toContainEqual({ type: 'host/archived-sessions-changed', archivedSessionIds: [kept] })
    })
    expect(host.frames.filter(frame => frame.type === 'host/session-removed'))
      .toEqual([{ type: 'host/session-removed', sessionId: gone }, { type: 'host/session-removed', sessionId: gone }])
    const changed = host.frames.filter(frame => frame.type === 'host/workspace-changed')
    expect(changed.at(-1)?.workspace.sessionIds).toEqual([kept])

    // Gone means gone: a second delete is refused, never repeated.
    expect((await api.workspace.deleteSession(request({ sessionId: gone }))).result)
      .toMatchObject({ ok: false, error: { code: 'session-not-archived' } })
    host.stop()
  })

  it('erases a stored chat that was never loaded and still tells clients it was removed', async () => {
    const { api, ctx, storedChat, chatDir, watchHost, listedSessionIds, accountedSessionIds } = await harness()
    const cold = await storedChat('session-cold')
    const child = await storedChat('session-cold-child', { parentSession: cold, origin: 'subagent' })
    const fork = await storedChat('session-cold-fork', { parentSession: cold })
    expectOk(await api.workspace.archiveSession(request({ sessionId: cold })))
    expect(await listedSessionIds()).toContain(cold)
    const host = watchHost()

    expect(expectOk(await api.workspace.deleteSession(request({ sessionId: cold }))).archivedSessionIds).toEqual([])
    expect(existsSync(chatDir(cold))).toBe(false)
    // The subagent's own directory goes with its parent; the fork is a separate chat.
    expect(existsSync(chatDir(child))).toBe(false)
    expect(existsSync(join(chatDir(fork), 'session.jsonl'))).toBe(true)
    expect((await ctx.sessionPersistence.list()).map(header => header.id)).toEqual([fork])
    expect(await listedSessionIds()).toEqual([fork])
    expect(await accountedSessionIds()).toEqual([fork])
    // No session was disposed, so this frame can only be the delete's own.
    await vi.waitFor(() => {
      expect(host.frames).toContainEqual({ type: 'host/session-removed', sessionId: cold })
    })
    host.stop()
  })

  it('refuses a chat that is running a turn and keeps it loaded, archived, and on disk', async () => {
    const { api, ctx, agents, loadedChat, chatDir, listedSessionIds } = await harness()
    const busy = await loadedChat('session-busy')
    expectOk(await api.workspace.archiveSession(request({ sessionId: busy })))
    agents.get(busy)!.status = 'running'

    const refused = await api.workspace.deleteSession(request({ sessionId: busy }))
    expect(refused.result).toMatchObject({ ok: false, error: { code: 'agent-busy' } })
    expect(refused.result.ok ? '' : refused.result.error.message).toContain('it is running a turn')
    expect(existsSync(join(chatDir(busy), 'session.jsonl'))).toBe(true)
    expect(ctx.sessions.get(busy)).toBeDefined()
    expect(ctx.agents.get(busy)).toBeDefined()
    expect(expectOk(await api.workspace.list(request({}))).archivedSessionIds).toEqual([busy])
    expect(await listedSessionIds()).toContain(busy)

    // Once the turn ends the same call goes through.
    agents.get(busy)!.status = 'idle'
    expectOk(await api.workspace.deleteSession(request({ sessionId: busy })))
    expect(existsSync(chatDir(busy))).toBe(false)
  })

  it('refuses a loaded chat it did not create, because it holds no handle to unload it', async () => {
    const { api, ctx, workspace, chatDir } = await harness()
    const foreign = SessionId('session-foreign')
    const session = ctx.sessions.create(foreign, { meta: { cwd: workspace.path } })
    appendLog(session, oneTurnLog())
    await ctx.sessions.flush(session)
    expectOk(await api.workspace.archiveSession(request({ sessionId: foreign })))

    const refused = await api.workspace.deleteSession(request({ sessionId: foreign }))
    expect(refused.result).toMatchObject({ ok: false, error: { code: 'agent-busy' } })
    expect(refused.result.ok ? '' : refused.result.error.message).toContain('this host cannot unload')
    expect(existsSync(join(chatDir(foreign), 'session.jsonl'))).toBe(true)
    expect(ctx.sessions.get(foreign)).toBe(session)
    expect(expectOk(await api.workspace.list(request({}))).archivedSessionIds).toEqual([foreign])
  })
})
