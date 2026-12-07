// @vitest-environment jsdom
// The People pane over stubbed routes: the two-step sign-in, the profile form
// that lists the person, the directory with unread counts, and one person's
// notes with the composer. A refusal shows the route's own words.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { PeoplePanel } from '../src/client/PeoplePanel.tsx'
import { en } from '../src/client/locales.ts'

const t = makeTranslate(en, commonEn)

// jsdom lays nothing out, so it has no scrollIntoView for the thread to call.
Element.prototype.scrollIntoView = () => {}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const ME = { id: 'me-id', name: 'Sam', avatarVersion: 0 }
const ZED = { id: 'zed-id', name: 'Zed', avatarVersion: 2, unread: 2, blocked: false }

interface Recorded {
  path: string
  body?: Record<string, unknown>
}

/** Routes answer from `answers` by path; a function sees the body, an Error refuses with its message. */
function stubRoutes(answers: Record<string, unknown>) {
  const calls: Recorded[] = []
  vi.stubGlobal('fetch', vi.fn((url: string, init?: { body?: string | File; headers?: Record<string, string> }) => {
    const path = url.replace('/idealize/people', '').split('?')[0] ?? ''
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
    calls.push({ path: url.replace('/idealize/people', ''), ...body === undefined ? {} : { body } })
    if (init?.body !== undefined) expect(init.headers).toMatchObject({ 'x-idealize-auth': '1' })
    const entry = answers[path]
    const answer = typeof entry === 'function' ? (entry as (sent: unknown) => unknown)(body) : entry
    if (answer instanceof Error) return Promise.resolve(new Response(JSON.stringify({ error: answer.message }), { status: 400 }))
    return Promise.resolve(new Response(JSON.stringify(answer ?? { ok: true }), { status: 200 }))
  }))
  return calls
}

describe('PeoplePanel', () => {
  it('says so when the build names no People service', async () => {
    stubRoutes({ '': { configured: false, signedIn: false, email: '', people: [] } })
    const view = render(<PeoplePanel t={t} />)
    await waitFor(() => { expect(view.getByText('People is not available in this build.')).toBeTruthy() })
  })

  it('signs in with an emailed code in two steps', async () => {
    let signedIn = false
    const calls = stubRoutes({
      '': () => ({ configured: true, signedIn, email: signedIn ? 'sam@example.com' : '', people: [] }),
      '/verify': () => { signedIn = true; return { ok: true } },
    })
    const view = render(<PeoplePanel t={t} />)
    const email = await waitFor(() => view.getByLabelText('Email address'))
    expect((view.getByRole('button', { name: 'Email me a code' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(email, { target: { value: ' sam@example.com ' } })
    fireEvent.click(view.getByRole('button', { name: 'Email me a code' }))
    await waitFor(() => { expect(view.getByText('We emailed a code to sam@example.com.')).toBeTruthy() })
    fireEvent.change(view.getByLabelText('Sign-in code'), { target: { value: '123456' } })
    fireEvent.click(view.getByRole('button', { name: 'Sign in' }))
    // Signed in with no name yet: the pane says who will see the profile before it is made.
    await waitFor(() => { expect(view.getByText(/Everyone signed in to People will see your name and picture/)).toBeTruthy() })
    expect(calls.find(call => call.path === '/verify')?.body).toEqual({ email: 'sam@example.com', code: '123456' })
  })

  it('shows a refusal in the route\'s own words and lets the person change address', async () => {
    stubRoutes({
      '': { configured: true, signedIn: false, email: '', people: [] },
      '/code': (sent: { email: string }) => sent.email.endsWith('@example.com') ? { ok: true } : new Error('IDEalize People is open to @example.com addresses.'),
      '/verify': new Error('Token has expired or is invalid'),
    })
    const view = render(<PeoplePanel t={t} />)
    fireEvent.change(await waitFor(() => view.getByLabelText('Email address')), { target: { value: 'sam@elsewhere.com' } })
    fireEvent.click(view.getByRole('button', { name: 'Email me a code' }))
    await waitFor(() => { expect(view.getByText('IDEalize People is open to @example.com addresses.')).toBeTruthy() })
    fireEvent.change(view.getByLabelText('Email address'), { target: { value: 'sam@example.com' } })
    fireEvent.click(view.getByRole('button', { name: 'Email me a code' }))
    fireEvent.change(await waitFor(() => view.getByLabelText('Sign-in code')), { target: { value: '000000' } })
    fireEvent.click(view.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => { expect(view.getByText('Token has expired or is invalid')).toBeTruthy() })
    fireEvent.click(view.getByRole('button', { name: 'Use another address' }))
    expect(view.getByLabelText('Email address')).toBeTruthy()
  })

  it('joins with a name, then lists everyone else with their unread count', async () => {
    let me: typeof ME | undefined
    const calls = stubRoutes({
      '': () => ({ configured: true, signedIn: true, email: 'sam@example.com', ...me === undefined ? {} : { me }, people: [ZED] }),
      '/profile': (sent: { name: string }) => { me = { ...ME, name: sent.name }; return me },
    })
    const view = render(<PeoplePanel t={t} />)
    fireEvent.change(await waitFor(() => view.getByLabelText('Your name')), { target: { value: 'Sam' } })
    fireEvent.click(view.getByRole('button', { name: 'Join People' }))
    await waitFor(() => { expect(view.getByText('Zed')).toBeTruthy() })
    expect(calls.find(call => call.path === '/profile')?.body).toEqual({ name: 'Sam' })
    expect(view.getByLabelText('2 unread').textContent).toBe('2')
    expect(view.getByText('Notes people send you stay in this tab. Your agents never see them.')).toBeTruthy()
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe('/idealize/people/avatar?id=zed-id&v=2')
  })

  it('edits the profile, refuses a taken name in the route\'s words, and signs out', async () => {
    let signedIn = true
    const calls = stubRoutes({
      '': () => signedIn
        ? { configured: true, signedIn: true, email: 'sam@example.com', me: ME, people: [] }
        : { configured: true, signedIn: false, email: '', people: [] },
      '/profile': new Error('Someone already uses that name. Choose another.'),
      '/signout': () => { signedIn = false; return { ok: true } },
    })
    const view = render(<PeoplePanel t={t} />)
    await waitFor(() => { expect(view.getByText('Nobody else has joined yet.')).toBeTruthy() })
    fireEvent.click(view.getByText('Sam'))
    expect((view.getByLabelText('Your name') as HTMLInputElement).value).toBe('Sam')
    expect(view.getByText('Signed in as sam@example.com.')).toBeTruthy()
    fireEvent.change(view.getByLabelText('Your name'), { target: { value: 'Zed' } })
    fireEvent.click(view.getByRole('button', { name: 'Save' }))
    await waitFor(() => { expect(view.getByText('Someone already uses that name. Choose another.')).toBeTruthy() })
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => { expect(view.getByText('Nobody else has joined yet.')).toBeTruthy() })
    fireEvent.click(view.getByText('Sam'))
    fireEvent.click(view.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => { expect(view.getByLabelText('Email address')).toBeTruthy() })
    expect(calls.some(call => call.path === '/signout')).toBe(true)
  })

  it('opens a person\'s notes, marks them read, sends one, and blocks', async () => {
    const notes = [
      { id: 'n1', sender: 'zed-id', body: 'the homepage draft is ready', viaAgent: 'Kit', createdAt: '2026-12-02T12:00:00Z' },
      { id: 'n2', sender: 'me-id', body: 'thanks', viaAgent: 'Watto', createdAt: '2026-12-02T12:01:00Z' },
    ]
    let blocked = false
    const calls = stubRoutes({
      '': () => ({ configured: true, signedIn: true, email: 'sam@example.com', me: ME, people: [{ ...ZED, blocked }] }),
      '/thread': () => ({ notes }),
      '/send': (sent: { body: string }) => { notes.push({ id: 'n3', sender: 'me-id', body: sent.body, viaAgent: undefined as unknown as string, createdAt: '2026-12-02T12:02:00Z' }); return notes.at(-1) },
      '/block': (sent: { blocked: boolean }) => { blocked = sent.blocked; return { ok: true } },
    })
    const view = render(<PeoplePanel t={t} />)
    fireEvent.click(await waitFor(() => view.getByText('Zed')))
    await waitFor(() => { expect(view.getByText('the homepage draft is ready')).toBeTruthy() })
    expect(view.getByText('From Zed’s agent Kit')).toBeTruthy()
    expect(view.getByText('Sent by your agent Watto')).toBeTruthy()
    await waitFor(() => { expect(calls.find(call => call.path === '/read')?.body).toEqual({ from: 'zed-id' }) })
    expect(calls.some(call => call.path === '/thread?with=zed-id')).toBe(true)
    fireEvent.change(view.getByLabelText('Note to Zed'), { target: { value: 'looks good' } })
    fireEvent.click(view.getByRole('button', { name: 'Send' }))
    await waitFor(() => { expect(view.getByText('looks good')).toBeTruthy() })
    expect(calls.find(call => call.path === '/send')?.body).toEqual({ to: 'zed-id', body: 'looks good' })
    expect((view.getByLabelText('Note to Zed') as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(view.getByLabelText('Note to Zed'), { target: { value: 'one more' } })
    fireEvent.keyDown(view.getByLabelText('Note to Zed'), { key: 'Enter', metaKey: true })
    await waitFor(() => { expect(view.getByText('one more')).toBeTruthy() })
    fireEvent.click(view.getByRole('button', { name: 'Block' }))
    await waitFor(() => { expect(view.getByText('You are not accepting notes from Zed.')).toBeTruthy() })
    expect(view.getByRole('button', { name: 'Unblock' })).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '‹ People' }))
    await waitFor(() => { expect(view.getByText('You')).toBeTruthy() })
  })

  it('shows what to write in a chat to tag each person', async () => {
    stubRoutes({
      '': { configured: true, signedIn: true, email: 'sam@example.com', me: ME, people: [{ ...ZED, unread: 0, tag: 'Zed' }, { id: 'tj-id', name: 'TJ Smith', avatarVersion: 0, unread: 0, blocked: false, tag: 'TJ' }, { id: 'old-id', name: 'Ada', avatarVersion: 0, unread: 0, blocked: false }] },
    })
    const view = render(<PeoplePanel t={t} />)
    await waitFor(() => { expect(view.getByText('@TJ')).toBeTruthy() })
    expect(view.getByText('@Zed')).toBeTruthy()
    expect(view.container.querySelectorAll('[data-people-tag]')).toHaveLength(2)
    expect(view.getByText('Write @name in a chat and your agent sends that person a note.')).toBeTruthy()
  })

  it('invites a colleague by email and says why an invitation was not sent', async () => {
    let refuse = false
    const calls = stubRoutes({
      '': { configured: true, signedIn: true, email: 'sam@example.com', me: ME, people: [{ ...ZED, unread: 0 }] },
      '/invite': () => {
        return refuse ? new Error('That person was invited in the last day.') : { email: 'ada@example.com' }
      },
    })
    const view = render(<PeoplePanel t={t} />)
    fireEvent.click(await waitFor(() => view.getByRole('button', { name: 'Invite a colleague' })))
    const send = view.getByRole('button', { name: 'Send invitation' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.change(view.getByLabelText('Their email address'), { target: { value: ' Ada@example.com ' } })
    fireEvent.click(send)
    await waitFor(() => { expect(view.getByText('Invitation sent to ada@example.com.')).toBeTruthy() })
    expect(calls.find(call => call.path === '/invite')?.body).toEqual({ email: 'Ada@example.com' })
    expect((view.getByLabelText('Their email address') as HTMLInputElement).value).toBe('')
    refuse = true
    fireEvent.change(view.getByLabelText('Their email address'), { target: { value: 'ada@example.com' } })
    fireEvent.click(send)
    await waitFor(() => { expect(view.getByText('That person was invited in the last day.')).toBeTruthy() })
    expect(view.queryByText('Invitation sent to ada@example.com.')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: 'Close' }))
    expect(view.getByRole('button', { name: 'Invite a colleague' })).toBeTruthy()
  })

  it('attaches a file, sends it as the request body, and saves a received one to Downloads', async () => {
    const notes: Record<string, unknown>[] = [
      { id: 'n1', sender: 'zed-id', body: 'brief.pdf', createdAt: '2026-12-02T12:00:00Z', file: { name: 'brief.pdf', size: 2_300_000 } },
    ]
    const calls = stubRoutes({
      '': { configured: true, signedIn: true, email: 'sam@example.com', me: ME, people: [{ ...ZED, unread: 0 }] },
      '/thread': () => ({ notes }),
      '/send-file': () => {
        notes.push({ id: 'n2', sender: 'me-id', body: 'the logo', createdAt: '2026-12-02T12:01:00Z', file: { name: 'logo.svg', size: 6 } })
        return { ok: true }
      },
      '/save': { name: 'brief (1).pdf' },
    })
    const view = render(<PeoplePanel t={t} />)
    fireEvent.click(await waitFor(() => view.getByText('Zed')))
    // A note whose text is only the file's name shows the name once.
    await waitFor(() => { expect(view.getAllByText('brief.pdf')).toHaveLength(1) })
    expect(view.getByText('2.2 MB')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Save to Downloads' }))
    await waitFor(() => { expect(view.getByText('Saved to Downloads as brief (1).pdf')).toBeTruthy() })
    expect(calls.find(call => call.path === '/save')?.body).toEqual({ note: 'n1' })

    const input = view.getByLabelText('Attach a file', { selector: 'input' })
    const tooBig = new File(['x'], 'film.mov')
    Object.defineProperty(tooBig, 'size', { value: 20_971_521 })
    fireEvent.change(input, { target: { files: [tooBig] } })
    expect(view.getByText('A file can be up to 20 MB.')).toBeTruthy()
    expect(view.queryByText('film.mov')).toBeNull()

    const logo = new File(['<svg/>'], 'logo.svg')
    fireEvent.change(input, { target: { files: [logo] } })
    expect(view.getByText('logo.svg')).toBeTruthy()
    expect(view.getByText('6 B')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Remove' }))
    expect(view.queryByText('logo.svg')).toBeNull()
    expect((view.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(input, { target: { files: [logo] } })
    fireEvent.change(input, { target: { files: [] } })
    // A file alone is enough to send.
    expect((view.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.change(view.getByLabelText('Note to Zed'), { target: { value: 'the logo' } })
    fireEvent.click(view.getByRole('button', { name: 'Send' }))
    await waitFor(() => { expect(view.getByText('the logo')).toBeTruthy() })
    expect(calls.find(call => call.path.startsWith('/send-file'))?.path).toBe('/send-file?to=zed-id&name=logo.svg&body=the+logo')
    // A file the person sent carries no Save link: they have it already.
    expect(view.queryByRole('button', { name: 'Save to Downloads' })).toBeNull()
  })

  it('shows why a file was not sent', async () => {
    stubRoutes({
      '': { configured: true, signedIn: true, email: 'sam@example.com', me: ME, people: [{ ...ZED, unread: 0 }] },
      '/thread': { notes: [{ id: 'n1', sender: 'zed-id', body: 'x', createdAt: '2026-12-02T12:00:00Z', file: { name: 'notes.txt', size: 3000 } }] },
      '/send-file': new Error('This person is not accepting notes from you.'),
    })
    const view = render(<PeoplePanel t={t} />)
    fireEvent.click(await waitFor(() => view.getByText('Zed')))
    await waitFor(() => { expect(view.getByText('notes.txt')).toBeTruthy() })
    expect(view.getByText('3 KB')).toBeTruthy()
    fireEvent.change(view.getByLabelText('Attach a file', { selector: 'input' }), { target: { files: [new File(['x'], 'a.txt')] } })
    fireEvent.click(view.getByRole('button', { name: 'Send' }))
    await waitFor(() => { expect(view.getByText('This person is not accepting notes from you.')).toBeTruthy() })
    expect(view.getByText('a.txt')).toBeTruthy()
  })

  it('shows why a note was not sent and keeps the text', async () => {
    stubRoutes({
      '': { configured: true, signedIn: true, email: 'sam@example.com', me: ME, people: [{ ...ZED, unread: 0 }] },
      '/thread': { notes: [] },
      '/send': new Error('This person is not accepting notes from you.'),
    })
    const view = render(<PeoplePanel t={t} />)
    fireEvent.click(await waitFor(() => view.getByText('Zed')))
    await waitFor(() => { expect(view.getByText('No notes with Zed yet.')).toBeTruthy() })
    fireEvent.change(view.getByLabelText('Note to Zed'), { target: { value: 'hello' } })
    fireEvent.click(view.getByRole('button', { name: 'Send' }))
    await waitFor(() => { expect(view.getByText('This person is not accepting notes from you.')).toBeTruthy() })
    expect((view.getByLabelText('Note to Zed') as HTMLTextAreaElement).value).toBe('hello')
  })

  it('shows why the pane could not load', async () => {
    stubRoutes({ '': new Error('The People service could not be reached. Check the connection and try again.') })
    const view = render(<PeoplePanel t={t} />)
    await waitFor(() => { expect(view.getByText('The People service could not be reached. Check the connection and try again.')).toBeTruthy() })
  })
})
