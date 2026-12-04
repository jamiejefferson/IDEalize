/**
 * An in-memory People service behind a `fetch`: the sign-in code function,
 * the Auth verify, refresh and logout calls, the three tables with the rules
 * the real service enforces (own profile only, unique names, sender and
 * recipient read a note, a block refuses a note), and picture storage.
 */

type Row = Record<string, unknown>

/** A failure to answer the next matching call with. */
export interface Failure {
  path: RegExp
  status: number
  body?: unknown
  /** Answer with this text instead of JSON. */
  text?: string
}

/** The origin every test names. */
export const ORIGIN = 'https://people.test'
/** The publishable key every test names. */
export const KEY = 'test-publishable-key'

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status })

/**
 * Build a fake People service.
 * @param now - the clock notes are stamped with.
 * @returns the fetch to hand the client, the state behind it and helpers that act as other people.
 */
export function fakeService(now: () => number = () => Date.UTC(2026, 11, 2, 12)) {
  const state = {
    people: [] as Row[],
    notes: [] as Row[],
    blocks: [] as { blocker: string; blocked: string }[],
    avatars: new Map<string, Uint8Array>(),
    files: new Map<string, Uint8Array>(),
    invites: [] as { inviter: string; email: string }[],
    codes: new Map<string, string>(),
    access: new Map<string, string>(),
    refresh: new Map<string, string>(),
    emails: new Map<string, string>(),
    offline: false,
    failures: [] as Failure[],
    calls: [] as { method: string; path: string; apikey: string | undefined }[],
    expiresIn: 3600,
  }
  let issued = 0
  let stamped = 0

  /** A person's id for an address, stable per address. */
  const userFor = (email: string): string => {
    for (const [id, known] of state.emails) if (known === email) return id
    const id = `00000000-0000-4000-8000-${String(state.emails.size + 1).padStart(12, '0')}`
    state.emails.set(id, email)
    return id
  }
  const issue = (userId: string): Row => {
    issued += 1
    state.access.set(`access-${String(issued)}`, userId)
    state.refresh.set(`refresh-${String(issued)}`, userId)
    return {
      access_token: `access-${String(issued)}`,
      refresh_token: `refresh-${String(issued)}`,
      expires_in: state.expiresIn,
      user: { id: userId, email: state.emails.get(userId) },
    }
  }
  /** Put someone else in the directory. */
  const join = (email: string, name: string, avatarVersion = 0): string => {
    const id = userFor(email)
    state.people.push({ id, name, avatar_version: avatarVersion })
    return id
  }
  /** A note from someone else, as their own app would have stored it. */
  type Stored = { path: string; name: string; size: number }
  const noteFrom = (sender: string, recipient: string, body: string, viaAgent?: string, file?: Stored): Row => {
    stamped += 1
    const row: Row = {
      id: `10000000-0000-4000-8000-${String(stamped).padStart(12, '0')}`,
      sender,
      recipient,
      body,
      via_agent: viaAgent ?? null,
      created_at: new Date(now() + stamped * 1000).toISOString(),
      read_at: null,
      file_path: file?.path ?? null,
      file_name: file?.name ?? null,
      file_size: file?.size ?? null,
    }
    state.notes.push(row)
    return row
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = init?.method ?? 'GET'
    const headers = (init?.headers ?? {}) as Record<string, string>
    const path = `${url.pathname}${url.search}`
    state.calls.push({ method, path, apikey: headers.apikey })
    if (state.offline) throw new TypeError('fetch failed')
    const failure = state.failures.findIndex(candidate => candidate.path.test(path))
    if (failure !== -1) {
      const [hit] = state.failures.splice(failure, 1) as [Failure]
      return hit.text === undefined ? json(hit.status, hit.body ?? {}) : new Response(hit.text, { status: hit.status })
    }
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Row : {}
    const bearer = headers.authorization?.replace(/^Bearer /, '')
    const me = bearer === undefined ? undefined : state.access.get(bearer)
    const q = url.searchParams
    const eq = (field: string): string | undefined => q.get(field)?.replace(/^eq\./, '')

    if (url.pathname === '/functions/v1/people-request-code') {
      const email = String(body.email)
      if (!email.endsWith('@example.com')) return json(400, { error: 'IDEalize People is open to @example.com addresses.' })
      state.codes.set(email, '123456')
      userFor(email)
      return json(200, { ok: true })
    }
    if (url.pathname === '/auth/v1/verify') {
      const email = String(body.email)
      if (state.codes.get(email) !== body.token) return json(403, { error_code: 'otp_expired', msg: 'Token has expired or is invalid' })
      state.codes.delete(email)
      return json(200, issue(userFor(email)))
    }
    if (url.pathname === '/auth/v1/token') {
      const userId = state.refresh.get(String(body.refresh_token))
      if (userId === undefined) return json(400, { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' })
      state.refresh.delete(String(body.refresh_token))
      return json(200, issue(userId))
    }
    if (url.pathname.startsWith('/storage/v1/object/public/idealize-people/')) {
      const bytes = state.avatars.get(url.pathname.split('/').pop()!.replace(/\.jpg$/, ''))
      return bytes === undefined ? json(404, { error: 'not_found' }) : new Response(bytes as Uint8Array<ArrayBuffer>, { status: 200 })
    }
    if (me === undefined) return json(401, { message: 'JWT expired' })
    if (url.pathname === '/functions/v1/people-invite') {
      const email = String(body.email)
      if (!email.endsWith('@example.com')) return json(400, { error: 'IDEalize People is open to @example.com addresses.' })
      const joined = [...state.emails].some(([id, known]) => known === email && state.people.some(row => row.id === id))
      if (joined) return json(409, { error: 'That person is already in People.' })
      if (state.invites.some(invite => invite.email === email)) return json(429, { error: 'That person was invited in the last day.' })
      state.invites.push({ inviter: me, email })
      return json(200, { ok: true })
    }
    if (url.pathname === '/auth/v1/logout') {
      state.access.delete(bearer!)
      return new Response(null, { status: 204 })
    }
    const stored = /^\/storage\/v1\/object\/(authenticated\/)?idealize-people-files\/(.+)$/.exec(url.pathname)
    if (stored !== null) {
      const filePath = stored[2]!
      const [owner, recipient] = filePath.split('/')
      if (method === 'POST') {
        if (owner !== me) return json(400, { message: 'new row violates row-level security policy' })
        state.files.set(filePath, new Uint8Array(init?.body as Uint8Array))
        return json(200, { Key: `idealize-people-files/${filePath}` })
      }
      if (method === 'DELETE') {
        if (owner === me) state.files.delete(filePath)
        return json(200, { message: 'Successfully deleted' })
      }
      const bytes = owner === me || recipient === me ? state.files.get(filePath) : undefined
      return bytes === undefined ? json(404, { error: 'not_found' }) : new Response(bytes as Uint8Array<ArrayBuffer>, { status: 200 })
    }
    if (url.pathname.startsWith('/storage/v1/object/idealize-people/')) {
      const owner = url.pathname.split('/').pop()!.replace(/\.jpg$/, '')
      if (owner !== me) return json(400, { message: 'new row violates row-level security policy' })
      state.avatars.set(owner, new Uint8Array(init?.body as Uint8Array))
      return json(200, { Key: `idealize-people/${owner}.jpg` })
    }
    if (url.pathname === '/rest/v1/idealize_people') {
      if (method === 'GET') return json(200, [...state.people].sort((a, b) => String(a.name).localeCompare(String(b.name))))
      const taken = (name: unknown): boolean =>
        state.people.some(row => row.id !== me && String(row.name).trim().toLowerCase() === String(name).trim().toLowerCase())
      if (method === 'POST') {
        if (taken(body.name)) {
          return json(409, { code: '23505', message: 'duplicate key value violates unique constraint "idealize_people_name_key"' })
        }
        const row: Row = { id: me, name: body.name, avatar_version: 0 }
        state.people.push(row)
        return json(201, [row])
      }
      const row = state.people.find(candidate => candidate.id === eq('id') && candidate.id === me)
      if (row === undefined) return json(200, [])
      if (body.name !== undefined && taken(body.name)) return json(409, { code: '23505', message: 'duplicate key value' })
      Object.assign(row, body)
      return json(200, [row])
    }
    if (url.pathname === '/rest/v1/idealize_people_notes') {
      if (method === 'POST') {
        if (state.blocks.some(block => block.blocker === body.recipient && block.blocked === me)) {
          return json(400, { code: 'P0001', message: 'This person is not accepting notes from you.' })
        }
        const file = typeof body.file_path === 'string'
          ? { path: body.file_path, name: String(body.file_name), size: Number(body.file_size) }
          : undefined
        return json(201, [noteFrom(me, String(body.recipient), String(body.body), body.via_agent as string | undefined, file)])
      }
      const pair = /sender\.eq\.([^,]+),recipient\.eq\.([^)]+)\),and\(sender\.eq\.([^,]+),recipient\.eq\.([^)]+)\)/.exec(q.get('or') ?? '')
      let rows = state.notes.filter(row => row.sender === me || row.recipient === me)
      if (pair !== null) {
        const between = (row: Row, sender?: string, recipient?: string): boolean =>
          row.sender === sender && row.recipient === recipient
        rows = rows.filter(row => between(row, pair[1], pair[2]) || between(row, pair[3], pair[4]))
      }
      if (eq('id') !== undefined) rows = rows.filter(row => row.id === eq('id'))
      if (eq('recipient') !== undefined) rows = rows.filter(row => row.recipient === eq('recipient'))
      if (eq('sender') !== undefined) rows = rows.filter(row => row.sender === eq('sender'))
      if (q.get('read_at') === 'is.null') rows = rows.filter(row => row.read_at === null)
      if (method === 'PATCH') {
        for (const row of rows) if (row.recipient === me) row.read_at = body.read_at
        return new Response(null, { status: 204 })
      }
      rows = [...rows].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      if (q.get('order') === 'created_at.desc') rows.reverse()
      return json(200, rows.slice(0, Number(q.get('limit') ?? rows.length)))
    }
    if (url.pathname === '/rest/v1/idealize_people_blocks') {
      if (method === 'GET') return json(200, state.blocks.filter(block => block.blocker === me).map(block => ({ blocked: block.blocked })))
      if (method === 'POST') {
        const held = state.blocks.some(block => block.blocker === me && block.blocked === body.blocked)
        if (!held) state.blocks.push({ blocker: me, blocked: String(body.blocked) })
        return new Response(null, { status: 201 })
      }
      state.blocks = state.blocks.filter(block => !(block.blocker === me && block.blocked === eq('blocked')))
      return new Response(null, { status: 204 })
    }
    return json(404, { message: `no fake for ${method} ${path}` })
  }

  return { state, fetchImpl, userFor, issue, join, noteFrom }
}

/** A minimal JPEG: the start and end markers around nothing. */
export const TINY_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
