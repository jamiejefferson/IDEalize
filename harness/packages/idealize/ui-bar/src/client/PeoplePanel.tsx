/**
 * The People pane: sign in with an emailed code, add a name and a picture,
 * then reach everyone else signed in. It talks to `@idealize/people`'s routes
 * under `/idealize/people`.
 *
 * - Signed out: the email field, then the code field.
 * - Signed in without a name: the profile form. Saving it is what lists the
 *   person to everyone else signed in, and the pane says so before they do.
 * - Signed in: the person's own row (opens the profile form), then everyone
 *   else with an unread count. A row opens that person's notes with a
 *   composer under them.
 *
 * A note someone sent is shown here and nowhere else. No chat reads it.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './PeoplePanel.module.css'

/** The bar namespace's bound translate seat, passed down as a plain prop. */
type BarTranslate = PropsLocale<'idealize-bar'>['t']

/** Mutating /idealize routes require the auth marker (host route fence). */
const HEADERS = { 'x-idealize-auth': '1', 'content-type': 'application/json' }
const BASE = '/idealize/people'
/** How often the open pane re-reads the directory and the open thread. */
const REFRESH_MS = 15_000
/** Raised on `window` when the unread count may have changed; the rail re-reads its dot on it. */
export const PEOPLE_CHANGED_EVENT = 'idealize:people-changed'
/** Largest file a note carries (`@idealize/people` `FILE_BYTES_LIMIT`). */
const FILE_BYTES_LIMIT = 20_971_520
/** Edge of the square a chosen picture is cut and scaled to. */
const AVATAR_EDGE = 256

interface Person {
  id: string
  name: string
  avatarVersion: number
}

interface PersonView extends Person {
  unread: number
  blocked: boolean
  tag?: string
}

interface Overview {
  configured: boolean
  signedIn: boolean
  email: string
  me?: Person
  people: PersonView[]
}

interface Note {
  id: string
  sender: string
  body: string
  viaAgent?: string
  createdAt: string
  file?: { name: string; size: number }
}

/**
 * One call to a People route.
 * @param path - the path under `/idealize/people`.
 * @param body - the JSON body; a call with one is a POST.
 * @returns the parsed answer.
 * @throws {Error} carrying the route's own words when it refuses.
 */
async function call<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BASE}${path}`, body === undefined ? undefined : { method: 'POST', headers: HEADERS, body: JSON.stringify(body) })
  const parsed = await response.json().catch(() => ({})) as T & { error?: string }
  if (!response.ok) throw new Error(parsed.error ?? `HTTP ${String(response.status)}`)
  return parsed
}

/**
 * Send a file to a person: the request body is the file and the fields ride the query.
 * @param to - the recipient's id.
 * @param file - the file.
 * @param body - the text to send with it.
 * @throws {Error} carrying the route's own words when it refuses.
 */
async function sendFile(to: string, file: File, body: string): Promise<void> {
  const query = new URLSearchParams({ to, name: file.name, body })
  const response = await fetch(`${BASE}/send-file?${query.toString()}`, {
    method: 'POST',
    headers: { 'x-idealize-auth': '1', 'content-type': 'application/octet-stream' },
    body: file,
  })
  if (response.ok) return
  const parsed = await response.json().catch(() => ({})) as { error?: string }
  throw new Error(parsed.error ?? `HTTP ${String(response.status)}`)
}

/** A file's size in the largest unit that keeps it above one. */
function sizeOf(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`
  if (bytes >= 1024) return `${String(Math.round(bytes / 1024))} KB`
  return `${String(bytes)} B`
}

const detailOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Cut a picture to a centred square, scale it to 256px and encode it as base64 JPEG. */
async function encodeAvatar(blob: Blob): Promise<string> {
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    await new Promise((resolve, reject) => {
      image.onload = resolve
      image.onerror = reject
      image.src = url
    })
    const edge = Math.min(image.naturalWidth, image.naturalHeight)
    const canvas = document.createElement('canvas')
    canvas.width = AVATAR_EDGE
    canvas.height = AVATAR_EDGE
    canvas.getContext('2d')?.drawImage(
      image, (image.naturalWidth - edge) / 2, (image.naturalHeight - edge) / 2, edge, edge, 0, 0, AVATAR_EDGE, AVATAR_EDGE,
    )
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85)
    return dataUrl.slice(dataUrl.indexOf(',') + 1)
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * One piece of work at a time, with the reason the last one failed.
 * @returns whether work is under way, the failure line and its setter, and the runner.
 */
function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (failure) {
      setError(detailOf(failure))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, setError, run }
}

/** A person's picture, or their initial when they have none. */
function Avatar({ person, large }: { person: Person; large?: boolean }) {
  return person.avatarVersion > 0
    ? <img className={css.avatar} data-large={large === true ? '' : undefined} src={`${BASE}/avatar?id=${person.id}&v=${String(person.avatarVersion)}`} alt="" />
    : <span className={css.avatar} data-large={large === true ? '' : undefined} aria-hidden="true">{person.name.trim().charAt(0).toUpperCase()}</span>
}

/** The two-step sign-in: the address, then the emailed code. */
/** The invite form under the directory: one address, one email sent by the service. */
function Invite({ t }: { t: BarTranslate }) {
  const [open, setOpen] = useState(false)
  const [email, setEmail] = useState('')
  const [sentTo, setSentTo] = useState('')
  const { busy, error, run } = useAction()

  const send = (): Promise<void> => run(async () => {
    setSentTo('')
    const answer = await call<{ email: string }>('/invite', { email })
    setSentTo(answer.email)
    setEmail('')
  })

  if (!open) {
    return <button type="button" className={css.link} data-people-invite="" onClick={() => { setOpen(true) }}>{t('people.invite')}</button>
  }
  return (
    <form
      className={css.form}
      data-people-invite=""
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      <p className={css.muted}>{t('people.inviteIntro')}</p>
      <input
        className={css.field}
        type="email"
        value={email}
        placeholder={t('people.inviteEmailPlaceholder')}
        aria-label={t('people.inviteEmail')}
        autoFocus
        onChange={(event) => { setEmail(event.target.value) }}
      />
      <div className={css.actions}>
        <button type="submit" className={css.primary} disabled={busy || email.trim() === ''}>{t('people.inviteSend')}</button>
        <button type="button" className={css.link} onClick={() => { setOpen(false) }}>{t('people.inviteClose')}</button>
      </div>
      <p className={css.status} data-level={error === '' ? 'ok' : 'error'} role="status">
        {error !== '' ? error : sentTo === '' ? '' : t('people.inviteSent', { email: sentTo })}
      </p>
    </form>
  )
}

function SignIn({ t, onDone }: { t: BarTranslate; onDone: () => Promise<void> }) {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [sentTo, setSentTo] = useState('')
  const { busy, error, setError, run } = useAction()

  const requestCode = (): Promise<void> => run(async () => {
    await call('/code', { email })
    setSentTo(email.trim())
  })
  const verify = (): Promise<void> => run(async () => {
    await call('/verify', { email: sentTo, code })
    await onDone()
  })

  return (
    <form
      className={css.form}
      onSubmit={(event) => {
        event.preventDefault()
        void (sentTo === '' ? requestCode() : verify())
      }}
    >
      <p className={css.intro}>{t('people.intro')}</p>
      {sentTo === ''
        ? (
          <>
            <input
              className={css.field}
              type="email"
              value={email}
              placeholder={t('people.emailPlaceholder')}
              aria-label={t('people.email')}
              autoComplete="email"
              onChange={(event) => { setEmail(event.target.value) }}
            />
            <button type="submit" className={css.primary} disabled={busy || email.trim() === ''}>{t('people.sendCode')}</button>
          </>
        )
        : (
          <>
            <p className={css.muted}>{t('people.codeSent', { email: sentTo })}</p>
            <input
              className={css.field}
              inputMode="numeric"
              value={code}
              placeholder={t('people.codePlaceholder')}
              aria-label={t('people.code')}
              autoComplete="one-time-code"
              autoFocus
              onChange={(event) => { setCode(event.target.value) }}
            />
            <div className={css.actions}>
              <button type="submit" className={css.primary} disabled={busy || code.trim() === ''}>{t('people.signIn')}</button>
              <button type="button" className={css.link} onClick={() => { setSentTo(''); setCode(''); setError('') }}>{t('people.changeEmail')}</button>
            </div>
          </>
        )}
      <p className={css.status} data-level="error" role="status">{error}</p>
    </form>
  )
}

/** The profile form: name, picture and sign out. A first save lists the person to everyone signed in. */
function Profile({ t, overview, onDone, onClose }: {
  t: BarTranslate
  overview: Overview
  onDone: () => Promise<void>
  onClose: (() => void) | undefined
}) {
  const [name, setName] = useState(overview.me?.name ?? '')
  const [picture, setPicture] = useState<string | null>(null)
  const { busy, error, setError, run } = useAction()
  const fileInput = useRef<HTMLInputElement | null>(null)
  const joined = overview.me !== undefined

  const choose = async (blob: Blob | undefined): Promise<void> => {
    if (blob === undefined) return
    try {
      setPicture(await encodeAvatar(blob))
      setError('')
    } catch {
      // The browser could not decode the file as an image.
      setError(t('people.badImage'))
    }
  }
  const save = (): Promise<void> => run(async () => {
    await call('/profile', { name, ...picture === null ? {} : { avatar: picture } })
    await onDone()
    onClose?.()
  })
  const signOut = (): Promise<void> => run(async () => {
    await call('/signout', {})
    await onDone()
  })

  return (
    <form className={css.form} onSubmit={(event) => { event.preventDefault(); void save() }}>
      <p className={css.intro}>{t(joined ? 'people.visible' : 'people.joinIntro')}</p>
      <div className={css.pictureRow}>
        {picture !== null
          ? <img className={css.avatar} data-large="" src={`data:image/jpeg;base64,${picture}`} alt="" />
          : <Avatar person={overview.me ?? { id: '', name: name.trim() === '' ? '?' : name, avatarVersion: 0 }} large />}
        <button type="button" className={css.outline} disabled={busy} onClick={() => { fileInput.current?.click() }}>{t('people.choosePicture')}</button>
        <input
          ref={fileInput}
          className={css.fileInput}
          type="file"
          accept="image/*"
          aria-label={t('people.choosePicture')}
          onChange={(event) => {
            void choose(event.target.files?.[0])
            event.target.value = ''
          }}
        />
      </div>
      <input
        className={css.field}
        value={name}
        maxLength={60}
        placeholder={t('people.namePlaceholder')}
        aria-label={t('people.name')}
        onChange={(event) => { setName(event.target.value) }}
      />
      <div className={css.actions}>
        <button type="submit" className={css.primary} disabled={busy || name.trim() === ''}>{t(joined ? 'people.save' : 'people.join')}</button>
        {onClose !== undefined && <button type="button" className={css.link} onClick={onClose}>{t('people.cancel')}</button>}
      </div>
      <p className={css.muted}>{t('people.signedInAs', { email: overview.email })}</p>
      <button type="button" className={css.link} disabled={busy} onClick={() => { void signOut() }}>{t('people.signOut')}</button>
      <p className={css.status} data-level="error" role="status">{error}</p>
    </form>
  )
}

/** One person's notes, oldest first, with the composer under them. */
function Thread({ t, person, me, onBack, onChanged }: {
  t: BarTranslate
  person: PersonView
  me: Person
  onBack: () => void
  onChanged: () => Promise<void>
}) {
  const [notes, setNotes] = useState<Note[] | null>(null)
  const [text, setText] = useState('')
  const [attached, setAttached] = useState<File | null>(null)
  const [saved, setSaved] = useState<Record<string, string>>({})
  const { busy, error, setError, run } = useAction()
  const end = useRef<HTMLDivElement | null>(null)
  const fileInput = useRef<HTMLInputElement | null>(null)
  const count = notes?.length ?? 0

  const load = useCallback(async (): Promise<void> => {
    try {
      const answer = await call<{ notes: Note[] }>(`/thread?with=${person.id}`)
      setNotes(answer.notes)
      if (answer.notes.some(note => note.sender === person.id)) {
        await call('/read', { from: person.id })
        await onChanged()
      }
    } catch (failure) {
      setError(detailOf(failure))
    }
  }, [person.id, onChanged])

  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load() }, REFRESH_MS)
    return () => { clearInterval(timer) }
  }, [load])

  // A new note is at the foot of the list; bring it into view.
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [count])

  const send = (): Promise<void> => run(async () => {
    if (attached === null) await call('/send', { to: person.id, body: text })
    else await sendFile(person.id, attached, text)
    setText('')
    setAttached(null)
    await load()
  })
  const attach = (file: File | undefined): void => {
    if (file === undefined) return
    if (file.size > FILE_BYTES_LIMIT) {
      setError(t('people.fileTooBig'))
      return
    }
    setError('')
    setAttached(file)
  }
  const save = (note: Note): Promise<void> => run(async () => {
    const answer = await call<{ name: string }>('/save', { note: note.id })
    setSaved(before => ({ ...before, [note.id]: answer.name }))
  })
  const ready = text.trim() !== '' || attached !== null
  const toggleBlock = (): Promise<void> => run(async () => {
    await call('/block', { id: person.id, blocked: !person.blocked })
    await onChanged()
  })

  return (
    <div className={css.thread}>
      <div className={css.threadHead}>
        <button type="button" className={css.link} onClick={onBack}>{t('people.back')}</button>
        <Avatar person={person} />
        <strong className={css.name}>{person.name}</strong>
        <button type="button" className={css.link} disabled={busy} onClick={() => { void toggleBlock() }}>
          {t(person.blocked ? 'people.unblock' : 'people.block')}
        </button>
      </div>
      <div className={css.notes} data-people-notes="">
        {notes !== null && notes.length === 0 && <p className={css.muted}>{t('people.threadEmpty', { name: person.name })}</p>}
        {notes?.map((note) => {
          const mine = note.sender !== person.id
          return (
            <div key={note.id} className={css.note} data-mine={mine ? '' : undefined}>
              {note.viaAgent !== undefined && (
                <span className={css.via}>
                  {mine ? t('people.viaOwnAgent', { agent: note.viaAgent }) : t('people.viaAgent', { name: person.name, agent: note.viaAgent })}
                </span>
              )}
              {(note.file === undefined || note.body !== note.file.name) && <p className={css.body}>{note.body}</p>}
              {note.file !== undefined && (
                <div className={css.file} data-people-file={note.id}>
                  <span className={css.fileName}>{note.file.name}</span>
                  <span className={css.via}>{sizeOf(note.file.size)}</span>
                  {!mine && saved[note.id] === undefined && (
                    <button type="button" className={css.link} disabled={busy} onClick={() => { void save(note) }}>{t('people.saveFile')}</button>
                  )}
                  {saved[note.id] !== undefined && <span className={css.via} role="status">{t('people.savedFile', { name: saved[note.id] })}</span>}
                </div>
              )}
              <time className={css.time} dateTime={note.createdAt}>
                {new Date(note.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
              </time>
            </div>
          )
        })}
        <div ref={end} />
      </div>
      {person.blocked && <p className={css.muted}>{t('people.blocked', { name: person.name })}</p>}
      <form className={css.composer} onSubmit={(event) => { event.preventDefault(); void send() }}>
        <textarea
          className={css.text}
          rows={3}
          value={text}
          maxLength={4000}
          placeholder={t('people.notePlaceholder', { name: person.name })}
          aria-label={t('people.note', { name: person.name })}
          onChange={(event) => { setText(event.target.value) }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && ready) {
              event.preventDefault()
              void send()
            }
          }}
        />
        {attached !== null && (
          <div className={css.file} data-people-attached="">
            <span className={css.fileName}>{attached.name}</span>
            <span className={css.via}>{sizeOf(attached.size)}</span>
            <button type="button" className={css.link} onClick={() => { setAttached(null) }}>{t('people.removeFile')}</button>
          </div>
        )}
        <div className={css.actions}>
          <button type="submit" className={css.primary} disabled={busy || !ready}>{t('people.send')}</button>
          <button type="button" className={css.link} disabled={busy} onClick={() => { fileInput.current?.click() }}>{t('people.attach')}</button>
          <input
            ref={fileInput}
            className={css.fileInput}
            type="file"
            aria-label={t('people.attach')}
            onChange={(event) => {
              attach(event.target.files?.[0])
              event.target.value = ''
            }}
          />
          <span className={css.muted}>{t('people.fromYou', { name: me.name })}</span>
        </div>
      </form>
      <p className={css.status} data-level="error" role="status">{error}</p>
    </div>
  )
}

/**
 * Render the People pane.
 * @param props.t - the bar namespace's bound translate.
 * @returns the pane element tree.
 */
export function PeoplePanel({ t }: { t: BarTranslate }) {
  const [overview, setOverview] = useState<Overview | null>(null)
  const [error, setError] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    try {
      setOverview(await call<Overview>(''))
      setError('')
      window.dispatchEvent(new Event(PEOPLE_CHANGED_EVENT))
    } catch (failure) {
      setError(detailOf(failure))
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load() }, REFRESH_MS)
    return () => { clearInterval(timer) }
  }, [load])

  const open = overview?.people.find(person => person.id === openId)
  let content
  if (overview === null) {
    content = <p className={css.muted}>{error === '' ? t('people.loading') : ''}</p>
  } else if (!overview.configured) {
    content = <p className={css.intro}>{t('people.unavailable')}</p>
  } else if (!overview.signedIn) {
    content = <SignIn t={t} onDone={load} />
  } else if (overview.me === undefined || editing) {
    const close = overview.me === undefined ? undefined : () => { setEditing(false) }
    content = <Profile t={t} overview={overview} onDone={load} onClose={close} />
  } else if (open !== undefined) {
    const back = (): void => {
      setOpenId(null)
      void load()
    }
    content = <Thread key={open.id} t={t} person={open} me={overview.me} onBack={back} onChanged={load} />
  } else {
    const me = overview.me
    content = (
      <>
        <button type="button" className={css.row} data-people-me="" onClick={() => { setEditing(true) }}>
          <Avatar person={me} />
          <span className={css.name}>{me.name}</span>
          <span className={css.muted}>{t('people.you')}</span>
        </button>
        <p className={css.muted}>{t('people.agentsNote')}</p>
        {overview.people.length === 0 && <p className={css.intro}>{t('people.empty')}</p>}
        {overview.people.length > 0 && <p className={css.muted}>{t('people.tagHint')}</p>}
        <ul className={css.list}>
          {overview.people.map(person => (
            <li key={person.id}>
              <button type="button" className={css.row} data-people-person={person.id} onClick={() => { setOpenId(person.id) }}>
                <Avatar person={person} />
                <span className={css.name}>{person.name}</span>
                {person.tag !== undefined && person.tag !== '' && <span className={css.tag} data-people-tag="">@{person.tag}</span>}
                {person.unread > 0 && <span className={css.badge} aria-label={t('people.unread', { count: person.unread })}>{person.unread}</span>}
              </button>
            </li>
          ))}
        </ul>
        <Invite t={t} />
      </>
    )
  }

  return (
    <section className={css.root} aria-label={t('bar.people')}>
      {content}
      {overview === null || open === undefined ? <p className={css.status} data-level="error" role="status">{error}</p> : null}
    </section>
  )
}
