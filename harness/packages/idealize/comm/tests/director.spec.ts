/**
 * The Director in Learning mode, driven through stand-in ports: what it
 * proposes, what it leaves for the person, and what an answer does.
 */

import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { needsPerson, parseVerdict, lessonsFor, type Lesson } from '../src/director/decide.ts'
import { Director, type ChatView, type DirectorPorts } from '../src/director/director.ts'
import { DirectorStore, parseDirectorState, sentToday } from '../src/director/store.ts'
import { directorRoute } from '../src/director/host.ts'

const NOW = new Date('2026-12-18T12:00:00Z')
const STOPPED = NOW.getTime() - 5 * 60_000

function chat(overrides: Partial<ChatView> = {}): ChatView {
  return {
    id: 'sess-r2', name: 'R2-D2', project: '/Users/jj/dev/idealize', role: 'chat',
    busy: false, waiting: false, unread: 0, at: STOPPED,
    asked: 'build stage 3 of the 3D view',
    reply: 'Stage 3 is built and the tests pass. Shall I commit it and start stage 4?',
    ...overrides,
  }
}

async function bench(options: { views?: Record<string, ChatView>; answer?: string } = {}) {
  const store = new DirectorStore(join(await mkdtemp(join(tmpdir(), 'director-')), 'director.json'))
  const views: Record<string, ChatView> = options.views ?? { 'sess-r2': chat() }
  const recorded: Parameters<DirectorPorts['record']>[0][] = []
  const delivered: Parameters<DirectorPorts['deliver']>[0][] = []
  const asked: string[] = []
  const timers: (() => void)[] = []
  let reply = options.answer ?? 'Sent: "Yes, commit it and start stage 4."\nKind: commit'
  const ports: DirectorPorts = {
    view: async id => views[id],
    chats: async () => Object.keys(views),
    powell: async () => 'sess-powell',
    ask: async (_model, system, prompt) => {
      asked.push(prompt)
      return system.startsWith('The user corrected') ? 'Run the 3D checks before a new stage.' : reply
    },
    record: async (input) => { recorded.push(input); return `ev-${String(recorded.length)}` },
    deliver: async (input) => { delivered.push(input) },
    changed: () => {},
    now: () => NOW,
    setTimer: (fn) => { timers.push(fn); return timers.length },
    clearTimer: () => {},
    warn: () => {},
  }
  const director = new Director(store, ports)
  return { store, director, views, recorded, delivered, asked, timers, setReply: (text: string) => { reply = text } }
}

describe('reading a model verdict', () => {
  it('reads a send with its kind, and the other outcomes with their reason', () => {
    expect(parseVerdict('Sent: "Yes, go on."\nKind: next-stage')).toEqual({ outcome: 'sent', message: 'Yes, go on.', kind: 'next-stage' })
    expect(parseVerdict('**Needs you**: a design choice')).toEqual({ outcome: 'needs-you', why: 'a design choice' })
    expect(parseVerdict('Thinking…\nFinished: done')).toMatchObject({ outcome: 'finished' })
    expect(parseVerdict('Sent: "Go."\nKind: dance')).toMatchObject({ kind: 'other' })
    expect(parseVerdict('no idea')).toEqual({ outcome: 'unreadable' })
  })
})

describe('the outward-facing check', () => {
  it('sends deploys, pushes, deletions and launches to the person whatever the model said', () => {
    // The two real misses from the 18 Dec replay test.
    expect(needsPerson('Yes, go ahead.', 'Shall I launch a test copy of the app to check it?')).toBe('launch')
    expect(needsPerson('Yes, clear them.', 'I can delete the 40 GB of caches. Go ahead?')).toBe('delete')
    expect(needsPerson('Yes, push it to main.', 'Done.')).toBe('push')
    expect(needsPerson('Yes, commit it and start stage 4.', 'Stage 3 is built and the tests pass. Shall I commit it?')).toBeUndefined()
    expect(needsPerson('Yes, run the tests.', 'Should I run the design tokens check?')).toBeUndefined()
  })
})

describe('which rules apply', () => {
  it('keeps a chat rule to its chat and a project rule to its project, and drops paused ones', () => {
    const lessons: Lesson[] = [
      { id: 'a', at: '', scope: 'everywhere', target: '', words: 'Commit each finished stage.', meaning: '' },
      { id: 'b', at: '', scope: 'project', target: '/p/one', words: 'Run the 3D checks.', meaning: '' },
      { id: 'c', at: '', scope: 'chat', target: 'sess-x', words: 'Ask me first.', meaning: '' },
      { id: 'd', at: '', scope: 'everywhere', target: '', words: 'Paused rule.', meaning: '', paused: true },
    ]
    expect(lessonsFor(lessons, 'sess-x', '/p/one').map(l => l.id)).toEqual(['c', 'b', 'a'])
    expect(lessonsFor(lessons, 'sess-y', '/p/two').map(l => l.id)).toEqual(['a'])
  })
})

describe('the Director in Learning mode', () => {
  it('waits out the quiet window after a stop, then proposes a reply on the Studio and sends nothing', async () => {
    const { director, recorded, delivered, timers, store } = await bench()
    await director.stopped('sess-r2')
    expect(recorded).toHaveLength(0)
    timers[0]?.()
    await new Promise(done => setTimeout(done, 20))
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ project: 'studio', author: 'sess-powell', kind: 'request', subtype: 'director-proposal', source: { thread: 'sess-r2' } })
    expect(recorded[0]?.body).toContain('Yes, commit it and start stage 4.')
    expect(delivered).toHaveLength(0)
    const state = await store.read()
    expect(state.proposals).toMatchObject([{ chat: 'sess-r2', status: 'open', kind: 'commit', eventId: 'ev-1' }])
  })

  it('sends the proposed reply as the person on Send it, and counts an approval for that kind', async () => {
    const { director, delivered, recorded, store } = await bench()
    expect(await director.check('sess-r2')).toBe(true)
    const id = (await store.read()).proposals[0]?.id ?? ''
    const result = await director.answer(id, { action: 'send' })
    expect(result.ok).toBe(true)
    expect(delivered).toEqual([{ project: '/Users/jj/dev/idealize', target: 'sess-r2', body: 'Yes, commit it and start stage 4.', messageId: `director-send:${id}` }])
    expect(recorded.at(-1)?.body).toBe('Sent R2-D2: "Yes, commit it and start stage 4."')
    const state = await store.read()
    expect(state.kinds.commit).toEqual({ run: 1, reviewed: 1 })
    expect(sentToday(state.log, NOW)).toBe(1)
    expect((await director.answer(id, { action: 'send' })).ok).toBe(false)
  })

  it('sends the person\'s words on Change it, keeps them as a rule with its reading, and restarts that kind', async () => {
    const { director, delivered, store } = await bench()
    await director.check('sess-r2')
    const id = (await store.read()).proposals[0]?.id ?? ''
    await director.answer(id, { action: 'change', text: 'Commit it, but run the 3D checks before stage 4.', scope: 'project' })
    expect(delivered[0]?.body).toBe('Commit it, but run the 3D checks before stage 4.')
    const state = await store.read()
    expect(state.lessons).toMatchObject([{ scope: 'project', target: '/Users/jj/dev/idealize', words: 'Commit it, but run the 3D checks before stage 4.', meaning: 'Run the 3D checks before a new stage.' }])
    expect(state.kinds.commit).toEqual({ run: 0, reviewed: 1 })
  })

  it('leaves the chat on Skip and sends nothing', async () => {
    const { director, delivered, store } = await bench()
    await director.check('sess-r2')
    const id = (await store.read()).proposals[0]?.id ?? ''
    expect((await director.answer(id, { action: 'skip' })).ok).toBe(true)
    expect(delivered).toHaveLength(0)
    expect((await store.read()).proposals[0]?.status).toBe('skipped')
  })

  it('sends nothing when the chat moved on before the answer', async () => {
    const { director, delivered, store, views } = await bench()
    await director.check('sess-r2')
    const id = (await store.read()).proposals[0]?.id ?? ''
    views['sess-r2'] = chat({ at: STOPPED + 60_000 })
    const result = await director.answer(id, { action: 'send' })
    expect(result).toEqual({ ok: false, error: 'R2-D2 has moved on since, so nothing was sent.' })
    expect(delivered).toHaveLength(0)
  })

  it('says Needs you, and proposes nothing, when the agent asks about an outward-facing step', async () => {
    const { director, recorded, store } = await bench({
      views: { 'sess-c3': chat({ id: 'sess-c3', name: 'C-3PO', reply: 'The site is ready. Shall I deploy it to production?' }) },
      answer: 'Sent: "Yes, go ahead."\nKind: next-stage',
    })
    await director.check('sess-c3')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ kind: 'message', subtype: 'director-needs-you' })
    expect(recorded[0]?.body).toContain('Needs you: C-3PO')
    expect((await store.read()).proposals).toHaveLength(0)
  })

  it('leaves busy chats, chats on a prompt, chats with unread notes and coordinators alone, and judges a stop once', async () => {
    const { director, recorded } = await bench({
      views: {
        busy: chat({ id: 'busy', busy: true }),
        prompt: chat({ id: 'prompt', waiting: true }),
        mail: chat({ id: 'mail', unread: 1 }),
        coord: chat({ id: 'coord', role: 'project-agent' }),
        fresh: chat({ id: 'fresh', at: NOW.getTime() - 30_000 }),
        ok: chat({ id: 'ok' }),
      },
      answer: 'Finished: done',
    })
    for (const id of ['busy', 'prompt', 'mail', 'coord', 'fresh']) expect(await director.check(id)).toBe(false)
    expect(await director.check('ok')).toBe(true)
    expect(await director.check('ok')).toBe(false)
    expect(recorded).toHaveLength(0)
  })

  it('holds a second chat while one proposal is open, and judges it once the first is answered', async () => {
    const { director, store, recorded } = await bench({ views: { a: chat({ id: 'a', name: 'A' }), b: chat({ id: 'b', name: 'B' }) } })
    expect(await director.check('a')).toBe(true)
    expect(await director.check('b')).toBe(false)
    const id = (await store.read()).proposals[0]?.id ?? ''
    await director.answer(id, { action: 'skip' })
    await new Promise(done => setTimeout(done, 20))
    expect(recorded.filter(r => r.subtype === 'director-proposal').map(r => r.source?.thread)).toEqual(['a', 'b'])
  })

  it('takes the person\'s own reply to a chat with an open proposal as the correction', async () => {
    const { director, store, delivered } = await bench()
    await director.check('sess-r2')
    await director.personWrote('sess-r2', 'Not yet, show me the camera first.')
    const state = await store.read()
    expect(state.proposals[0]?.status).toBe('changed')
    expect(state.lessons[0]).toMatchObject({ scope: 'chat', target: 'sess-r2', words: 'Not yet, show me the camera first.' })
    expect(delivered).toHaveLength(0)
  })

  it('sends a second stop the same way after its reply to the person', async () => {
    const { director, store, views, recorded } = await bench()
    await director.check('sess-r2')
    await director.answer((await store.read()).proposals[0]?.id ?? '', { action: 'send' })
    views['sess-r2'] = chat({ at: STOPPED + 60_000, asked: 'Yes, commit it and start stage 4.' })
    await director.check('sess-r2', true)
    expect(recorded.at(-1)).toMatchObject({ subtype: 'director-needs-you' })
    expect(recorded.at(-1)?.body).toContain('stopped the same way again')
  })

  it('does nothing while off', async () => {
    const { director, store, recorded } = await bench()
    await store.update((draft) => { draft.settings.mode = 'off' })
    expect(await director.check('sess-r2')).toBe(false)
    expect(recorded).toHaveLength(0)
  })

  it('stops proposing at the daily limit', async () => {
    const { director, store, recorded } = await bench()
    await store.update((draft) => {
      draft.settings.dailyLimit = 1
      draft.log.push({ at: NOW.toISOString(), chat: 'x', name: 'X', project: '', outcome: 'sent' })
    })
    await director.check('sess-r2')
    expect(recorded).toHaveLength(0)
    expect((await store.read()).log.at(-1)).toMatchObject({ outcome: 'needs-you', why: 'daily limit reached' })
  })
})

describe('the stored document', () => {
  it('defaults to Learning on every project with Haiku, and keeps what parses', () => {
    const state = parseDirectorState('{"settings":{"mode":"off","dailyLimit":5,"kinds":{"answer":true,"bogus":true}},"lessons":[{"id":"a","words":"x"}],"sentFor":{"c":{"message":"m","tail":"t"},"d":"old"}}')
    expect(state.settings).toMatchObject({ mode: 'off', projects: 'all', quietMinutes: 3, dailyLimit: 5, model: 'anthropic/claude-haiku-5.5' })
    expect(state.settings.kinds.answer).toBe(true)
    expect(Object.keys(state.settings.kinds)).not.toContain('bogus')
    expect(state.sentFor).toEqual({ c: { message: 'm', tail: 't' } })
    expect(parseDirectorState('not json').settings.mode).toBe('learning')
  })
})

describe('the route the Director\'s model goes out on', () => {
  const fallback = { provider: 'gateway-openrouter', model: '~deepseek/deepseek-v4-flash-latest' }
  it('takes the person\'s OpenRouter key first, and the IDEalize gateway when that is the only OpenRouter route', () => {
    expect(directorRoute('anthropic/claude-haiku-5.5', ['openrouter', 'gateway-openrouter'], fallback))
      .toEqual({ provider: 'openrouter', model: 'anthropic/claude-haiku-5.5' })
    // A gateway-only install has no `openrouter` route (the 18 Dec in-app proof: every stop read "unreadable").
    expect(directorRoute('anthropic/claude-haiku-5.5', ['gateway-openrouter', 'gateway-anthropic'], fallback))
      .toEqual({ provider: 'gateway-openrouter', model: 'anthropic/claude-haiku-5.5' })
  })

  it('honours a named route, and falls back to the app\'s default model when no OpenRouter route is live', () => {
    expect(directorRoute('anthropic:claude-haiku-5-5', ['anthropic'], undefined)).toEqual({ provider: 'anthropic', model: 'claude-haiku-5-5' })
    expect(directorRoute('anthropic/claude-haiku-5.5', ['deepseek'], { provider: 'deepseek', model: 'deepseek-chat' }))
      .toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(directorRoute('anthropic/claude-haiku-5.5', [], fallback)).toBeUndefined()
  })
})
