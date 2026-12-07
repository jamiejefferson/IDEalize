/**
 * Proof run (not a vitest spec): drive the People pane in a booted IDEalize
 * web app against the real People service, headlessly at 1280×840.
 *
 * It signs one account in through the pane with a one-time code, joins with a
 * name and a picture, sends a note to a second account, receives a note the
 * second account sends as its agent, checks the rail's unread dot comes and
 * goes, blocks and unblocks, runs the `idealize people` command, and signs
 * out. The request that would email the code is answered in the page, so no
 * mail is sent; the code itself must already be valid at the service.
 *
 * Usage:
 *   [PROOF_CHANNEL=chrome] BASE_URL=http://127.0.0.1:<port> OUT=<dir> SETTLE=<path to .idealize/proof-settle.mjs> \
 *   PEOPLE_ORIGIN=… PEOPLE_KEY=… PEOPLE_EMAIL=… PEOPLE_CODE=… PEER_EMAIL=… PEER_PASSWORD=… PEER_NAME=… \
 *     pnpm exec tsx packages/idealize/ui-bar/proof/people-proof.mts
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
// Resolved from apps/web's devDependency: the proof borrows the web e2e browser.
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'

const need = (name: string): string => {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`people-proof: set ${name}`)
  return value
}
const base = process.env.BASE_URL ?? 'http://127.0.0.1:3188'
const out = process.env.OUT ?? '.idealize/proof/people'
const origin = need('PEOPLE_ORIGIN')
const key = need('PEOPLE_KEY')
const email = need('PEOPLE_EMAIL')
const code = need('PEOPLE_CODE')
const peerName = need('PEER_NAME')
const { watchLaunch, settle, assertSettled } = await import(need('SETTLE')) as {
  watchLaunch: (page: unknown) => Promise<void>
  settle: (page: unknown, options: { ready: unknown }) => Promise<void>
  assertSettled: (page: unknown, label: string) => Promise<void>
}
await mkdir(out, { recursive: true })

const checks: string[] = []
const check = (label: string, pass: boolean, detail = ''): void => {
  checks.push(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail === '' ? '' : `  (${detail})`}`)
  if (!pass) process.exitCode = 1
}

/** The second account, straight at the service: what another person's app would send. */
const peer = await (async () => {
  const response = await fetch(`${origin}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'apikey': key, 'content-type': 'application/json' },
    body: JSON.stringify({ email: need('PEER_EMAIL'), password: need('PEER_PASSWORD') }),
  })
  const session = await response.json() as { access_token: string; user: { id: string } }
  const headers = { 'apikey': key, 'authorization': `Bearer ${session.access_token}`, 'content-type': 'application/json' }
  return {
    id: session.user.id,
    send: (recipient: string, body: string) => fetch(`${origin}/rest/v1/idealize_people_notes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ recipient, body, via_agent: 'Kit' }),
    }),
    /** Store a file under this account's folder and send the note that carries it. */
    sendFile: async (recipient: string, name: string, text: string): Promise<number> => {
      const path = `${session.user.id}/${recipient}/${crypto.randomUUID()}`
      const stored = await fetch(`${origin}/storage/v1/object/idealize-people-files/${path}`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/octet-stream' },
        body: text,
      })
      if (!stored.ok) return stored.status
      const note = await fetch(`${origin}/rest/v1/idealize_people_notes`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ recipient, body: name, file_path: path, file_name: name, file_size: text.length }),
      })
      return note.status
    },
    /** The files this account was sent: stored path and name, read as the recipient. */
    files: async (): Promise<{ file_path: string; file_name: string }[]> => {
      const response = await fetch(`${origin}/rest/v1/idealize_people_notes?recipient=eq.${session.user.id}&file_path=not.is.null&select=file_path,file_name`, { headers })
      return await response.json() as { file_path: string; file_name: string }[]
    },
    fetchFile: (path: string) => fetch(`${origin}/storage/v1/object/authenticated/idealize-people-files/${path}`, { headers }),
    received: async (): Promise<{ body: string; via_agent: string | null }[]> => {
      const response = await fetch(`${origin}/rest/v1/idealize_people_notes?recipient=eq.${session.user.id}&select=body,via_agent&order=created_at`, { headers })
      return await response.json() as { body: string; via_agent: string | null }[]
    },
  }
})()

const browser = await chromium.launch(process.env.PROOF_CHANNEL === undefined ? {} : { channel: process.env.PROOF_CHANNEL })
const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, deviceScaleFactor: 2, locale: 'en-GB' })
const page = await context.newPage()
const errors: string[] = []
page.on('pageerror', (error) => { errors.push(String(error)) })
// No mail leaves the proof: the code request is answered here.
await page.route('**/idealize/people/code', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }))

const shot = async (file: string): Promise<void> => {
  await page.waitForTimeout(500)
  await assertSettled(page, file)
  await page.screenshot({ path: join(out, file) })
}
const api = <T,>(path: string, body?: unknown): Promise<T> => page.evaluate(async ([path, body]) => {
  const response = await fetch(path as string, body === null
    ? undefined
    : { method: 'POST', headers: { 'x-idealize-auth': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return await response.json()
}, [path, body ?? null]) as Promise<T>

await watchLaunch(page)
await page.goto(base, { waitUntil: 'load' })
await settle(page, { ready: page.getByRole('button', { name: 'People', exact: true }) })
for (let i = 0; i < 5; i++) {
  if (await page.locator('[class*="scrim"]').count() === 0) break
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
}

// ── Signed out ────────────────────────────────────────────────────────────
await page.getByRole('button', { name: 'People', exact: true }).click()
await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 30_000 })
await shot('people-01-signed-out.png')

// ── The code, then the join form ──────────────────────────────────────────
await page.getByLabel('Email address').fill(email)
await page.getByRole('button', { name: 'Email me a code' }).click()
await page.getByLabel('Sign-in code').fill(code)
await shot('people-02-code.png')
await page.getByRole('button', { name: 'Sign in', exact: true }).click()
await page.getByLabel('Your name').waitFor({ timeout: 30_000 })
check('the real service accepts the code typed in the pane', true)
const before = await api<{ people: { name: string }[]; me?: unknown }>('/idealize/people')
check('signing in alone lists nobody: no profile until a name is saved', before.me === undefined)

// A picture: any image will do, so the proof uses a capture of the page.
const picture = join(out, 'people-picture-source.png')
await page.screenshot({ path: picture, clip: { x: 0, y: 0, width: 600, height: 400 } })
await page.locator('input[type="file"]').setInputFiles(picture)
await page.locator('img[src^="data:image/jpeg"]').waitFor({ timeout: 10_000 })
await page.getByLabel('Your name').fill('Proof A')
await shot('people-03-join.png')
await page.getByRole('button', { name: 'Join People' }).click()
await page.locator('[data-people-me]').waitFor({ timeout: 30_000 })
await page.getByText(peerName, { exact: true }).waitFor({ timeout: 30_000 })
await page.waitForFunction(() => document.querySelector<HTMLImageElement>('[data-people-me] img')?.complete === true, undefined, { timeout: 30_000 })
const loaded = await page.locator('[data-people-me] img').evaluate((image: HTMLImageElement) => image.naturalWidth)
check('the saved picture comes back from the service at 256px', loaded === 256, `naturalWidth ${String(loaded)}`)
const tag = await page.locator('[data-people-person]', { hasText: peerName }).locator('[data-people-tag]').textContent()
check('the directory shows the tag to write for the other person', tag === `@${peerName.split(' ')[0] ?? ''}`, String(tag))
await shot('people-04-directory.png')
const me = (await api<{ me: { id: string } }>('/idealize/people')).me.id

// ── Invite: the refusals, which send no email ─────────────────────────────
await page.getByRole('button', { name: 'Invite a colleague' }).click()
const inviteField = page.getByLabel('Their email address')
const inviteAnswer = async (address: string, expected: string): Promise<void> => {
  await inviteField.fill(address)
  await page.getByRole('button', { name: 'Send invitation' }).click()
  const shown = await page.getByText(expected).waitFor({ timeout: 30_000 }).then(() => true, () => false)
  check(`inviting ${address === email ? 'your own address' : address === need('PEER_EMAIL') ? 'someone who has joined' : address} is refused in words`, shown, expected)
}
await inviteAnswer(need('PEER_EMAIL'), 'That person is already in People.')
await shot('people-13-invite.png')
await inviteAnswer(email, 'That is your own address.')
await inviteAnswer('someone@example.com', 'IDEalize People is open to @example.com addresses.')
await page.getByRole('button', { name: 'Close', exact: true }).click()

// ── A note out ────────────────────────────────────────────────────────────
await page.getByText(peerName, { exact: true }).click()
await page.getByLabel(`Note to ${peerName}`).fill('The homepage draft is in the shared folder. Could you look before Thursday?')
await page.getByRole('button', { name: 'Send', exact: true }).click()
await page.locator('[data-people-notes] [data-mine]').first().waitFor({ timeout: 30_000 })
const arrived = await peer.received()
check('the note reaches the other account', arrived.some(note => note.body.startsWith('The homepage draft') && note.via_agent === null))
await page.getByRole('button', { name: '‹ People' }).click()
await page.locator('[data-people-me]').waitFor()

// ── A note in, sent by the other person's agent ───────────────────────────
const sent = await peer.send(me, 'Looked at it. The hero image is cropped on mobile, everything else reads well.')
check('the other account can send', sent.status === 201, `HTTP ${String(sent.status)}`)
await page.getByRole('button', { name: 'People, unread notes' }).waitFor({ timeout: 70_000 })
check('the rail button shows the unread dot', await page.getByRole('button', { name: 'People, unread notes' }).getAttribute('data-dot') === '')
await page.getByLabel('1 unread').waitFor({ timeout: 30_000 })
await shot('people-05-unread.png')
await page.getByText(peerName, { exact: true }).click()
await page.getByText(`From ${peerName}’s agent Kit`).waitFor({ timeout: 30_000 })
await page.getByRole('button', { name: 'People', exact: true }).waitFor({ timeout: 5000 })
check('opening the note clears the unread dot within 5 seconds', true)
await shot('people-06-thread.png')

// The whole thread must stay inside the pane, with the composer in view.
const fits = await page.evaluate(() => {
  const pane = document.querySelector('section[aria-label="People"]')!.getBoundingClientRect()
  const box = document.querySelector('section[aria-label="People"] textarea')!.getBoundingClientRect()
  return { ok: box.bottom <= pane.bottom + 1 && box.right <= pane.right + 1 && box.left >= pane.left - 1 && pane.bottom <= innerHeight + 1, box: [box.left, box.right, box.bottom], pane: [pane.left, pane.right, pane.bottom, innerHeight] }
})
check('the composer sits inside the pane', fits.ok, JSON.stringify(fits))

// ── Block: the service refuses the other account's next note ──────────────
await page.getByRole('button', { name: 'Block', exact: true }).click()
await page.getByRole('button', { name: 'Unblock' }).waitFor({ timeout: 30_000 })
const refused = await peer.send(me, 'One more thing')
check('a blocked sender is refused by the service', refused.status >= 400, `HTTP ${String(refused.status)} ${(await refused.text()).slice(0, 90)}`)
await shot('people-07-blocked.png')
await page.getByRole('button', { name: 'Unblock' }).click()
await page.getByRole('button', { name: 'Block', exact: true }).waitFor({ timeout: 30_000 })

// ── A file out ────────────────────────────────────────────────────────────
const brief = join(out, 'homepage-brief.txt')
await writeFile(brief, 'Homepage brief, second draft.\n')
await page.locator('section[aria-label="People"] input[type="file"]').setInputFiles(brief)
await page.locator('[data-people-attached]').waitFor({ timeout: 10_000 })
await page.getByLabel(`Note to ${peerName}`).fill('Here is the brief.')
await shot('people-11-file-attached.png')
await page.getByRole('button', { name: 'Send', exact: true }).click()
await page.locator('[data-people-file]').first().waitFor({ timeout: 30_000 })
const [stored] = await peer.files()
check('the file note reaches the other account with its name', stored?.file_name === 'homepage-brief.txt', stored?.file_name ?? 'none')
const fetched = stored === undefined ? undefined : await peer.fetchFile(stored.file_path)
check('the recipient reads the stored file', fetched?.ok === true && await fetched.text() === 'Homepage brief, second draft.\n', `HTTP ${String(fetched?.status)}`)
const outsider = await (async () => {
  const response = await fetch(`${origin}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'apikey': key, 'content-type': 'application/json' },
    body: JSON.stringify({ email: need('OUTSIDER_EMAIL'), password: need('OUTSIDER_PASSWORD') }),
  })
  const session = await response.json() as { access_token: string }
  return { apikey: key, authorization: `Bearer ${session.access_token}` }
})()
const peeked = await fetch(`${origin}/storage/v1/object/authenticated/idealize-people-files/${stored?.file_path ?? ''}`, { headers: outsider })
check('a third signed-in account is refused the stored file', !peeked.ok, `HTTP ${String(peeked.status)}`)
const listed = await fetch(`${origin}/rest/v1/idealize_people_notes?select=file_path&file_path=not.is.null`, { headers: outsider })
check('a third account sees no file notes', JSON.stringify(await listed.json()) === '[]')
const unsigned = await fetch(`${origin}/storage/v1/object/public/idealize-people-files/${stored?.file_path ?? ''}`)
check('the stored file has no public address', !unsigned.ok, `HTTP ${String(unsigned.status)}`)

// ── A file in, saved to Downloads ─────────────────────────────────────────
const pathed = await peer.sendFile(me, '../../feedback notes.txt', 'x')
check('the service refuses a file name that carries a path', pathed >= 400, `HTTP ${String(pathed)}`)
check('a file the person sent shows no Save link', await page.getByRole('button', { name: 'Save to Downloads' }).count() === 0)
const filed = await peer.sendFile(me, '.feedback notes.txt', 'Two changes on the hero, one on the footer.\n')
check('the other account can send a file', filed === 201, `HTTP ${String(filed)}`)
await page.getByRole('button', { name: 'Save to Downloads' }).waitFor({ timeout: 40_000 })
await page.getByRole('button', { name: 'Save to Downloads' }).click()
await page.getByText('Saved to Downloads as feedback notes.txt').waitFor({ timeout: 30_000 })
const downloads = need('DOWNLOADS')
const landed = await readFile(join(downloads, 'feedback notes.txt'), 'utf8').catch(() => '')
check('the received file lands in Downloads under a plain name', landed === 'Two changes on the hero, one on the footer.\n', (await readdir(downloads).catch(() => [])).join(', '))
await shot('people-12-file-saved.png')
// An address with no route falls through to the app's own page, never to a file's bytes.
const foreign = await page.evaluate(async () => (await fetch('/idealize/people/file?note=x')).headers.get('content-type') ?? '')
check('no route serves a received file to a page', foreign.startsWith('text/html'), foreign)
await page.getByRole('button', { name: '‹ People' }).click()

// ── What an agent reaches: names and a send, never a note ─────────────────
const names = await api<{ ok: boolean; info?: string }>('/idealize/comm', { command: 'people' })
check('`idealize people` lists the other person by name', names.ok && (names.info ?? '').split('\n').includes(JSON.stringify(peerName)), names.info ?? '')
const told = await api<{ ok: boolean; info?: string; error?: string }>('/idealize/comm', { command: 'people', target: peerName, body: 'Sent from the command.' })
check('`idealize people send` delivers', told.ok, told.info ?? told.error ?? '')
const tagged = await api<{ ok: boolean; info?: string; error?: string }>('/idealize/comm', { command: 'people', target: `@${peerName.split(' ')[0] ?? ''}`, body: 'Sent to a tag.' })
check('`idealize people send @tag` reaches the person the tag means', tagged.ok && (tagged.info ?? '').includes(JSON.stringify(peerName)), tagged.info ?? tagged.error ?? '')
check('the tagged note arrives', (await peer.received()).some(note => note.body === 'Sent to a tag.'))
const viaAgent = (await peer.received()).find(note => note.body === 'Sent from the command.')
check('a note sent by command is recorded under an agent name', typeof viaAgent?.via_agent === 'string' && viaAgent.via_agent !== '', viaAgent?.via_agent ?? 'none')

// ── Dark theme ────────────────────────────────────────────────────────────
await page.getByRole('button', { name: 'Appearance', exact: true }).click()
await page.getByRole('button', { name: 'Dark', exact: true }).click()
await page.getByRole('button', { name: 'People', exact: true }).click()
await page.getByText(peerName, { exact: true }).click()
await page.getByText(`From ${peerName}’s agent Kit`).waitFor({ timeout: 30_000 })
await shot('people-08-thread-dark.png')
await page.getByRole('button', { name: '‹ People' }).click()
await shot('people-09-directory-dark.png')
await page.getByRole('button', { name: 'Appearance', exact: true }).click()
await page.getByRole('button', { name: 'Light', exact: true }).click()

// ── Sign out ──────────────────────────────────────────────────────────────
await page.getByRole('button', { name: 'People', exact: true }).click()
await page.locator('[data-people-me]').click()
await shot('people-10-profile.png')
await page.getByRole('button', { name: 'Sign out' }).click()
await page.getByRole('button', { name: 'Email me a code' }).waitFor({ timeout: 30_000 })
const after = await api<{ signedIn: boolean }>('/idealize/people/status')
check('signing out ends the session on the host', !after.signedIn)

await browser.close()
check('no page errors', errors.length === 0, errors.join(' | ').slice(0, 300))
console.log(checks.join('\n'))
console.log(`wrote People proofs to ${out}`)
