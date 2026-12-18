/**
 * Proof run (not a vitest spec) for the Files pane's Cloud Sync tab: boot the
 * REAL assembled IDEalize app on scratch data with a list of three Drive files
 * already in place, two of them downloaded, open Files, open Cloud Sync, open
 * one, add one to the project, hide one, and read each state back off the
 * app's own layout.
 *
 * The list and the download are not run against Drive here: the scratch HOME
 * has no Claude sign-in, so both are proven separately against a real Drive
 * account. The run does open the file not yet downloaded, and presses Get files,
 * to show the line a person reads when Claude Code cannot start.
 *
 * Isolation is the Files viewer proof's: `DSH_HOME` and `HOME` sit inside one
 * temporary directory, the calling shell's `DSH_*`, `IDEALIZE_*` and `CLAUDE*`
 * variables are dropped, and the browser is headless.
 *
 * Usage: OUT=.idealize/proof/cloud-sync pnpm exec tsx packages/idealize/ui-bar/proof/cloud-sync-proof.mts
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Resolved from apps/web's devDependency: the proof borrows the web e2e browser.
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'
import type { Response } from '../../../../apps/web/node_modules/playwright/index.mjs'
import { assertSettled, settle, watchLaunch } from '../../../../.idealize/proof-settle.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof/cloud-sync'
await mkdir(out, { recursive: true })

// ── Isolation, verified before anything is written ─────────────────────────
// realpath: the Files pane names rows by the resolved path (/private/var/…).
const root = await realpath(await mkdtemp(join(tmpdir(), 'idealize-cloud-sync-proof-')))
const home = join(root, 'home')
const dshHome = join(root, 'dsh-home')
const projectDir = join(root, 'project')
for (const dir of [home, dshHome, projectDir]) await mkdir(dir, { recursive: true })

/** The calling shell's environment without anything the live app exported. */
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(DSH_|IDEALIZE_|CLAUDE)/.test(key)),
)
const launchToken = randomBytes(32).toString('hex')
const env: Record<string, string | undefined> = {
  ...inherited,
  HOME: home,
  DSH_HOME: dshHome,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  IDEALIZE_SKIP_TOUR: '1',
  PROOF_LAUNCH_TOKEN: launchToken,
}
if (env.DSH_HOME?.startsWith(root) !== true || env.HOME?.startsWith(root) !== true) {
  throw new Error('refusing to run: DSH_HOME and HOME must both be inside the scratch root')
}
const leaked = Object.keys(env).filter(key => /^(DSH_|IDEALIZE_)/.test(key) && !['DSH_HOME', 'IDEALIZE_SKIP_TOUR'].includes(key))
if (leaked.length > 0) throw new Error(`refusing to run: the live app's variables would reach the scratch host: ${leaked.join(', ')}`)
console.log(`isolated: HOME=${String(env.HOME)}`)
console.log(`isolated: DSH_HOME=${String(env.DSH_HOME)}`)

// ── A list of three Drive files, two of them downloaded ────────────────────
const holding = join(dshHome, 'idealize', 'cloudsync', 'google-drive')
await mkdir(join(holding, 'files'), { recursive: true })
const NOTE = 'Kick-off notes.md'
const SHEET = 'Budget.csv'
await writeFile(join(holding, 'files', NOTE), '# Kick-off notes\n\nPulled from Drive for the proof.\n')
await writeFile(join(holding, 'files', SHEET), 'item,cost\nvenue,1200\n')
const NOTE_TITLE = 'Kick-off notes'
const SHEET_TITLE = 'Budget'
const DECK_TITLE = 'Studio deck with a long name that has to wrap inside a narrow Files pane'
const GOOGLE = 'application/vnd.google-apps.'
await writeFile(join(holding, 'index.json'), JSON.stringify({
  pulledAt: '2026-12-12T09:00:00.000Z',
  files: [
    { id: 'note1', title: NOTE_TITLE, type: `${GOOGLE}document`, modified: '2026-12-12T08:30:00Z', name: NOTE, size: 52, added: [] },
    { id: 'sheet1', title: SHEET_TITLE, type: `${GOOGLE}spreadsheet`, modified: '2026-12-11T16:00:00Z', name: SHEET, size: 22, added: [] },
    { id: 'deck1', title: DECK_TITLE, type: `${GOOGLE}presentation`, modified: '2026-12-10T10:00:00Z', added: [] },
  ],
}))
await writeFile(join(projectDir, 'README.md'), '# Proof project\n')

// ── The host, with its launch gate shut ────────────────────────────────────
// The packaged app's main process places the token on globalThis before the
// harness boots (dsh-plugin-desktop launch-gate.ts); this preload does the same.
const gate = join(root, 'launch-gate.mjs')
await writeFile(gate, "globalThis[Symbol.for('idealize.launch-token')] = process.env.PROOF_LAUNCH_TOKEN\n")
/** What a caller outside the browser sends to pass the gate as the app. */
const asApp = { 'x-idealize-key': launchToken }

/** A port the OS has just confirmed is free. */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => { resolve(port) })
    })
  })
}

/** Boot `dsh --profile idealize` and wait for an IDEalize route and the RPC channel to answer. */
async function boot(port: number): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ['--import', gate, '--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'idealize', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  child.stderr?.on('data', (chunk: Buffer) => { process.stderr.write(`  host! ${chunk.toString()}`) })
  const deadline = Date.now() + 180_000
  for (;;) {
    if (child.exitCode !== null) throw new Error(`the host exited with ${String(child.exitCode)} before it listened (its last words are above; a missing frontend needs pnpm run build:web)`)
    if (Date.now() > deadline) throw new Error('the host never started listening')
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/idealize/spaces`, { headers: asApp })
      if (response.ok && Array.isArray((await response.json() as { spaces?: unknown }).spaces)) {
        const probe = await fetch(`http://127.0.0.1:${String(port)}/api/workspace.list`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...asApp },
          body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'workspace.list', payload: {} }),
        })
        if (probe.ok) return child
      }
    } catch {
      // Not listening yet; the loop is the wait.
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
}

/** Stop a booted host and wait for it to exit. */
async function stop(child: ChildProcess): Promise<void> {
  child.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 10_000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

const port = await freePort()
const host = await boot(port)
const base = `http://127.0.0.1:${String(port)}`
console.log(`app: ${base}`)

// The gate is shut: a caller with no token is refused, so the cookie below is what lets the app in.
const bare = await fetch(`${base}/idealize/spaces`)
console.log(`gate: a request without the launch token gets ${String(bare.status)}`)
if (bare.status !== 401) throw new Error(`the launch gate is not shut (got ${String(bare.status)}); the cookie finding would mean nothing`)

const created = await fetch(new URL('/api/workspace.create', base), {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...asApp },
  body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'workspace.create', payload: { path: projectDir } }),
})
console.log(`workspace.create: ${String(created.status)}`)

const browser = await chromium.launch({ headless: true }).catch(async (error: unknown) => {
  // A browser that never starts must not leave the scratch host running.
  await stop(host)
  throw error
})
const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, deviceScaleFactor: 2, locale: 'en-GB' })
// The cookie the packaged app's windows carry, with the same attributes.
await context.addCookies([{ name: 'idealize_launch', value: launchToken, url: `${base}/`, httpOnly: true, sameSite: 'Strict' }])
const page = await context.newPage()
const errors: string[] = []
page.on('pageerror', (error) => { errors.push(String(error)) })

// Handing a file to another Mac app must never happen in a proof: answer the
// route here and count the calls. Old code calls it for every film it is shown.
const handedOff: string[] = []
await page.route('**/idealize/bar/open', async (route) => {
  handedOff.push(route.request().postData() ?? '')
  await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"proof":"intercepted"}' })
})

/** Every answer the raw route gave, in order. */
interface RawAnswer { file: string; status: number; type: string; range: string | null; asked: string | null; cookie: boolean; csp: string | null; frame: boolean }
const raw: RawAnswer[] = []
page.on('response', (response: Response) => {
  const url = new URL(response.url())
  if (url.pathname !== '/idealize/bar/raw') return
  const request = response.request()
  void request.allHeaders().then((sent) => {
    const headers = response.headers()
    raw.push({
      file: (url.searchParams.get('path') ?? '').split('/').pop() ?? '',
      status: response.status(),
      type: headers['content-type'] ?? '',
      range: headers['content-range'] ?? null,
      asked: sent.range ?? null,
      cookie: (sent.cookie ?? '').includes('idealize_launch='),
      csp: headers['content-security-policy'] ?? null,
      frame: request.frame() !== page.mainFrame(),
    })
  }).catch(() => undefined)
})
/** The raw route's answers for one file. */
const rawFor = (file: string): RawAnswer[] => raw.filter(answer => answer.file === file)

const passes: string[] = []
const failures: string[] = []
/** Record one expectation and carry on, so a failed state still leaves the others on record. */
function expect(ok: boolean, what: string): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`)
  ;(ok ? passes : failures).push(what)
}
/** Run one state's checks; a thrown wait is that state's failure and the run goes on. */
async function state(name: string, run: () => Promise<void>): Promise<void> {
  console.log(`\n${name}`)
  try {
    await run()
  } catch (error) {
    expect(false, `${name}: ${error instanceof Error ? error.message.split('\n')[0] ?? '' : String(error)}`)
  }
  await page.screenshot({ path: join(out, `cloud-sync-${name}.png`) })
}

/** Release the browser and the host whatever the outcome. */
async function teardown(): Promise<void> {
  await browser.close().catch(() => undefined)
  await stop(host).catch(() => undefined)
}
process.on('uncaughtException', (error) => {
  console.error(error)
  void teardown().then(() => { process.exit(1) })
})
process.on('unhandledRejection', (reason) => {
  console.error(reason)
  void teardown().then(() => { process.exit(1) })
})

const files = page.locator('[data-idealize-surface="files"]')
const cloud = files.locator('[data-cloud-sync]')

await watchLaunch(page)
await page.goto(base, { waitUntil: 'load' })
await settle(page, { ready: page.getByRole('button', { name: 'Files', exact: true }) })
for (let attempt = 0; attempt < 8; attempt++) {
  if (await page.locator('[class*="scrim"]').count() === 0) break
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
}
const later = page.getByRole('button', { name: 'Configure later' })
if (await later.isVisible()) await later.click()

await page.getByRole('button', { name: 'Files', exact: true }).first().click()
await files.locator(`[data-path="${join(projectDir, 'README.md')}"]`).waitFor({ timeout: 30_000 })
await assertSettled(page, 'files-pane')

await state('1-tab', async () => {
  const tabs = await files.locator('[role="tablist"]').first().locator('[role="tab"]').allTextContents()
  console.log(`  tabs: ${JSON.stringify(tabs)}`)
  expect(tabs.map(text => text.trim()).join('|').endsWith('Skills|Cloud Sync'), `Cloud Sync sits straight after Skills: ${JSON.stringify(tabs)}`)
  await files.locator('[data-tab="cloudSync"]').click()
  await cloud.locator('[data-cloud-file]').first().waitFor({ timeout: 15_000 })
  expect(await files.locator('[data-tab="cloudSync"]').getAttribute('aria-selected') === 'true', 'the Cloud Sync tab reads as selected')
  const strip = await files.locator('[role="tablist"]').first().boundingBox()
  const tab = await files.locator('[data-tab="cloudSync"]').boundingBox()
  expect(strip !== null && tab !== null && tab.x >= strip.x - 0.5 && tab.x + tab.width <= strip.x + strip.width + 0.5, `the tab's whole name is in view: ${JSON.stringify(tab)} in ${JSON.stringify(strip)}`)
  expect(await files.locator('[data-kind]').count() === 0, 'the second row of tabs is gone')
  expect(await cloud.locator('input, [data-cloud-folder]').count() === 0, 'the pane asks for no Drive folder')
  const sentence = await cloud.locator('[data-cloud-ask]').evaluate(node => [...node.children].map(part => part instanceof HTMLSelectElement ? part.selectedOptions[0]?.textContent : part.textContent).join(' '))
  expect(sentence === 'Get the last 10 files from Google Docs', `the request reads as a sentence: ${JSON.stringify(sentence)}`)
  const places = await cloud.locator('[data-cloud-from] option').allTextContents()
  expect(places.join('|') === 'Google Drive|Google Docs|Google Sheets|Google Slides', `the places on offer: ${JSON.stringify(places)}`)
  expect(await cloud.getByRole('button', { name: 'Get files' }).isVisible(), 'the Get files action shows')
  const names = await cloud.locator('[data-cloud-file]').evaluateAll(rows => rows.map(row => row.getAttribute('data-cloud-file')))
  expect(JSON.stringify(names) === JSON.stringify([NOTE_TITLE, SHEET_TITLE, DECK_TITLE]), `the three latest files are listed by their Drive titles: ${JSON.stringify(names)}`)
  const meta = (await cloud.locator(`[data-cloud-file="${NOTE_TITLE}"] button`).first().textContent() ?? '').trim()
  expect(meta.includes('12 Dec'), `a row shows when the file last changed: ${JSON.stringify(meta)}`)
  // Nothing is clipped: every row's controls sit inside the pane.
  const pane = await cloud.boundingBox()
  const boxes = await cloud.locator('[data-cloud-file] button, [data-cloud-file] select, [data-cloud-ask] select, [data-cloud-pull]').evaluateAll(nodes => nodes.map((node) => {
    const box = node.getBoundingClientRect()
    return { left: box.left, right: box.right, width: box.width }
  }))
  const inside = pane !== null && boxes.every(box => box.width > 0 && box.left >= pane.x - 0.5 && box.right <= pane.x + pane.width + 0.5)
  expect(inside, `every control sits inside the pane (${String(boxes.length)} controls, pane ${JSON.stringify(pane)})`)
})

await state('2-open', async () => {
  await cloud.locator(`[data-cloud-file="${NOTE_TITLE}"] button`).first().click()
  const viewer = page.locator('[data-viewer-body]')
  await viewer.getByText('Pulled from Drive for the proof.').waitFor({ timeout: 15_000 })
  expect(true, 'a downloaded Google Doc opens in the viewer')
})

await state('3-add', async () => {
  const row = cloud.locator(`[data-cloud-file="${NOTE_TITLE}"]`)
  const options = await row.locator('select option').allTextContents()
  console.log(`  projects offered: ${JSON.stringify(options)}`)
  expect(options.length === 2 && options[0] === 'Add to project…', `the menu offers the open project: ${JSON.stringify(options)}`)
  await row.locator('select').selectOption({ index: 1 })
  await row.getByText(/Added to /u).waitFor({ timeout: 15_000 })
  const landed = await readFile(join(projectDir, NOTE), 'utf8').catch(() => '')
  expect(landed.startsWith('# Kick-off notes'), `the file is in the project folder: ${join(projectDir, NOTE)}`)
  expect((await stat(join(holding, 'files', NOTE))).isFile(), 'the downloaded copy stays in Cloud Sync')
  expect((await row.locator('select').inputValue()) === '', 'the menu goes back to "Add to project…"')
  // The name's own text, measured: the tab's box carries padding that may sit at the strip's scrolled edge.
  const strip = await files.locator('[role="tablist"]').first().boundingBox()
  const label = await files.locator('[data-tab="cloudSync"]').evaluate((node) => {
    const range = document.createRange()
    range.selectNodeContents(node)
    const box = range.getBoundingClientRect()
    return { x: box.x, width: box.width }
  })
  expect(strip !== null && label.x >= strip.x - 0.5 && label.x + label.width <= strip.x + strip.width + 0.5, `the tab's whole name is still in view after the list redraws: ${JSON.stringify(label)} in ${JSON.stringify(strip)}`)
})

await state('4-hide', async () => {
  const hide = cloud.locator(`[data-cloud-file="${SHEET_TITLE}"] [data-cloud-remove]`)
  expect((await hide.textContent() ?? '').trim() === 'Hide', 'the row\'s action reads Hide')
  await hide.click()
  await cloud.locator(`[data-cloud-file="${SHEET_TITLE}"]`).waitFor({ state: 'detached', timeout: 15_000 })
  expect(await stat(join(holding, 'files', SHEET)).then(() => false, () => true), 'the hidden file\'s copy is gone from the holding folder')
  expect(await cloud.locator('[data-cloud-file]').count() === 2, 'two files are left in the list')
})

await state('5-open-not-downloaded', async () => {
  const row = cloud.locator(`[data-cloud-file="${DECK_TITLE}"]`)
  expect(await row.getAttribute('data-cloud-fetched') === null, 'the deck has not come down from Drive yet')
  await row.locator('button').first().click()
  await row.getByText('Downloading from Drive…').waitFor({ timeout: 5_000 })
  expect(true, 'opening a file not yet downloaded says it is downloading')
  const alert = cloud.locator('[data-cloud-error]')
  await alert.waitFor({ timeout: 90_000 })
  const text = (await alert.textContent() ?? '').trim()
  console.log(`  the line: ${JSON.stringify(text)}`)
  expect(text.length > 0 && !text.includes('undefined'), 'a download that cannot run says why')
  expect(await row.getByText('Downloading from Drive…').count() === 0, 'the row stops saying it is downloading')
  const pane = await cloud.boundingBox()
  const title = await row.locator('button').first().boundingBox()
  expect(pane !== null && title !== null && title.x + title.width <= pane.x + pane.width + 0.5, `the long title wraps inside the pane: ${JSON.stringify(title)}`)
})

await state('6-project-tab', async () => {
  await files.locator('[data-tab="project"]').click()
  await files.locator(`[data-path="${join(projectDir, NOTE)}"]`).waitFor({ timeout: 15_000 })
  expect(true, 'the added file shows under This project')
  expect(await files.locator('[data-cloud-sync]').count() === 0, 'leaving the tab brings the folder tree back')
})

await state('7-get-without-claude', async () => {
  await files.locator('[data-tab="cloudSync"]').click()
  await cloud.locator('[data-cloud-count]').selectOption('25')
  await cloud.locator('[data-cloud-from]').selectOption('sheets')
  await cloud.locator('[data-cloud-pull]').click()
  const alert = cloud.locator('[data-cloud-error]')
  await alert.waitFor({ timeout: 90_000 })
  const text = (await alert.textContent() ?? '').trim()
  console.log(`  the line: ${JSON.stringify(text)}`)
  expect(text.length > 0 && !text.includes('undefined'), 'a request that cannot run says why')
  expect(await cloud.locator('[data-cloud-file]').count() === 2, 'the files already listed stay listed')
  await files.locator('[data-tab="project"]').click()
  await files.locator('[data-tab="cloudSync"]').click()
  await cloud.locator('[data-cloud-ask]').waitFor()
  expect(await cloud.locator('[data-cloud-count]').inputValue() === '25' && await cloud.locator('[data-cloud-from]').inputValue() === 'sheets', 'the choice is remembered when the tab is opened again')
})

console.log(`\n${String(passes.length)} passed, ${String(failures.length)} failed`)
for (const line of failures) console.log(`FAILED ${line}`)
if (errors.length > 0) console.log(`page errors: ${JSON.stringify(errors)}`)
console.log(`screenshots: ${join(process.cwd(), out)}`)
await teardown()
process.exit(failures.length > 0 || errors.length > 0 ? 1 : 0)
