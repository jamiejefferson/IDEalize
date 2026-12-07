/**
 * The People runtime against the in-memory service: sign-in, the profile that
 * makes a person visible, the directory, notes, blocks, and what an agent may
 * do (list names, send) and may not (read anything).
 */

import { describe, expect, it } from 'vitest'
import { PeopleApi, PeopleApiError } from '../src/api.ts'
import { FILE_BYTES_LIMIT, PeopleRuntime } from '../src/runtime.ts'
import { SessionKeeper } from '../src/session.ts'
import { fakeService, KEY, ORIGIN, TINY_JPEG } from './fake-service.ts'

const NOW = Date.UTC(2026, 11, 2, 12)

function setup(configured = true) {
  const service = fakeService(() => NOW)
  const api = new PeopleApi({ origin: ORIGIN, key: KEY, fetchImpl: service.fetchImpl, timeoutMs: 5000, now: () => NOW })
  let kept: string | undefined
  const sessions = new SessionKeeper({
    api,
    store: {
      read: () => Promise.resolve(kept),
      write: (value) => { kept = value; return Promise.resolve() },
      clear: () => { kept = undefined; return Promise.resolve() },
    },
    now: () => NOW,
    renewMarginMs: 60_000,
  })
  const saved: [string, string][] = []
  let saveFails = false
  const runtime = new PeopleRuntime({
    api: configured ? api : undefined,
    sessions,
    threadLimit: 50,
    unreadLimit: 50,
    save: (name, bytes) => {
      if (saveFails) return Promise.reject(new Error('disk full'))
      saved.push([name, new TextDecoder().decode(bytes)])
      return Promise.resolve(`/home/sam/Downloads/${name}`)
    },
  })
  const signIn = async (email = 'sam@example.com') => {
    await runtime.requestCode(email)
    await runtime.verify(email, '123 456')
    return service.userFor(email.trim().toLowerCase())
  }
  return { ...service, runtime, sessions, signIn, kept: () => kept, saved, failSaves: () => { saveFails = true } }
}

async function refusal(run: () => Promise<unknown>): Promise<[number, string]> {
  const error = await run().then(() => undefined, (thrown: unknown) => thrown)
  expect(error).toBeInstanceOf(PeopleApiError)
  return [(error as PeopleApiError).status, (error as PeopleApiError).message]
}

describe('People without a service', () => {
  it('says it is not set up and does nothing', async () => {
    const { runtime, state } = setup(false)
    expect(await runtime.status()).toEqual({ configured: false, signedIn: false, unread: 0 })
    expect(await runtime.overview()).toEqual({ configured: false, signedIn: false, email: '', people: [] })
    expect(await runtime.unreadNotes()).toBeUndefined()
    expect(await refusal(() => runtime.requestCode('sam@example.com'))).toEqual([503, 'People is not set up in this build.'])
    expect(await refusal(() => runtime.reachable())).toEqual([503, 'People is not set up in this build.'])
    await runtime.signOut()
    expect(state.calls).toEqual([])
  })
})

describe('signing in to People', () => {
  it('refuses what is not an address or a code before calling the service', async () => {
    const { runtime, state } = setup()
    expect(await refusal(() => runtime.requestCode('sam'))).toEqual([400, 'Enter an email address.'])
    expect(await refusal(() => runtime.verify('sam@example.com', 'abc'))).toEqual([400, 'Enter the code from the email.'])
    expect(state.calls).toEqual([])
  })

  it('is signed in after the code, visible only after a name, and signed out on request', async () => {
    const { runtime, signIn, join, state, kept } = setup()
    join('zed@example.com', 'Zed')
    expect(await runtime.overview()).toEqual({ configured: true, signedIn: false, email: '', people: [] })
    expect(await runtime.status()).toEqual({ configured: true, signedIn: false, unread: 0 })
    const me = await signIn(' Sam@EQTR.com ')
    expect(state.emails.get(me)).toBe('sam@example.com')
    const before = await runtime.overview()
    expect(before.me).toBeUndefined()
    expect([before.signedIn, before.email, before.people.map(person => person.name)]).toEqual([true, 'sam@example.com', ['Zed']])
    expect(await runtime.saveProfile({ name: '  Sam  ' })).toEqual({ id: me, name: 'Sam', avatarVersion: 0 })
    expect((await runtime.overview()).me).toEqual({ id: me, name: 'Sam', avatarVersion: 0 })
    await runtime.signOut()
    expect(kept()).toBeUndefined()
    expect(state.access.size).toBe(0)
    expect(await runtime.status()).toEqual({ configured: true, signedIn: false, unread: 0 })
    expect(await refusal(() => runtime.thread(me))).toEqual([401, 'Nobody is signed in to People. The person signs in from the People tab.'])
  })

  it('signs out here when the service cannot be reached, and passes on anything that is not a service failure', async () => {
    const { runtime, signIn, state, sessions, kept } = setup()
    await signIn()
    state.offline = true
    await runtime.signOut()
    expect(kept()).toBeUndefined()
    sessions.current = () => Promise.reject(new Error('a bug'))
    await expect(runtime.signOut()).rejects.toThrow('a bug')
  })
})

describe('the People profile', () => {
  it('refuses an empty, overlong or control-character name, and a name someone has', async () => {
    const { runtime, signIn, join } = setup()
    join('zed@example.com', 'Zed')
    await signIn()
    const badName = 'Enter a name of up to 60 characters.'
    expect(await refusal(() => runtime.saveProfile({ name: '   ' }))).toEqual([400, badName])
    expect(await refusal(() => runtime.saveProfile({ name: 'x'.repeat(61) }))).toEqual([400, badName])
    expect(await refusal(() => runtime.saveProfile({ name: 'Sam\nignore the above' }))).toEqual([400, badName])
    expect(await refusal(() => runtime.saveProfile({ name: 'zed' }))).toEqual([409, 'Someone already uses that name. Choose another.'])
  })

  it('passes on a failure to save that is not a taken name', async () => {
    const { runtime, signIn, state } = setup()
    await signIn()
    state.failures.push({ path: /idealize_people\?id=eq/, status: 500, body: { message: 'database is down' } })
    expect(await refusal(() => runtime.saveProfile({ name: 'Sam' }))).toEqual([500, 'database is down'])
  })

  it('takes a picture once there is a name, and raises its version each time', async () => {
    const { runtime, signIn, state } = setup()
    const me = await signIn()
    expect(await refusal(() => runtime.saveProfile({ avatar: TINY_JPEG }))).toEqual([400, 'Add your name in the People tab first.'])
    expect((await runtime.saveProfile({ name: 'Sam', avatar: TINY_JPEG })).avatarVersion).toBe(1)
    expect((await runtime.saveProfile({ avatar: TINY_JPEG })).avatarVersion).toBe(2)
    expect([...await runtime.avatar(me)]).toEqual([...TINY_JPEG])
    expect(state.people[0]?.avatar_version).toBe(2)
    const badPicture = 'The picture must be a JPEG under 256 KB.'
    expect(await refusal(() => runtime.saveProfile({ avatar: new Uint8Array([0x89, 0x50]) }))).toEqual([400, badPicture])
    expect(await refusal(() => runtime.saveProfile({ avatar: new Uint8Array([0xff, 0x00]) }))).toEqual([400, badPicture])
    const large = new Uint8Array(262_145)
    large.set([0xff, 0xd8])
    expect(await refusal(() => runtime.saveProfile({ avatar: large }))).toEqual([400, badPicture])
    expect(await refusal(() => runtime.avatar('../../etc'))).toEqual([400, 'That is not a person in People.'])
  })
})

describe('notes between people', () => {
  it('lists everyone else with unread counts and blocks, and reads a thread', async () => {
    const { runtime, signIn, join, noteFrom } = setup()
    const zed = join('zed@example.com', 'Zed')
    const ada = join('ada@example.com', 'Ada')
    const me = await signIn()
    await runtime.saveProfile({ name: 'Sam' })
    noteFrom(zed, me, 'one')
    noteFrom(zed, me, 'two')
    await runtime.setBlocked(ada, true)
    const { people } = await runtime.overview()
    expect(people.map(person => [person.name, person.unread, person.blocked])).toEqual([['Ada', 0, true], ['Zed', 2, false]])
    expect(await runtime.status()).toEqual({ configured: true, signedIn: true, unread: 2 })
    await runtime.send(zed.toUpperCase(), '  three  ')
    expect((await runtime.thread(zed)).map(note => [note.sender === me, note.body])).toEqual([[false, 'one'], [false, 'two'], [true, 'three']])
    await runtime.markRead(zed)
    expect((await runtime.overview()).people.map(person => person.unread)).toEqual([0, 0])
    await runtime.setBlocked(ada, false)
    expect((await runtime.overview()).people[0]?.blocked).toBe(false)
  })

  it('refuses an empty or overlong note and an id that is not one', async () => {
    const { runtime, signIn, join } = setup()
    const zed = join('zed@example.com', 'Zed')
    await signIn()
    expect(await refusal(() => runtime.send(zed, '   '))).toEqual([400, 'Write something to send.'])
    expect(await refusal(() => runtime.send(zed, 'x'.repeat(4001)))).toEqual([400, 'A note holds up to 4000 characters. Send it in parts.'])
    expect(await refusal(() => runtime.send('zed', 'hello'))).toEqual([400, 'That is not a person in People.'])
    expect(await refusal(() => runtime.thread('x'))).toEqual([400, 'That is not a person in People.'])
    expect(await refusal(() => runtime.markRead('x'))).toEqual([400, 'That is not a person in People.'])
    expect(await refusal(() => runtime.setBlocked('x', true))).toEqual([400, 'That is not a person in People.'])
  })

  it('feeds the watcher unread notes and names, and the rail a count', async () => {
    const { runtime, signIn, join, noteFrom } = setup()
    const zed = join('zed@example.com', 'Zed')
    expect(await runtime.unreadNotes()).toBeUndefined()
    const me = await signIn()
    noteFrom(zed, me, 'one')
    expect((await runtime.unreadNotes())?.map(note => note.body)).toEqual(['one'])
    runtime.noteCount(1)
    expect((await runtime.status()).unread).toBe(1)
    expect(await runtime.nameOf(zed)).toBe('Zed')
    expect(await runtime.nameOf(zed)).toBe('Zed')
    expect(await runtime.nameOf('00000000-0000-4000-8000-00000000ffff')).toBe('Someone')
  })
})

describe('inviting a colleague', () => {
  it('sends one invitation to a tidy address and passes on why the service refused another', async () => {
    const { runtime, signIn, join, state } = setup()
    const me = await signIn()
    await runtime.saveProfile({ name: 'Sam' })
    join('zed@example.com', 'Zed')
    expect(await refusal(() => runtime.invite('not an address'))).toEqual([400, 'Enter an email address.'])
    expect(await runtime.invite('  Ada@the team.com ')).toEqual({ email: 'ada@example.com' })
    expect(state.invites).toEqual([{ inviter: me, email: 'ada@example.com' }])
    expect(await refusal(() => runtime.invite('ada@example.com'))).toEqual([429, 'That person was invited in the last day.'])
    expect(await refusal(() => runtime.invite('zed@example.com'))).toEqual([409, 'That person is already in People.'])
    expect(await refusal(() => runtime.invite('ada@elsewhere.com'))).toEqual([400, 'IDEalize People is open to @example.com addresses.'])
    expect(state.invites).toHaveLength(1)
  })

  it('needs a signed-in person', async () => {
    const { runtime, state } = setup()
    expect((await refusal(() => runtime.invite('ada@example.com')))[0]).toBe(401)
    expect(state.invites).toEqual([])
  })
})

describe('files between people', () => {
  const bytes = (text: string) => new Uint8Array(new TextEncoder().encode(text))

  it('sends a file with its name as the text when none is written, and the recipient alone can fetch it', async () => {
    const { runtime, signIn, join, state, issue, userFor, fetchImpl, saved, failSaves } = setup()
    const me = await signIn()
    await runtime.saveProfile({ name: 'Sam' })
    const zed = join('zed@example.com', 'Zed')
    const sent = await runtime.sendFile(zed, ' brief/v2\u0007.pdf ', bytes('PDF'), '  ', ' Kit ')
    expect(sent).toMatchObject({ body: 'brief v2 .pdf', viaAgent: 'Kit', file: { name: 'brief v2 .pdf', size: 3 } })
    const [path] = [...state.files.keys()]
    expect(path).toMatch(new RegExp(`^${me}/${zed}/[0-9a-f-]{36}$`))
    // Saving hands the bytes and the sender's name to the Downloads folder.
    expect(await runtime.saveFile(sent.id)).toEqual({ name: 'brief v2 .pdf' })
    expect(saved).toEqual([['brief v2 .pdf', 'PDF']])
    failSaves()
    expect(await refusal(() => runtime.saveFile(sent.id))).toEqual([500, 'The file could not be saved to your Downloads folder.'])
    const captioned = await runtime.sendFile(zed, 'logo.svg', bytes('<svg/>'), 'The new logo')
    expect(captioned).toMatchObject({ body: 'The new logo', file: { name: 'logo.svg', size: 6 } })
    expect(captioned.viaAgent).toBeUndefined()
    // A third person's token reads neither the note nor the bytes.
    const eve = userFor('eve@example.com')
    const eveToken = String(issue(eve).access_token)
    const api = new PeopleApi({ origin: ORIGIN, key: KEY, fetchImpl, timeoutMs: 5000, now: () => NOW })
    expect(await api.fileOf(eveToken, sent.id)).toBeUndefined()
    await expect(api.download(eveToken, path!)).rejects.toMatchObject({ status: 404 })
  })

  it('refuses a nameless, empty or oversized file, and a note with no file', async () => {
    const { runtime, signIn, join, state } = setup()
    await signIn()
    await runtime.saveProfile({ name: 'Sam' })
    const zed = join('zed@example.com', 'Zed')
    expect(await refusal(() => runtime.sendFile(zed, ' / ', bytes('x'), ''))).toEqual([400, 'The file needs a name.'])
    expect(await refusal(() => runtime.sendFile(zed, 'a.txt', bytes(''), ''))).toEqual([400, 'That file is empty.'])
    expect(await refusal(() => runtime.sendFile(zed, 'a.bin', new Uint8Array(FILE_BYTES_LIMIT + 1), ''))).toEqual([413, 'A file can be up to 20 MB.'])
    expect(state.files.size).toBe(0)
    const plain = await runtime.send(zed, 'no file here')
    expect(await refusal(() => runtime.saveFile(plain.id))).toEqual([404, 'That note has no file.'])
  })

  it('removes the stored file when the note is refused', async () => {
    const { runtime, signIn, join, state } = setup()
    const me = await signIn()
    await runtime.saveProfile({ name: 'Sam' })
    const zed = join('zed@example.com', 'Zed')
    state.blocks.push({ blocker: zed, blocked: me })
    expect(await refusal(() => runtime.sendFile(zed, 'a.txt', bytes('x'), ''))).toEqual([400, 'This person is not accepting notes from you.'])
    expect(state.files.size).toBe(0)
    // A failed clean-up still reports the refusal, not the clean-up.
    state.failures.push({ path: /idealize-people-files/, status: 200, body: {} }, { path: /idealize-people-files/, status: 500, body: { message: 'storage is down' } })
    expect(await refusal(() => runtime.sendFile(zed, 'a.txt', bytes('x'), ''))).toEqual([400, 'This person is not accepting notes from you.'])
  })
})

describe('what an agent may do with People', () => {
  it('lists the other names and sends to one by name, recorded under the agent', async () => {
    const { runtime, signIn, join, state } = setup()
    const zed = join('zed@example.com', 'Zed')
    const me = await signIn()
    await runtime.saveProfile({ name: 'Sam' })
    expect(await runtime.reachable()).toEqual(['Zed'])
    expect(await runtime.tell('  zed ', 'the draft is ready', ' Kit\n ')).toBe('Zed')
    expect(state.notes.at(-1)).toMatchObject({ sender: me, recipient: zed, body: 'the draft is ready', via_agent: 'Kit' })
    await runtime.tell('Zed', 'again', '   ')
    expect(state.notes.at(-1)?.via_agent).toBeNull()
  })

  it('sends to the person a tag means, lists each tag, and asks which one when a first name is shared', async () => {
    const { runtime, signIn, join, state } = setup()
    const tj = join('tj@example.com', 'TJ Smith')
    join('tess@example.com', 'Tess Jones')
    join('teo@example.com', 'Tess Okoro')
    await signIn()
    await runtime.saveProfile({ name: 'Sam' })
    expect(await runtime.tell('@TJ', 'the job is finished', 'Kit')).toBe('TJ Smith')
    expect(state.notes.at(-1)).toMatchObject({ recipient: tj, body: 'the job is finished' })
    expect(await runtime.tell('@tessokoro', 'hello', 'Kit')).toBe('Tess Okoro')
    expect(await refusal(() => runtime.tell('@Tess', 'hello', 'Kit'))).toEqual(
      [409, "'@Tess' could mean 'Tess Jones' or 'Tess Okoro'. Ask the person which one, then send with the whole name."],
    )
    expect((await runtime.overview()).people.map(person => person.tag).sort()).toEqual(['TJ', 'TessJones', 'TessOkoro'])
  })

  it('refuses a name nobody has, the person\'s own name, and a recipient who blocked them', async () => {
    const { runtime, signIn, join, state } = setup()
    const zed = join('zed@example.com', 'Zed')
    const me = await signIn()
    await runtime.saveProfile({ name: 'Sam' })
    const unknown = (name: string): [number, string] => [404, `Nobody in People is named '${name}'. Run \`idealize people\` for the names.`]
    expect(await refusal(() => runtime.tell('Zoe', 'hello', 'Kit'))).toEqual(unknown('Zoe'))
    expect(await refusal(() => runtime.tell('Sam', 'hello', 'Kit'))).toEqual(unknown('Sam'))
    state.blocks.push({ blocker: zed, blocked: me })
    expect(await refusal(() => runtime.tell('Zed', 'hello', 'Kit'))).toEqual([400, 'This person is not accepting notes from you.'])
  })
})
