/**
 * Proof run (not a vitest spec) for the limit notice (1.1 Stage B, board 03):
 * boot the REAL assembled IDEalize app on scratch data, open a Coding chat's
 * terminal view, and have the terminal's stream report the chat stopped at
 * the usage limit, as the host does when Claude Code's StopFailure hook runs
 * `idealize turn limit`. The notice is read back off the app's own layout:
 * its copy, its place above the grid inside the chat column, its amber
 * ground, the grid shrinking to make room, and the notice going when the
 * stream clears it.
 *
 * A plain browser serves no embedded terminal, so the run answers the
 * terminal routes itself (capabilities, open, stream, input, resize); the
 * view, its stylesheet and the chat around it are the shipped ones.
 *
 * Isolation is the usage meter proof's. The app serves the built
 * `lib/client.js`: run build:lib first.
 *
 * Usage: OUT=.idealize/proof/limit-notice pnpm exec tsx packages/idealize/ui-terminal/proof/limit-notice-proof.mts
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Resolved from apps/web's devDependency: the proof borrows the web e2e browser.
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'
import type { Route } from '../../../../apps/web/node_modules/playwright/index.mjs'
import { assertSettled, settle, watchLaunch } from '../../../../.idealize/proof-settle.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof/limit-notice'
await mkdir(out, { recursive: true })

// ── Isolation, verified before anything is written ─────────────────────────
// realpath: the Files pane names rows by the resolved path (/private/var/…).
const root = await realpath(await mkdtemp(join(tmpdir(), 'idealize-limit-notice-proof-')))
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
  await page.screenshot({ path: join(out, `limit-notice-${name}.png`) })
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

// ── The terminal routes, answered here ─────────────────────────────────────
const resetsAt = Date.now() + 40 * 60_000
const at = new Date(resetsAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
/** Events the stream hands the view; the stream is re-requested to deliver each new state. */
let streamed: object[] = [{ kind: 'replay', data: '\u001b[2mRan the form tests: 38 of 38 pass.\r\nUpdating the postcode hint copy.\u001b[0m\r\n' }]
await context.route('**/idealize/terminal/capabilities', route => route.fulfill({ json: { embedded: true } }))
await context.route('**/idealize/terminal/open', route => route.fulfill({ json: { id: 'proof-terminal' } }))
await context.route(/\/idealize\/terminal\/(input|resize|title)/u, route => route.fulfill({ json: { ok: true } }))
await context.route('**/idealize/terminal/stream**', (route: Route) => route.fulfill({
  status: 200,
  headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  // retry: the EventSource reconnects soon after this body ends, which is how a new state reaches the view.
  body: `retry: 300\n\n${streamed.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}`,
}))

const terminal = page.locator('[data-testid="idealize-terminal"]')
const notice = page.locator('[data-terminal-limit]')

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
await assertSettled(page, 'sidebar')

/** Open a chat whose view is the terminal: the welcome screen's Coding card. */
async function openTerminalChat(): Promise<void> {
  const coding = page.getByText('Build and fix in a terminal.', { exact: true })
  await coding.waitFor({ timeout: 30_000 })
  for (let attempt = 0; attempt < 5 && await terminal.count() === 0; attempt++) {
    await coding.click()
    await terminal.waitFor({ timeout: 6_000 }).catch(() => undefined)
  }
  await terminal.waitFor({ timeout: 30_000 })
  await page.waitForTimeout(1_500)
}

/** The box of an element, or a thrown error naming it. */
async function box(locator: ReturnType<typeof page.locator>, name: string) {
  const found = await locator.boundingBox({ timeout: 5_000 })
  if (found === null) throw new Error(`${name} has no box`)
  return found
}

let gridBefore = 0
await state('1-terminal', async () => {
  await openTerminalChat()
  expect(await notice.count() === 0, 'a working terminal shows no limit notice')
  gridBefore = (await box(terminal.locator('[class*="grid"]').first(), 'the grid')).height
})

await state('2-at-the-limit', async () => {
  streamed = [streamed[0]!, { kind: 'limit', limit: { window: 'session', resetsAt } }]
  await notice.waitFor({ timeout: 15_000 })
  const text = (await notice.innerText()).replace(/\s+/gu, ' ').trim()
  expect(text === `Claude has reached its 5-hour limit. It resets at ${at}. This chat carries on by itself then.`, `the notice names the limit and its reset: ${JSON.stringify(text)}`)
  const card = await box(notice, 'the notice')
  const grid = await box(terminal.locator('[class*="grid"]').first(), 'the grid')
  const view = await box(terminal, 'the terminal view')
  console.log(`  notice ${JSON.stringify(card)} grid ${JSON.stringify(grid)} view ${JSON.stringify(view)}`)
  expect(card.y + card.height <= grid.y + 1, 'the notice sits above the grid')
  expect(card.x >= view.x && card.x + card.width <= view.x + view.width + 0.5, 'the notice sits inside the chat column, nothing clipped')
  expect(card.y >= view.y && card.y < view.y + 40, 'the notice sits at the top of the terminal view')
  expect(grid.height < gridBefore - 20, `the grid gives up the notice's room: ${gridBefore.toFixed(0)} → ${grid.height.toFixed(0)}`)
  const colours = await notice.evaluate((node) => {
    const style = getComputedStyle(node)
    return { ground: style.backgroundColor, ink: style.color, view: getComputedStyle(node.parentElement as Element).backgroundColor }
  })
  console.log(`  colours: ${JSON.stringify(colours)}`)
  expect(colours.ground !== colours.view && colours.ground !== 'rgba(0, 0, 0, 0)', 'the notice has a ground of its own')
  // Measured boxes say nothing about what covers them: the paper layer once painted over this notice.
  // Every layer in the view answers the hit test for this, so it reports
  // painting order; the paper takes no pointer events and would be looked through.
  const onTop = await notice.evaluate((node) => {
    const view = node.parentElement as HTMLElement
    const layers = [...view.querySelectorAll<HTMLElement>('*')].filter(el => getComputedStyle(el).pointerEvents === 'none')
    for (const layer of layers) layer.style.pointerEvents = 'auto'
    const rect = node.getBoundingClientRect()
    const clear = [0.1, 0.5, 0.9].every((fx) => {
      const hit = document.elementFromPoint(rect.x + rect.width * fx, rect.y + rect.height / 2)
      return hit !== null && node.contains(hit)
    })
    for (const layer of layers) layer.style.pointerEvents = ''
    return clear
  })
  expect(onTop, 'nothing is painted over the notice')
  const clipped = await notice.locator('strong, span').evaluateAll(nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.textContent))
  expect(clipped.length === 0, `no line of the notice is cut short: ${JSON.stringify(clipped)}`)
})

await state('3-narrow', async () => {
  await page.setViewportSize({ width: 960, height: 700 })
  await page.waitForTimeout(800)
  const card = await box(notice, 'the notice')
  const view = await box(terminal, 'the terminal view')
  expect(card.x + card.width <= view.x + view.width + 0.5, 'a narrow window keeps the notice inside the column')
  const overflow = await notice.evaluate(node => node.scrollWidth > node.clientWidth + 1)
  expect(!overflow, 'the notice wraps instead of overflowing')
  await page.setViewportSize({ width: 1280, height: 840 })
  await page.waitForTimeout(500)
})

await state('4-carried-on', async () => {
  streamed = [streamed[0]!, { kind: 'limit', limit: null }]
  await notice.waitFor({ state: 'detached', timeout: 15_000 })
  expect(await notice.count() === 0, 'the notice goes when the chat carries on')
  const grid = await box(terminal.locator('[class*="grid"]').first(), 'the grid')
  expect(Math.abs(grid.height - gridBefore) < 2, `the grid takes its room back: ${grid.height.toFixed(0)}`)
})

console.log(`\n${String(passes.length)} passed, ${String(failures.length)} failed`)
for (const line of failures) console.log(`FAILED ${line}`)
if (errors.length > 0) console.log(`page errors: ${JSON.stringify(errors)}`)
console.log(`screenshots: ${join(process.cwd(), out)}`)
await teardown()
process.exit(failures.length > 0 || errors.length > 0 ? 1 : 0)
