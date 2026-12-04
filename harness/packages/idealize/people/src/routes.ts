/**
 * The People tab's loopback routes, all under `/idealize/people`. The launch
 * gate admits the app's own windows to them and no chat's shell, which is what
 * keeps a note someone sent out of every agent's reach.
 *
 * - `GET /idealize/people` — the overview: sign-in state, own profile, directory.
 * - `GET /idealize/people/status` — the rail's unread count, read from memory.
 * - `POST /idealize/people/code` `{email}` — email a sign-in code.
 * - `POST /idealize/people/verify` `{email, code}` — sign in.
 * - `POST /idealize/people/signout` — sign out.
 * - `POST /idealize/people/profile` `{name?, avatar?}` — save the profile; `avatar` is base64 JPEG.
 * - `GET /idealize/people/avatar?id=` — a person's picture.
 * - `GET /idealize/people/thread?with=` — the notes with one person.
 * - `POST /idealize/people/send` `{to, body}` — send a note.
 * - `POST /idealize/people/send-file?to=&name=&body=` — send a file; the request body is its bytes.
 * - `POST /idealize/people/save` `{note}` — save a note's file to the Downloads folder.
 * - `POST /idealize/people/read` `{from}` — mark a person's notes read.
 * - `POST /idealize/people/invite` `{email}` — email a colleague an invitation to join.
 * - `POST /idealize/people/block` `{id, blocked}` — refuse or accept a person's notes.
 *
 * Mutations carry the `x-idealize-auth: 1` header.
 * @module @idealize/people/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { PeopleApiError } from './api.ts'
import { FILE_BYTES_LIMIT, type PeopleRuntime } from './runtime.ts'

/** The route prefix. */
export const PEOPLE_PATH = '/idealize/people'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

type Body = Record<string, unknown>
type Answer = { json: unknown } | { jpeg: Uint8Array<ArrayBuffer> }

interface Route {
  path: string
  method: 'GET' | 'POST'
  /** The POST body is the file's bytes and the fields ride the query. */
  raw?: true
  /**
   * @param body - the JSON body of a POST, or the query of a GET or a raw POST.
   * @param bytes - the body of a raw POST.
   * @returns what to answer with.
   */
  run(body: Body, bytes: Uint8Array<ArrayBuffer>): Promise<Answer>
}

const text = (value: unknown): string => typeof value === 'string' ? value : ''
const done: Answer = { json: { ok: true } }

/**
 * The routes over a runtime.
 * @param runtime - what the routes perform.
 * @returns every route under {@link PEOPLE_PATH}.
 */
export function peopleRoutes(runtime: PeopleRuntime): Route[] {
  return [
    { path: PEOPLE_PATH, method: 'GET', run: async () => ({ json: await runtime.overview() }) },
    { path: `${PEOPLE_PATH}/status`, method: 'GET', run: async () => ({ json: await runtime.status() }) },
    { path: `${PEOPLE_PATH}/code`, method: 'POST', run: async (body) => { await runtime.requestCode(text(body.email)); return done } },
    { path: `${PEOPLE_PATH}/verify`, method: 'POST', run: async (body) => { await runtime.verify(text(body.email), text(body.code)); return done } },
    { path: `${PEOPLE_PATH}/signout`, method: 'POST', run: async () => { await runtime.signOut(); return done } },
    {
      path: `${PEOPLE_PATH}/profile`,
      method: 'POST',
      run: async body => ({
        json: await runtime.saveProfile({
          ...typeof body.name === 'string' ? { name: body.name } : {},
          ...typeof body.avatar === 'string' ? { avatar: new Uint8Array(Buffer.from(body.avatar, 'base64')) } : {},
        }),
      }),
    },
    { path: `${PEOPLE_PATH}/avatar`, method: 'GET', run: async body => ({ jpeg: await runtime.avatar(text(body.id)) }) },
    { path: `${PEOPLE_PATH}/thread`, method: 'GET', run: async body => ({ json: { notes: await runtime.thread(text(body.with)) } }) },
    { path: `${PEOPLE_PATH}/send`, method: 'POST', run: async body => ({ json: await runtime.send(text(body.to), text(body.body)) }) },
    {
      path: `${PEOPLE_PATH}/send-file`,
      method: 'POST',
      raw: true,
      run: async (body, bytes) => ({ json: await runtime.sendFile(text(body.to), text(body.name), bytes, text(body.body)) }),
    },
    { path: `${PEOPLE_PATH}/save`, method: 'POST', run: async body => ({ json: await runtime.saveFile(text(body.note)) }) },
    { path: `${PEOPLE_PATH}/read`, method: 'POST', run: async (body) => { await runtime.markRead(text(body.from)); return done } },
    { path: `${PEOPLE_PATH}/invite`, method: 'POST', run: async body => ({ json: await runtime.invite(text(body.email)) }) },
    { path: `${PEOPLE_PATH}/block`, method: 'POST', run: async (body) => { await runtime.setBlocked(text(body.id), body.blocked === true); return done } },
  ]
}

async function bodyOf(req: IncomingMessage): Promise<Body> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed as Body : {}
  } catch {
    // A body that is not JSON carries no fields; the runtime refuses the missing ones.
    return {}
  }
}

/** A raw body's bytes, or undefined once it passes the file limit. */
async function bytesOf(req: IncomingMessage): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).byteLength
    if (size > FILE_BYTES_LIMIT) return undefined
    chunks.push(chunk as Buffer)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

/**
 * Answer one request to a route.
 * @param route - the route the path matched.
 * @param req - the request.
 * @param res - the response.
 */
export async function serve(route: Route, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== route.method) {
    sendJson(res, 405, { error: `use ${route.method}` })
    return
  }
  if (!LOOPBACK_HOSTS.has(String(req.headers.host).replace(/:\d+$/, ''))) {
    sendJson(res, 403, { error: 'loopback only' })
    return
  }
  if (route.method === 'POST' && req.headers['x-idealize-auth'] !== '1') {
    sendJson(res, 403, { error: 'missing x-idealize-auth header' })
    return
  }
  try {
    const bytes = route.raw === true ? await bytesOf(req) : new Uint8Array(0)
    if (bytes === undefined) {
      sendJson(res, 413, { error: 'A file can be up to 20 MB.' })
      return
    }
    const body = route.method === 'GET' || route.raw === true
      ? Object.fromEntries(new URL(String(req.url), 'http://x').searchParams)
      : await bodyOf(req)
    const answer = await route.run(body, bytes)
    if ('jpeg' in answer) {
      // The address carries the picture's version, so a new picture has a new address.
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable' }).end(Buffer.from(answer.jpeg))
      return
    }
    sendJson(res, 200, answer.json)
  } catch (error) {
    if (!(error instanceof PeopleApiError)) throw error
    sendJson(res, error.status === 0 ? 502 : error.status, { error: error.message })
  }
}

/**
 * Mount the routes once a web server is composed.
 * @param ctx - the plugin context.
 * @param runtime - what the routes perform.
 */
export function installPeopleRoutes(ctx: Context, runtime: PeopleRuntime): void {
  ctx.inject(['webServer'], (webCtx) => {
    for (const route of peopleRoutes(runtime)) {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'exact',
        path: route.path,
        handler: (req, res) => serve(route, req, res),
      }), `idealize-people: ${route.path}`)
    }
  })
}
