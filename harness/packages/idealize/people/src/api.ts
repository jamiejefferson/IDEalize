/**
 * The People service over HTTP: Supabase Auth for the sign-in code and the
 * session, PostgREST for the directory, notes and blocks, Storage for profile
 * pictures. Row-level security on the service decides what a session may read
 * and write; this client adds no rule of its own.
 * @module @idealize/people/api
 */

/** A refusal or failure from the People service; `status` is 0 when it could not be reached. */
export class PeopleApiError extends Error {
  /**
   * @param status - the HTTP status, or 0 when no answer arrived.
   * @param message - a line fit to show the person.
   */
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'PeopleApiError'
  }
}

/** A signed-in session. */
export interface PeopleSession {
  accessToken: string
  refreshToken: string
  /** When the access token stops working, in epoch milliseconds. */
  expiresAt: number
  userId: string
  email: string
}

/** One person in the directory. */
export interface Person {
  id: string
  name: string
  /** Rises each time the person replaces their picture; 0 means no picture. */
  avatarVersion: number
}

/** One note between two people. */
export interface Note {
  id: string
  sender: string
  recipient: string
  body: string
  /** The agent that sent it for the sender; absent when the sender typed it. */
  viaAgent?: string
  createdAt: string
  readAt?: string
  /** The file sent with the note, when there is one. */
  file?: { name: string; size: number }
}

/** A file stored for a note. */
export interface StoredFile {
  path: string
  name: string
  size: number
}

/** Where the service is and how patiently to call it. */
export interface PeopleApiOptions {
  /** The project origin, without a trailing slash. */
  origin: string
  /** The project's publishable key. */
  key: string
  fetchImpl: typeof fetch
  timeoutMs: number
  now: () => number
}

/** The bucket profile pictures live in. */
const BUCKET = 'idealize-people'
const FILES_BUCKET = 'idealize-people-files'
/** A file travels in one request, so its calls wait this many times longer than the others. */
const FILE_PATIENCE = 8
const NOTE_FIELDS = 'id,sender,recipient,body,via_agent,created_at,read_at,file_name,file_size'
const PERSON_FIELDS = 'id,name,avatar_version'

interface Call {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  token?: string
  json?: unknown
  bytes?: Uint8Array<ArrayBuffer>
  headers?: Record<string, string>
  /** How many times the usual wait this call may take. */
  patience?: number
  /** Answer with the response's bytes instead of its JSON. */
  raw?: true
}

/**
 * The line the service gave for a failure.
 * @param parsed - the JSON answer, when there was one.
 * @returns the first message field present.
 */
function messageOf(parsed: unknown): string | undefined {
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  for (const field of ['message', 'msg', 'error_description', 'error']) {
    const value = record[field]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function rowsOf(parsed: unknown): Record<string, unknown>[] {
  return Array.isArray(parsed) ? parsed as Record<string, unknown>[] : []
}

function personOf(row: Record<string, unknown>): Person {
  return { id: String(row.id), name: String(row.name), avatarVersion: Number(row.avatar_version) }
}

function noteOf(row: Record<string, unknown>): Note {
  return {
    id: String(row.id),
    sender: String(row.sender),
    recipient: String(row.recipient),
    body: String(row.body),
    ...typeof row.via_agent === 'string' ? { viaAgent: row.via_agent } : {},
    createdAt: String(row.created_at),
    ...typeof row.read_at === 'string' ? { readAt: row.read_at } : {},
    ...typeof row.file_name === 'string' ? { file: { name: row.file_name, size: Number(row.file_size) } } : {},
  }
}

/** The People service's HTTP client. */
export class PeopleApi {
  /** @param options - where the service is and how to call it. */
  constructor(private readonly options: PeopleApiOptions) {}

  private async call(path: string, call: Call = {}): Promise<unknown> {
    const { origin, key, fetchImpl, timeoutMs } = this.options
    let response: Response
    try {
      response = await fetchImpl(`${origin}${path}`, {
        method: call.method ?? 'GET',
        headers: {
          apikey: key,
          ...call.token === undefined ? {} : { authorization: `Bearer ${call.token}` },
          ...call.bytes === undefined ? { 'content-type': 'application/json' } : {},
          ...call.headers,
        },
        ...call.bytes !== undefined ? { body: call.bytes } : call.json !== undefined ? { body: JSON.stringify(call.json) } : {},
        signal: AbortSignal.timeout(timeoutMs * (call.patience ?? 1)),
      })
    } catch {
      // Every fetch rejection here is a network failure or the timeout; the person needs one line for both.
      throw new PeopleApiError(0, 'The People service could not be reached. Check the connection and try again.')
    }
    if (call.raw === true && response.ok) return new Uint8Array(await response.arrayBuffer())
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      // An empty or non-JSON body carries no fields; the status alone decides.
      parsed = undefined
    }
    if (!response.ok) {
      throw new PeopleApiError(response.status, messageOf(parsed) ?? `The People service returned HTTP ${response.status}.`)
    }
    return parsed
  }

  private sessionOf(parsed: unknown): PeopleSession {
    const record = (parsed ?? {}) as {
      access_token?: unknown
      refresh_token?: unknown
      expires_in?: unknown
      user?: { id?: unknown; email?: unknown }
    }
    if (typeof record.access_token !== 'string' || typeof record.refresh_token !== 'string' || typeof record.user?.id !== 'string') {
      throw new PeopleApiError(502, 'The People service answered without a session.')
    }
    return {
      accessToken: record.access_token,
      refreshToken: record.refresh_token,
      expiresAt: this.options.now() + Number(record.expires_in ?? 0) * 1000,
      userId: record.user.id,
      email: typeof record.user.email === 'string' ? record.user.email : '',
    }
  }

  /**
   * Ask the service to email a sign-in code.
   * @param email - the address to send it to.
   */
  async requestCode(email: string): Promise<void> {
    await this.call('/functions/v1/people-request-code', { method: 'POST', json: { email } })
  }

  /**
   * Email an invitation to People on the person's behalf. The service checks
   * the address, skips anyone who has joined and limits how often it sends.
   * @param token - the inviter's access token.
   * @param email - the address to invite.
   */
  async invite(token: string, email: string): Promise<void> {
    await this.call('/functions/v1/people-invite', { method: 'POST', token, json: { email } })
  }

  /**
   * Exchange an emailed code for a session.
   * @param email - the address the code went to.
   * @param code - the code as typed.
   * @returns the session.
   */
  async verifyCode(email: string, code: string): Promise<PeopleSession> {
    return this.sessionOf(await this.call('/auth/v1/verify', { method: 'POST', json: { type: 'email', email, token: code } }))
  }

  /**
   * Exchange a refresh token for a new session; the old refresh token stops working.
   * @param refreshToken - the stored refresh token.
   * @returns the new session.
   */
  async refresh(refreshToken: string): Promise<PeopleSession> {
    return this.sessionOf(await this.call('/auth/v1/token?grant_type=refresh_token', { method: 'POST', json: { refresh_token: refreshToken } }))
  }

  /**
   * End this session on the service.
   * @param token - the session's access token.
   */
  async signOut(token: string): Promise<void> {
    await this.call('/auth/v1/logout?scope=local', { method: 'POST', token })
  }

  /**
   * Everyone with a profile, by name.
   * @param token - an access token.
   * @returns the directory.
   */
  async directory(token: string): Promise<Person[]> {
    return rowsOf(await this.call(`/rest/v1/idealize_people?select=${PERSON_FIELDS}&order=name`, { token })).map(personOf)
  }

  /**
   * Set the signed-in person's name, creating their profile on first use.
   * @param token - an access token.
   * @param userId - the signed-in person.
   * @param name - the name to show.
   * @returns the saved profile.
   */
  async saveName(token: string, userId: string, name: string): Promise<Person> {
    const headers = { prefer: 'return=representation' }
    const updated = rowsOf(await this.call(`/rest/v1/idealize_people?id=eq.${userId}&select=${PERSON_FIELDS}`, { method: 'PATCH', token, json: { name }, headers }))
    const row = updated[0] ?? rowsOf(await this.call(`/rest/v1/idealize_people?select=${PERSON_FIELDS}`, { method: 'POST', token, json: { name }, headers }))[0]
    if (row === undefined) throw new PeopleApiError(502, 'The People service did not save the profile.')
    return personOf(row)
  }

  /**
   * Replace the signed-in person's picture.
   * @param token - an access token.
   * @param userId - the signed-in person.
   * @param jpeg - the picture's JPEG bytes.
   * @param version - the picture version to record, above the current one.
   */
  async setAvatar(token: string, userId: string, jpeg: Uint8Array<ArrayBuffer>, version: number): Promise<void> {
    await this.call(`/storage/v1/object/${BUCKET}/${userId}.jpg`, {
      method: 'POST', token, bytes: jpeg, headers: { 'content-type': 'image/jpeg', 'x-upsert': 'true' },
    })
    await this.call(`/rest/v1/idealize_people?id=eq.${userId}`, { method: 'PATCH', token, json: { avatar_version: version } })
  }

  /**
   * A person's picture.
   * @param userId - the person.
   * @returns the JPEG bytes.
   */
  async avatar(userId: string): Promise<Uint8Array<ArrayBuffer>> {
    const { origin, fetchImpl, timeoutMs } = this.options
    let response: Response
    try {
      response = await fetchImpl(`${origin}/storage/v1/object/public/${BUCKET}/${userId}.jpg`, { signal: AbortSignal.timeout(timeoutMs) })
    } catch {
      // Every fetch rejection here is a network failure or the timeout.
      throw new PeopleApiError(0, 'The picture could not be fetched.')
    }
    if (!response.ok) throw new PeopleApiError(response.status, 'The picture could not be fetched.')
    return new Uint8Array(await response.arrayBuffer())
  }

  /**
   * The newest notes between the signed-in person and one other, oldest first.
   * @param token - an access token.
   * @param me - the signed-in person.
   * @param other - the other person.
   * @param limit - how many notes at most.
   * @returns the notes.
   */
  async thread(token: string, me: string, other: string, limit: number): Promise<Note[]> {
    const pair = `or=(and(sender.eq.${me},recipient.eq.${other}),and(sender.eq.${other},recipient.eq.${me}))`
    const rows = rowsOf(await this.call(`/rest/v1/idealize_people_notes?select=${NOTE_FIELDS}&${pair}&order=created_at.desc&limit=${limit}`, { token }))
    return rows.map(noteOf).reverse()
  }

  /**
   * The notes sent to the signed-in person that they have not read, oldest first.
   * @param token - an access token.
   * @param me - the signed-in person.
   * @param limit - how many notes at most.
   * @returns the notes.
   */
  async unread(token: string, me: string, limit: number): Promise<Note[]> {
    return rowsOf(await this.call(`/rest/v1/idealize_people_notes?select=${NOTE_FIELDS}&recipient=eq.${me}&read_at=is.null&order=created_at.asc&limit=${limit}`, { token })).map(noteOf)
  }

  /**
   * Send a note.
   * @param token - an access token.
   * @param recipient - who receives it.
   * @param body - the text.
   * @param viaAgent - the agent sending for the person, when one is.
   * @param file - a file already stored with {@link upload}, when the note carries one.
   * @returns the stored note.
   */
  async send(token: string, recipient: string, body: string, viaAgent?: string, file?: StoredFile): Promise<Note> {
    const rows = rowsOf(await this.call(`/rest/v1/idealize_people_notes?select=${NOTE_FIELDS}`, {
      method: 'POST',
      token,
      json: {
        recipient,
        body,
        ...viaAgent === undefined ? {} : { via_agent: viaAgent },
        ...file === undefined ? {} : { file_path: file.path, file_name: file.name, file_size: file.size },
      },
      headers: { prefer: 'return=representation' },
    }))
    const row = rows[0]
    if (row === undefined) throw new PeopleApiError(502, 'The People service did not store the note.')
    return noteOf(row)
  }

  /**
   * Store a file's bytes ahead of the note that carries it.
   * @param token - an access token.
   * @param path - `<sender>/<recipient>/<id>`; the service refuses any other sender.
   * @param bytes - the file.
   */
  async upload(token: string, path: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    await this.call(`/storage/v1/object/${FILES_BUCKET}/${path}`, {
      method: 'POST', token, bytes, headers: { 'content-type': 'application/octet-stream' }, patience: FILE_PATIENCE,
    })
  }

  /**
   * Remove a stored file whose note was refused.
   * @param token - an access token.
   * @param path - the file's path.
   */
  async discard(token: string, path: string): Promise<void> {
    await this.call(`/storage/v1/object/${FILES_BUCKET}/${path}`, { method: 'DELETE', token })
  }

  /**
   * Where a note's file is stored.
   * @param token - an access token.
   * @param noteId - the note.
   * @returns the path and the name the sender gave it, or undefined when the note has no file or is not the person's to read.
   */
  async fileOf(token: string, noteId: string): Promise<{ path: string; name: string } | undefined> {
    const row = rowsOf(await this.call(`/rest/v1/idealize_people_notes?select=file_path,file_name&id=eq.${noteId}`, { token }))[0]
    return typeof row?.file_path === 'string' ? { path: row.file_path, name: String(row.file_name) } : undefined
  }

  /**
   * A stored file's bytes.
   * @param token - an access token.
   * @param path - the file's path.
   * @returns the bytes.
   */
  async download(token: string, path: string): Promise<Uint8Array<ArrayBuffer>> {
    return await this.call(`/storage/v1/object/authenticated/${FILES_BUCKET}/${path}`, { token, patience: FILE_PATIENCE, raw: true }) as Uint8Array<ArrayBuffer>
  }

  /**
   * Mark every unread note from one person as read.
   * @param token - an access token.
   * @param me - the signed-in person.
   * @param sender - whose notes were read.
   */
  async markRead(token: string, me: string, sender: string): Promise<void> {
    await this.call(`/rest/v1/idealize_people_notes?recipient=eq.${me}&sender=eq.${sender}&read_at=is.null`, {
      method: 'PATCH', token, json: { read_at: new Date(this.options.now()).toISOString() },
    })
  }

  /**
   * The people the signed-in person refuses notes from.
   * @param token - an access token.
   * @returns their ids.
   */
  async blocks(token: string): Promise<string[]> {
    return rowsOf(await this.call('/rest/v1/idealize_people_blocks?select=blocked', { token })).map(row => String(row.blocked))
  }

  /**
   * Refuse, or accept again, notes from one person.
   * @param token - an access token.
   * @param other - the person.
   * @param blocked - true to refuse their notes.
   */
  async setBlocked(token: string, other: string, blocked: boolean): Promise<void> {
    if (blocked) {
      await this.call('/rest/v1/idealize_people_blocks', { method: 'POST', token, json: { blocked: other }, headers: { prefer: 'resolution=ignore-duplicates' } })
      return
    }
    await this.call(`/rest/v1/idealize_people_blocks?blocked=eq.${other}`, { method: 'DELETE', token })
  }
}
