/**
 * The Director inside the app: hears every chat stop through the bridge feed,
 * reads chats through comm, asks its model through the app's own model route,
 * posts to and delivers through the Studio, and serves the routes the Studio
 * card, the settings panel and `idealize director` use.
 * @module @idealize/comm/director/host
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@idealize/host-bridge'
import type {} from '@idealize/studio'
import type { IdealizeComm } from '../service.ts'
import { STEP_KINDS, STEP_KIND_LABELS, type Lesson, type StepKind } from './decide.ts'
import { Director, type Answer } from './director.ts'
import { DirectorStore, directorStorePath, sentToday, type DirectorSettings, type DirectorState, type Proposal } from './store.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A Director proposal opened or settled; Telegram sends or rewrites its message.
     * @mode emit
     * @param proposal - the proposal as it now stands.
     */
    'idealize/director-proposal'(proposal: Proposal): void
  }
}

/** Steps the Director never proposes, whatever it learns: the person's own calls. */
export const ALWAYS_YOURS = [
  'Deploying, publishing, releasing or launching',
  'Pushing, merging or tagging',
  'Deleting or wiping anything',
  'Spending money, keys and passwords',
  'Sending anything outside IDEalize',
] as const

const MODEL_TIMEOUT_MS = 60_000

/** What the routes and the commands serve: the state with the log trimmed. */
export function directorView(state: DirectorState, now: Date): Record<string, unknown> {
  return {
    settings: state.settings,
    proposals: state.proposals.filter(p => p.status === 'open'),
    // What became of each answered proposal, by its Studio row, so the row says so after a reload.
    settled: Object.fromEntries(state.proposals.flatMap(p => p.status !== 'open' && p.eventId !== undefined ? [[p.eventId, p.status]] : [])),
    kinds: STEP_KINDS.filter(kind => kind !== 'other').map(kind => ({ kind, label: STEP_KIND_LABELS[kind], on: state.settings.kinds[kind], ...state.kinds[kind] })),
    lessons: state.lessons,
    alwaysYours: ALWAYS_YOURS,
    sentToday: sentToday(state.log, now),
    log: state.log.slice(-30),
  }
}

/**
 * Run one `idealize director` action.
 * @param director - the running Director.
 * @param store - its store.
 * @param action - status, look, on, off, lessons, send, skip, change, forget.
 * @param id - the proposal or rule id the action names.
 * @param text - the words for change.
 * @param scope - chat, project or everywhere, for change.
 * @returns the text to print, or an error.
 */
export async function directorCommand(
  director: Director,
  store: DirectorStore,
  action: string,
  id?: string,
  text?: string,
  scope?: string,
): Promise<{ ok: true; info: string } | { ok: false; error: string }> {
  const state = await store.read()
  switch (action) {
    case 'status': {
      const open = state.proposals.filter(p => p.status === 'open')
      const lines = [
        `Director: ${state.settings.mode === 'off' ? 'off' : 'learning (proposes, you approve)'}; ${String(sentToday(state.log, new Date()))} of ${String(state.settings.dailyLimit)} sends today.`,
        ...open.map(p => `Open ${p.id}: ${p.name} — I'd send "${p.message}"`),
        ...STEP_KINDS.filter(kind => kind !== 'other').map(kind => `${state.settings.kinds[kind] ? 'on ' : 'off'} ${STEP_KIND_LABELS[kind]}: ${String(state.kinds[kind].run)} approved in a row`),
      ]
      return { ok: true, info: lines.join('\n') }
    }
    case 'on':
    case 'off':
      await store.update((draft) => { draft.settings.mode = action === 'on' ? 'learning' : 'off' })
      if (action === 'off') director.dispose()
      return { ok: true, info: action === 'on' ? 'Director on: it proposes replies and you approve them.' : 'Director off.' }
    case 'look': {
      const judged = await director.look()
      return { ok: true, info: `Looked at every open chat; judged ${String(judged)}.` }
    }
    case 'lessons':
      return {
        ok: true,
        info: state.lessons.length === 0
          ? '(no rules yet)'
          : state.lessons.map(l => `${l.id} [${l.scope}${l.paused === true ? ', paused' : ''}] ${l.words}${l.meaning === '' ? '' : ` (${l.meaning})`}`).join('\n'),
      }
    case 'forget': {
      if (id === undefined) return { ok: false, error: 'name the rule: idealize director forget <id>' }
      const gone = await store.update((draft) => {
        const before = draft.lessons.length
        draft.lessons = draft.lessons.filter(l => l.id !== id)
        return before !== draft.lessons.length
      })
      return gone ? { ok: true, info: `Forgot rule ${id}.` } : { ok: false, error: `no rule ${id}` }
    }
    case 'send':
    case 'skip':
    case 'change': {
      const open = state.proposals.filter(p => p.status === 'open')
      const target = id ?? (open.length === 1 ? open[0]?.id : undefined)
      if (target === undefined) return { ok: false, error: open.length === 0 ? 'no proposal is open' : 'name the proposal id' }
      const answer: Answer = action === 'send'
        ? { action: 'send' }
        : action === 'skip'
          ? { action: 'skip' }
          : { action: 'change', text: text ?? '', ...isScope(scope) ? { scope } : {} }
      const result = await director.answer(target, answer)
      if (!result.ok) return result
      return { ok: true, info: action === 'skip' ? `Skipped; ${result.proposal.name} is left for you.` : `Sent ${result.proposal.name}.` }
    }
    default:
      return { ok: false, error: `unknown director action '${action}': use status, look, on, off, lessons, send, change, skip or forget` }
  }
}

/** The app's OpenRouter routes, in the order the Director prefers them: the person's own key, then the IDEalize gateway. */
const OPENROUTER_ROUTES = ['openrouter', 'gateway-openrouter'] as const

/**
 * The route the Director's model goes out on. A bare OpenRouter id
 * (`vendor/model`) takes the first OpenRouter route the app has, the person's
 * key before the IDEalize gateway; `provider:model` names its route. With no
 * such route live, the app's default chat model answers.
 * @param model - the model setting.
 * @param routes - the provider routes registered now.
 * @param fallback - the app's default chat model.
 * @returns the provider and model, or undefined when nothing can answer.
 */
export function directorRoute(
  model: string,
  routes: readonly string[],
  fallback: { provider: string; model: string } | undefined,
): { provider: string; model: string } | undefined {
  const slash = model.indexOf('/')
  const colon = model.indexOf(':')
  if (colon > 0 && (slash < 0 || colon < slash)) {
    const provider = model.slice(0, colon)
    if (routes.includes(provider)) return { provider, model: model.slice(colon + 1) }
  } else {
    const provider = OPENROUTER_ROUTES.find(route => routes.includes(route))
    if (provider !== undefined) return { provider, model }
  }
  return fallback !== undefined && routes.includes(fallback.provider) ? fallback : undefined
}

function isScope(value: unknown): value is Lesson['scope'] {
  return value === 'chat' || value === 'project' || value === 'everywhere'
}

/**
 * Merge a settings patch from the panel, keeping only fields that parse.
 * @param settings - the stored settings, changed in place.
 * @param patch - the panel's body.
 */
export function applySettingsPatch(settings: DirectorSettings, patch: Record<string, unknown>): void {
  if (patch.mode === 'off' || patch.mode === 'learning') settings.mode = patch.mode
  if (patch.projects === 'all' || (Array.isArray(patch.projects) && patch.projects.every(p => typeof p === 'string'))) settings.projects = patch.projects
  if (typeof patch.quietMinutes === 'number' && patch.quietMinutes >= 1 && patch.quietMinutes <= 60) settings.quietMinutes = Math.round(patch.quietMinutes)
  if (typeof patch.dailyLimit === 'number' && patch.dailyLimit >= 0 && patch.dailyLimit <= 200) settings.dailyLimit = Math.round(patch.dailyLimit)
  if (typeof patch.model === 'string' && /^[\w.-]+\/[\w.:-]+$/.test(patch.model)) settings.model = patch.model
  if (typeof patch.kinds === 'object' && patch.kinds !== null) {
    for (const [kind, on] of Object.entries(patch.kinds as Record<string, unknown>)) {
      if ((STEP_KINDS as readonly string[]).includes(kind) && typeof on === 'boolean') settings.kinds[kind as StepKind] = on
    }
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function loopbackOnly(req: IncomingMessage, res: ServerResponse, mutating: boolean): boolean {
  const hostname = (req.headers.host ?? '').replace(/:\d+$/, '')
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') {
    res.writeHead(403, { 'content-type': 'text/plain' }).end('loopback only')
    return true
  }
  if (mutating && req.headers['x-idealize-auth'] !== '1') {
    res.writeHead(403, { 'content-type': 'text/plain' }).end('missing x-idealize-auth header')
    return true
  }
  // A chat's shell carries its key: chats answer and change the Director through `idealize director`, where comm checks who is asking.
  if (mutating && req.headers['x-idealize-key'] !== undefined) {
    res.writeHead(403, { 'content-type': 'text/plain' }).end('chats use idealize director')
    return true
  }
  return false
}

/**
 * Start the Director in the app.
 * @param ctx - comm's context.
 * @param comm - the comm service.
 * @param dshHome - the app's data folder.
 */
export function installDirector(ctx: Context, comm: IdealizeComm, dshHome: string): void {
  const store = new DirectorStore(directorStorePath(dshHome))
  ctx.inject(['idealizeStudio', 'idealizeBridge'], (dirCtx) => {
    const studio = dirCtx.idealizeStudio
    const director = new Director(store, {
      view: chatId => comm.stopView(chatId),
      chats: async () => (await comm.roster()).filter(entry => entry.live !== undefined).map(entry => entry.id),
      powell: async () => (await comm.roster()).find(entry => entry.role === 'studio-agent')?.id,
      ask: async (model, system, prompt) => {
        const probe = dirCtx as unknown as { get(name: string): unknown }
        const llm = probe.get('llm') as Context['llm'] | undefined
        if (llm === undefined) throw new Error('no model route')
        const defaults = probe.get('agentDefaultModel') as { currentSelection?: () => { provider: string; model: string } } | undefined
        const route = directorRoute(model, llm.listProviders().map(entry => entry.id), defaults?.currentSelection?.())
        if (route === undefined) throw new Error(`no route answers ${model}`)
        const { provider, model: id } = route
        const assembler = new BlockAssembler()
        for await (const chunk of llm.stream({
          provider,
          model: id,
          messages: [createUserMessage({
            content: [{ type: 'text', text: prompt }],
            source: { kind: 'plugin', plugin: 'idealize-comm', form: 'notice', summary: 'Director' },
          })],
          system,
          maxTokens: 400,
          signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
        })) assembler.push(chunk)
        // A refused call ends the stream with an error and no text: say so, or the stop reads as unreadable.
        const finish = assembler.finish
        if (finish.kind === 'error' || finish.kind === 'aborted') throw new Error(`${provider}/${id}: ${finish.failure.message}`)
        return assembler.blocks()
          .flatMap(block => block.type === 'text' ? [block.text] : [])
          .join('\n')
      },
      record: async (input) => {
        const result = await studio.record(input)
        return result.event.id
      },
      deliver: async ({ project, target, body, messageId }) => {
        await studio.deliver({ project, author: 'user', kind: 'message', body, messageId, target })
      },
      changed: (proposal) => { dirCtx.emit('idealize/director-proposal', proposal) },
      now: () => new Date(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>) },
      warn: (message) => { dirCtx.logger.warn(message) },
    })
    dirCtx.effect(() => {
      comm.setDirector((action, id, text, scope) => directorCommand(director, store, action, id, text, scope))
      return () => {
        comm.setDirector(undefined)
        director.dispose()
      }
    }, 'idealize-comm: director')

    // Every chat stop, Terminal and ordinary chats alike, arrives as `agent-finished`.
    dirCtx.effect(() => dirCtx.idealizeBridge.buffer.subscribe((event) => {
      if (event.kind !== 'agent-finished' || event.sessionId === undefined || event.quiet === true) return
      director.stopped(event.sessionId).catch((error: unknown) => { dirCtx.logger.warn(`director: ${String(error)}`) })
    }), 'idealize-comm: director stops')

    dirCtx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'exact',
        path: '/idealize/director',
        handler: async (req, res) => {
          const method = req.method ?? 'GET'
          if (loopbackOnly(req, res, method !== 'GET')) return
          if (method === 'POST') {
            const body = await readBody(req)
            await store.update((draft) => { applySettingsPatch(draft.settings, body) })
            if ((await store.read()).settings.mode === 'off') director.dispose()
          } else if (method !== 'GET') {
            res.writeHead(405, { allow: 'GET, POST' }).end()
            return
          }
          sendJson(res, 200, directorView(await store.read(), new Date()))
        },
      }), 'idealize-comm: /idealize/director')
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'exact',
        path: '/idealize/director/action',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' }).end()
            return
          }
          if (loopbackOnly(req, res, true)) return
          const body = await readBody(req)
          const str = (key: string): string | undefined => typeof body[key] === 'string' ? body[key] : undefined
          const result = await directorCommand(director, store, str('action') ?? '', str('id'), str('text'), str('scope'))
          sendJson(res, result.ok ? 200 : 409, { ...result, ...directorView(await store.read(), new Date()) })
        },
      }), 'idealize-comm: /idealize/director/action')
    })
  })
}
