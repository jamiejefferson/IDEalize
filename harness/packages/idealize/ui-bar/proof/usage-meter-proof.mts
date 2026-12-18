/**
 * Proof run (not a vitest spec) for the usage meter at the sidebar foot (1.1
 * Stage B, board 03): boot the REAL assembled IDEalize app on scratch data
 * holding one Claude Code status line reading, and read the meter back off
 * the app's own layout: its rows, the amber bar at 82%, its place above Pause
 * all agents, a newer reading arriving without a reload, a smaller window.
 *
 * Isolation is the Cloud Sync proof's: `DSH_HOME` and `HOME` sit inside one
 * temporary directory, the calling shell's `DSH_*`, `IDEALIZE_*` and `CLAUDE*`
 * variables are dropped, and the browser is headless.
 *
 * Usage: OUT=.idealize/proof/usage-meter pnpm exec tsx packages/idealize/ui-bar/proof/usage-meter-proof.mts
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
import { assertSettled, settle, watchLaunch } from '../../../../.idealize/proof-settle.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof/usage-meter'
await mkdir(out, { recursive: true })

// ── Isolation, verified before anything is written ─────────────────────────
// realpath: the Files pane names rows by the resolved path (/private/var/…).
const root = await realpath(await mkdtemp(join(tmpdir(), 'idealize-usage-meter-proof-')))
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

// ── A Claude Code chat's last status line reading ──────────────────────────
// What @idealize/ui-terminal's status line script saves: Claude Code's own
// input, rate_limits included. The scratch HOME has no Codex sign-in, so only
// Claude shows.
const readings = join(dshHome, 'idealize', 'usage', 'claude')
await mkdir(readings, { recursive: true })
const MIN = 60_000
const reading = (session: number, week: number): string => JSON.stringify({
  session_id: 'proof-session',
  rate_limits: {
    five_hour: { used_percentage: session, resets_at: Math.round((Date.now() + 40 * MIN) / 1000) },
    seven_day: { used_percentage: week, resets_at: Math.round((Date.now() + 4 * 24 * 60 * MIN) / 1000) },
  },
})
await writeFile(join(readings, 'proof-session.json'), reading(82, 41))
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
  await page.screenshot({ path: join(out, `usage-meter-${name}.png`) })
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

const meter = page.locator('[data-usage-meter]')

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

/** The sidebar's box, found as the column that holds Pause all agents. */
async function sidebarBox() {
  return await page.locator('[data-pause-phase]').first().evaluate((node) => {
    let column: HTMLElement | null = node as HTMLElement
    while (column !== null && column.getBoundingClientRect().height < window.innerHeight * 0.8) column = column.parentElement
    const box = (column ?? node).getBoundingClientRect()
    return { x: box.x, y: box.y, width: box.width, height: box.height }
  })
}

await state('1-foot', async () => {
  await meter.waitFor({ timeout: 30_000 })
  const rows = await meter.locator('[data-usage-window]').evaluateAll(nodes => nodes.map(node => ({
    id: node.getAttribute('data-usage-window'),
    warn: node.getAttribute('data-usage-warn'),
    text: (node.textContent ?? '').replace(/\s+/gu, ' ').trim(),
  })))
  console.log(`  rows: ${JSON.stringify(rows)}`)
  expect(rows.length === 2, `two windows show for Claude: ${String(rows.length)}`)
  expect(rows[0]?.text.startsWith('Claude · 5-hour limit82%') === true && /Resets in (39|40) min/u.test(rows[0].text), `the 5-hour row reads its share and the minutes to its reset: ${JSON.stringify(rows[0]?.text)}`)
  expect(rows[1]?.text.startsWith('Claude · this week41%') === true && /Resets [A-Z][a-z]+day \d\d:\d\d/u.test(rows[1].text), `the weekly row reads its share and the day of its reset: ${JSON.stringify(rows[1]?.text)}`)
  expect(rows[0]?.warn === 'true' && rows[1]?.warn === null, 'the 5-hour row is amber at 82% and the weekly row is not')
  const amber = await meter.locator('[data-usage-window="claude-session"] [role="meter"] > div').evaluate(node => getComputedStyle(node).backgroundColor)
  const blue = await meter.locator('[data-usage-window="claude-week"] [role="meter"] > div').evaluate(node => getComputedStyle(node).backgroundColor)
  console.log(`  bar colours: 5-hour ${amber}, week ${blue}`)
  expect(amber !== blue && amber !== 'rgba(0, 0, 0, 0)', 'the amber bar is painted in a colour of its own')
  const fill = await meter.locator('[data-usage-window="claude-session"] [role="meter"]').evaluate((track) => {
    const bar = track.firstElementChild as HTMLElement
    return bar.getBoundingClientRect().width / track.getBoundingClientRect().width
  })
  expect(Math.abs(fill - 0.82) < 0.02, `the 5-hour bar fills 82% of its track: ${fill.toFixed(3)}`)
  const card = await meter.boundingBox()
  const pause = await page.locator('[data-pause-phase]').first().boundingBox()
  const side = await sidebarBox()
  console.log(`  meter ${JSON.stringify(card)} pause ${JSON.stringify(pause)} sidebar ${JSON.stringify(side)}`)
  expect(card !== null && pause !== null && card.y + card.height <= pause.y + 1, 'the meter sits above Pause all agents')
  expect(card !== null && card.x >= side.x - 0.5 && card.x + card.width <= side.x + side.width + 0.5, 'the meter sits inside the sidebar, nothing clipped')
  expect(card !== null && card.y + card.height <= 840, 'the meter is on screen')
  const clipped = await meter.locator('[data-usage-window] span').evaluateAll(nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.textContent))
  expect(clipped.length === 0, `no label is cut short: ${JSON.stringify(clipped)}`)
})

await state('2-new-reading', async () => {
  await writeFile(join(readings, 'proof-session.json'), reading(100, 44))
  await meter.locator('[data-usage-window="claude-session"]').getByText('100%').waitFor({ timeout: 90_000 })
  const text = (await meter.locator('[data-usage-window="claude-week"]').textContent() ?? '').replace(/\s+/gu, ' ')
  expect(text.includes('44%'), `a newer reading reaches the sidebar without a reload: ${JSON.stringify(text)}`)
})

await state('3-short', async () => {
  await page.setViewportSize({ width: 1280, height: 620 })
  await page.waitForTimeout(600)
  const card = await meter.boundingBox({ timeout: 5_000 })
  const pause = await page.locator('[data-pause-phase]').first().boundingBox({ timeout: 5_000 })
  const side = await sidebarBox()
  console.log(`  meter ${JSON.stringify(card)} pause ${JSON.stringify(pause)}`)
  expect(card !== null && pause !== null && card.y + card.height <= pause.y + 1 && pause.y + pause.height <= 620,
    'a short window keeps the meter and Pause all agents on screen, the meter above')
  expect(card !== null && card.x + card.width <= side.x + side.width + 0.5, 'the meter stays inside the sidebar')
})

await state('4-rail', async () => {
  await page.setViewportSize({ width: 900, height: 700 })
  await page.waitForTimeout(800)
  expect(await meter.count() === 0, 'the folded sidebar leaves the meter out')
  expect(await page.locator('[data-pause-phase]').first().isVisible(), 'the folded sidebar keeps its Pause button')
})

console.log(`\n${String(passes.length)} passed, ${String(failures.length)} failed`)
for (const line of failures) console.log(`FAILED ${line}`)
if (errors.length > 0) console.log(`page errors: ${JSON.stringify(errors)}`)
console.log(`screenshots: ${join(process.cwd(), out)}`)
await teardown()
process.exit(failures.length > 0 || errors.length > 0 ? 1 : 0)
