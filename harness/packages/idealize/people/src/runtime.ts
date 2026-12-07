/**
 * What People does, behind the routes and the `idealize people` command:
 * sign-in by emailed code, the profile, the directory, notes and blocks.
 * Everything a route or an agent passes in is checked here before it reaches
 * the service, because ids are placed in request addresses.
 * @module @idealize/people/runtime
 */

import { PeopleApiError, type Note, type PeopleApi, type PeopleSession, type Person } from './api.ts'
import type { SessionKeeper } from './session.ts'
import { basename } from 'node:path'
import { findTagged, tagOf } from './tags.ts'

/** A person as the People tab lists them. */
export interface PersonView extends Person {
  /** Notes from them the signed-in person has not read. */
  unread: number
  /** True when the signed-in person refuses their notes. */
  blocked: boolean
  /** What to write after `@` to mean this person in a chat. */
  tag: string
}

/** Everything the People tab shows before a thread is opened. */
export interface PeopleOverview {
  /** False when the build names no People service. */
  configured: boolean
  signedIn: boolean
  email: string
  /** The signed-in person's own profile; absent until they add a name. */
  me?: Person
  /** Everyone else in the directory, by name. */
  people: PersonView[]
}

/** What the rail reads between visits to the tab. */
export interface PeopleStatus {
  configured: boolean
  signedIn: boolean
  unread: number
}

/** What a {@link PeopleRuntime} is built from. */
export interface PeopleRuntimeOptions {
  /** The service client; undefined when the build names no People service. */
  api: PeopleApi | undefined
  sessions: SessionKeeper
  /** Notes shown when a thread opens. */
  threadLimit: number
  /** Unread notes read per check. */
  unreadLimit: number
  /**
   * Save a received file where the person keeps downloads.
   * @param name - the name the sender gave it.
   * @param bytes - the file.
   * @returns the path it was saved at.
   */
  save(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string>
}

/** Storage refuses a larger picture; the tab scales pictures well under it. */
export const AVATAR_BYTES_LIMIT = 262_144
/** Longest name the service stores. */
export const NAME_LIMIT = 60
/** Longest note the service stores. */
export const NOTE_LIMIT = 4000
/** Largest file a note carries; the service's bucket refuses more. */
export const FILE_BYTES_LIMIT = 20_971_520
/** Longest file name the service stores. */
export const FILE_NAME_LIMIT = 200
/** Longest agent name recorded on a note. */
const AGENT_LIMIT = 80

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const CODE = /^\d{6,10}$/
const CONTROL = /[\u0000-\u001f\u007f]/

const NOT_CONFIGURED = 'People is not set up in this build.'
const SIGNED_OUT = 'Nobody is signed in to People. The person signs in from the People tab.'
const NO_PROFILE = 'Add your name in the People tab first.'

function refuse(status: number, message: string): never {
  throw new PeopleApiError(status, message)
}

/** The text of a note, trimmed and within the limit. */
function noteText(body: string): string {
  const text = body.trim()
  if (text === '') refuse(400, 'Write something to send.')
  if (text.length > NOTE_LIMIT) refuse(400, `A note holds up to ${NOTE_LIMIT} characters. Send it in parts.`)
  return text
}

/** An agent's name as a note records it, or undefined when there is none. */
function agentOf(viaAgent: string | undefined): string | undefined {
  const agent = viaAgent?.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, AGENT_LIMIT)
  return agent === undefined || agent === '' ? undefined : agent
}

function idOf(value: string): string {
  if (!UUID.test(value)) refuse(400, 'That is not a person in People.')
  return value.toLowerCase()
}

/** Sign-in, profile, directory, notes and blocks for one signed-in person. */
export class PeopleRuntime {
  private unreadCount = 0
  private readonly names = new Map<string, string>()

  /** @param options - the service client, the session keeper and the limits. */
  constructor(private readonly options: PeopleRuntimeOptions) {}

  private api(): PeopleApi {
    return this.options.api ?? refuse(503, NOT_CONFIGURED)
  }

  private async session(): Promise<PeopleSession> {
    this.api()
    return await this.options.sessions.current() ?? refuse(401, SIGNED_OUT)
  }

  private remember(people: readonly Person[]): void {
    this.names.clear()
    for (const person of people) this.names.set(person.id, person.name)
  }

  /**
   * What the rail shows, read without calling the service.
   * @returns whether People is set up, whether someone is signed in, and the last unread count.
   */
  async status(): Promise<PeopleStatus> {
    if (this.options.api === undefined) return { configured: false, signedIn: false, unread: 0 }
    const signedIn = await this.options.sessions.identity() !== undefined
    return { configured: true, signedIn, unread: signedIn ? this.unreadCount : 0 }
  }

  /**
   * The directory with unread counts and blocks, and the signed-in person's own profile.
   * @returns the overview; signed out when nobody is signed in.
   */
  async overview(): Promise<PeopleOverview> {
    const api = this.options.api
    if (api === undefined) return { configured: false, signedIn: false, email: '', people: [] }
    const session = await this.options.sessions.current()
    if (session === undefined) return { configured: true, signedIn: false, email: '', people: [] }
    const [directory, unread, blocks] = await Promise.all([
      api.directory(session.accessToken),
      api.unread(session.accessToken, session.userId, this.options.unreadLimit),
      api.blocks(session.accessToken),
    ])
    this.remember(directory)
    this.unreadCount = unread.length
    const me = directory.find(person => person.id === session.userId)
    const others = directory.filter(person => person.id !== session.userId)
    return {
      configured: true,
      signedIn: true,
      email: session.email,
      ...me === undefined ? {} : { me },
      people: others.map(person => ({
        ...person,
        unread: unread.filter(note => note.sender === person.id).length,
        blocked: blocks.includes(person.id),
        tag: tagOf(person, others),
      })),
    }
  }

  /**
   * Email a sign-in code.
   * @param email - the address as typed.
   */
  async requestCode(email: string): Promise<void> {
    const address = email.trim().toLowerCase()
    if (!EMAIL.test(address)) refuse(400, 'Enter an email address.')
    await this.api().requestCode(address)
  }

  /**
   * Invite a colleague to People by email. Only the person does this; no agent command reaches it.
   * @param email - the address to invite.
   * @returns the address the invitation went to.
   */
  async invite(email: string): Promise<{ email: string }> {
    const session = await this.session()
    const address = email.trim().toLowerCase()
    if (!EMAIL.test(address)) refuse(400, 'Enter an email address.')
    await this.api().invite(session.accessToken, address)
    return { email: address }
  }

  /**
   * Sign in with an emailed code.
   * @param email - the address the code went to.
   * @param code - the code as typed; spaces are ignored.
   */
  async verify(email: string, code: string): Promise<void> {
    const digits = code.replace(/\s+/g, '')
    if (!CODE.test(digits)) refuse(400, 'Enter the code from the email.')
    await this.options.sessions.adopt(await this.api().verifyCode(email.trim().toLowerCase(), digits))
  }

  /** Sign out here; the service is told when it can be reached. */
  async signOut(): Promise<void> {
    const api = this.options.api
    let session: PeopleSession | undefined
    try {
      session = await this.options.sessions.current()
      if (api !== undefined && session !== undefined) await api.signOut(session.accessToken)
    } catch (error) {
      // Signing out here must succeed offline; the service's copy of the session then lapses on its own.
      if (!(error instanceof PeopleApiError)) throw error
    }
    await this.options.sessions.forget()
    this.unreadCount = 0
    this.names.clear()
  }

  /**
   * Save the signed-in person's name, picture or both. A first name creates
   * the profile, which is what makes the person visible to everyone signed in.
   * @param profile - the name to show and the picture's JPEG bytes; either may be absent.
   * @returns the saved profile.
   */
  async saveProfile(profile: { name?: string; avatar?: Uint8Array<ArrayBuffer> }): Promise<Person> {
    const session = await this.session()
    const api = this.api()
    const { avatar } = profile
    if (avatar !== undefined && (avatar.length > AVATAR_BYTES_LIMIT || avatar[0] !== 0xff || avatar[1] !== 0xd8)) {
      refuse(400, 'The picture must be a JPEG under 256 KB.')
    }
    let me: Person | undefined
    if (profile.name === undefined) {
      me = (await api.directory(session.accessToken)).find(person => person.id === session.userId)
    } else {
      const name = profile.name.trim()
      if (name === '' || name.length > NAME_LIMIT || CONTROL.test(name)) refuse(400, `Enter a name of up to ${NAME_LIMIT} characters.`)
      try {
        me = await api.saveName(session.accessToken, session.userId, name)
      } catch (error) {
        if (error instanceof PeopleApiError && error.status === 409) refuse(409, 'Someone already uses that name. Choose another.')
        throw error
      }
    }
    if (me === undefined) refuse(400, NO_PROFILE)
    if (avatar === undefined) return me
    const version = me.avatarVersion + 1
    await api.setAvatar(session.accessToken, session.userId, avatar, version)
    return { ...me, avatarVersion: version }
  }

  /**
   * A person's picture.
   * @param id - the person.
   * @returns the JPEG bytes.
   */
  async avatar(id: string): Promise<Uint8Array<ArrayBuffer>> {
    return this.api().avatar(idOf(id))
  }

  /**
   * The newest notes between the signed-in person and one other, oldest first.
   * @param other - the other person's id.
   * @returns the notes.
   */
  async thread(other: string): Promise<Note[]> {
    const session = await this.session()
    return this.api().thread(session.accessToken, session.userId, idOf(other), this.options.threadLimit)
  }

  /**
   * Send a note to a person.
   * @param to - the recipient's id.
   * @param body - the text.
   * @param viaAgent - the agent sending for the person, when one is.
   * @returns the stored note.
   */
  async send(to: string, body: string, viaAgent?: string): Promise<Note> {
    const session = await this.session()
    return this.api().send(session.accessToken, idOf(to), noteText(body), agentOf(viaAgent))
  }

  /**
   * Send a file to a person, with a line of text when one is given.
   * @param to - the recipient's id.
   * @param name - the file's name.
   * @param bytes - the file.
   * @param body - the text to send with it; the file's name stands in when empty.
   * @param viaAgent - the agent sending for the person, when one is.
   * @returns the stored note.
   */
  async sendFile(to: string, name: string, bytes: Uint8Array<ArrayBuffer>, body: string, viaAgent?: string): Promise<Note> {
    const session = await this.session()
    const recipient = idOf(to)
    const cleanName = name.replace(/[\u0000-\u001f\u007f/\\]/g, ' ').trim().slice(0, FILE_NAME_LIMIT)
    if (cleanName === '') refuse(400, 'The file needs a name.')
    if (bytes.byteLength === 0) refuse(400, 'That file is empty.')
    if (bytes.byteLength > FILE_BYTES_LIMIT) refuse(413, 'A file can be up to 20 MB.')
    const text = noteText(body.trim() === '' ? cleanName : body)
    const path = `${session.userId}/${recipient}/${crypto.randomUUID()}`
    await this.api().upload(session.accessToken, path, bytes)
    try {
      const file = { path, name: cleanName, size: bytes.byteLength }
      return await this.api().send(session.accessToken, recipient, text, agentOf(viaAgent), file)
    } catch (error) {
      // The note was refused (a block, the rate limit), so nobody can reach the stored file.
      await this.api().discard(session.accessToken, path).catch(() => undefined)
      throw error
    }
  }

  /**
   * Save the file a note carries into the person's Downloads folder.
   * @param noteId - the note.
   * @returns the name it was saved under.
   */
  async saveFile(noteId: string): Promise<{ name: string }> {
    const session = await this.session()
    const found = await this.api().fileOf(session.accessToken, idOf(noteId))
    if (found === undefined) refuse(404, 'That note has no file.')
    const bytes = await this.api().download(session.accessToken, found.path)
    let path: string
    try {
      path = await this.options.save(found.name, bytes)
    } catch {
      // The folder is missing, full or not writable; the person needs one line for all three.
      refuse(500, 'The file could not be saved to your Downloads folder.')
    }
    return { name: basename(path) }
  }

  /**
   * Mark every note from one person as read.
   * @param from - whose notes were read.
   */
  async markRead(from: string): Promise<void> {
    const session = await this.session()
    await this.api().markRead(session.accessToken, session.userId, idOf(from))
  }

  /**
   * Refuse, or accept again, notes from one person.
   * @param other - the person.
   * @param blocked - true to refuse their notes.
   */
  async setBlocked(other: string, blocked: boolean): Promise<void> {
    const session = await this.session()
    await this.api().setBlocked(session.accessToken, idOf(other), blocked)
  }

  /**
   * The unread notes, for the watcher; the count feeds {@link status}.
   * @returns the notes, or undefined when People is not set up or nobody is signed in.
   */
  async unreadNotes(): Promise<Note[] | undefined> {
    const api = this.options.api
    if (api === undefined) return undefined
    const session = await this.options.sessions.current()
    if (session === undefined) return undefined
    return api.unread(session.accessToken, session.userId, this.options.unreadLimit)
  }

  /**
   * Record the unread count the rail's dot reads.
   * @param count - how many notes are unread after the watcher's check.
   */
  noteCount(count: number): void {
    this.unreadCount = count
  }

  /**
   * The name to show for a person, read from the directory when not yet known.
   * @param id - the person.
   * @returns their name, or a plain stand-in when they have left the directory.
   */
  async nameOf(id: string): Promise<string> {
    if (!this.names.has(id)) {
      const session = await this.session()
      this.remember(await this.api().directory(session.accessToken))
    }
    return this.names.get(id) ?? 'Someone'
  }

  /**
   * The names an agent may send to: everyone in the directory but the signed-in person.
   * @returns the names, by name.
   */
  async reachable(): Promise<string[]> {
    const session = await this.session()
    const directory = await this.api().directory(session.accessToken)
    this.remember(directory)
    return directory.filter(person => person.id !== session.userId).map(person => person.name)
  }

  /**
   * Send a note from an agent to the person a name or a tag means.
   * @param name - the recipient's name, or the `@tag` the person wrote for them; case is ignored.
   * @param body - the text.
   * @param agent - the sending agent's name, recorded on the note.
   * @returns the recipient's name as the directory spells it.
   */
  async tell(name: string, body: string, agent: string): Promise<string> {
    const session = await this.session()
    const directory = await this.api().directory(session.accessToken)
    this.remember(directory)
    const found = findTagged(name, directory.filter(candidate => candidate.id !== session.userId))
    if (found.length > 1) {
      refuse(409, `'${name.trim()}' could mean ${found.map(candidate => `'${candidate.name}'`).join(' or ')}. Ask the person which one, then send with the whole name.`)
    }
    const person = found[0]
    if (person === undefined) refuse(404, `Nobody in People is named '${name.trim()}'. Run \`idealize people\` for the names.`)
    await this.send(person.id, body, agent)
    return person.name
  }
}
