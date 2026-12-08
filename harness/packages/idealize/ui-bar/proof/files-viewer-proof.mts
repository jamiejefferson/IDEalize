/**
 * Proof run (not a vitest spec) for the 1.1 Files viewer: boot the REAL
 * assembled IDEalize app on scratch data, open the Files pane, click a film,
 * a recording, an HTML page, a CSV table, a PDF and a film Chromium cannot
 * decode, and read each one back off the app's own layout.
 *
 * The host boots with its launch gate SHUT, the way the packaged app runs: a
 * launch token is placed before boot and the browser carries it as the
 * HTTP-only, same-site `idealize_launch` cookie. That is what makes the HTML
 * check honest: the page loads in a frame with an empty sandbox, and the run
 * reports whether that frame's request carried the cookie and got a 200.
 *
 * Isolation: the run refuses to start unless `DSH_HOME` and `HOME` both point
 * inside the temporary directory it made. Every `DSH_*` and `IDEALIZE_*`
 * variable of the calling shell is dropped first, so a run started from a
 * chat inside the live app cannot reach that app. The browser is headless.
 * `POST /idealize/bar/open` (which hands a file to another Mac app) never
 * reaches the host: the run answers it itself and counts the calls.
 *
 * Unproven here: Playwright's Chromium has no PDF viewer, so the run proves
 * the PDF's frame and its response, never its rendered pages. It also has no
 * H.264 decoder, so the film is VP9 in an MP4 container.
 *
 * Usage: OUT=.idealize/proof/files-viewer pnpm exec tsx packages/idealize/ui-bar/proof/files-viewer-proof.mts
 */
import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Resolved from apps/web's devDependency: the proof borrows the web e2e browser.
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'
import type { Frame, Response } from '../../../../apps/web/node_modules/playwright/index.mjs'
import { assertSettled, settle, watchLaunch } from '../../../../.idealize/proof-settle.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof/files-viewer'
await mkdir(out, { recursive: true })

// ── Isolation, verified before anything is written ─────────────────────────
// realpath: the Files pane names rows by the resolved path (/private/var/…).
const root = await realpath(await mkdtemp(join(tmpdir(), 'idealize-files-viewer-proof-')))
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

// ── The scratch project's files ────────────────────────────────────────────
const ffmpeg = process.env.FFMPEG ?? 'ffmpeg'
/** Run ffmpeg quietly; its stderr surfaces only on failure. */
function encode(args: string[]): void {
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'inherit'] })
}
const FILM = 'film.mp4'
const SOUND = 'sound.wav'
const PAGE = 'page.html'
const TABLE = 'table.csv'
const PDF = 'paper.pdf'
const PRORES = 'prores.mov'
// Twenty seconds of noisy test card at a fixed bitrate: a few megabytes, with
// the index left at the END of the file, so playing and seeking both need the
// server to start partway through.
encode([
  '-f', 'lavfi', '-i', 'testsrc2=duration=20:size=640x360:rate=25',
  '-vf', 'noise=alls=40:allf=t', '-c:v', 'libvpx-vp9', '-b:v', '1500k', '-minrate', '1500k', '-maxrate', '1500k',
  '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuv420p', join(projectDir, FILM),
])
encode(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', join(projectDir, SOUND)])
// ProRes: a real film that Chromium ships no decoder for.
encode(['-f', 'lavfi', '-i', 'testsrc2=duration=1:size=320x180:rate=25', '-c:v', 'prores_ks', '-profile:v', '0', join(projectDir, PRORES)])
const PAGE_SOURCE = [
  '<!doctype html>',
  '<html><head><title>Before the script</title></head>',
  '<body><h1 id="heading">A page from the project</h1>',
  '<p id="marker">script did not run</p>',
  "<script>document.title='SCRIPT RAN';document.getElementById('marker').textContent='SCRIPT RAN'</script>",
  '</body></html>',
  '',
].join('\n')
await writeFile(join(projectDir, PAGE), PAGE_SOURCE)
await writeFile(join(projectDir, TABLE), 'name,note,count\n"Widget, large","Line one\nLine two",3\nPlain,simple,4\n')

/** A one-page PDF with a correct cross-reference table. */
function minimalPdf(): Buffer {
  const stream = 'BT /F1 24 Tf 72 700 Td (IDEalize proof PDF) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((object, index) => {
    offsets.push(body.length)
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`
  })
  const xref = body.length
  body += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}
await writeFile(join(projectDir, PDF), minimalPdf())
const filmSize = (await stat(join(projectDir, FILM))).size
console.log(`project: ${projectDir} (film ${String(filmSize)} bytes)`)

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
  await page.screenshot({ path: join(out, `files-viewer-${name}.png`) })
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
const viewerBody = page.locator('[data-viewer-body]')
/** Click one file's row in the Files pane, the way a person opens it. */
async function open(name: string): Promise<void> {
  await files.locator(`[data-path="${join(projectDir, name)}"] button`).first().click()
}
/** The sandboxed or PDF frame showing one file, once it has a document. */
async function frameOf(name: string): Promise<Frame> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const found = page.frames().find(frame => frame.url().includes('/idealize/bar/raw') && frame.url().includes(encodeURIComponent(name)))
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`no frame ever loaded ${name}`)
    await page.waitForTimeout(200)
  }
}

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
await files.locator(`[data-path="${join(projectDir, FILM)}"]`).waitFor({ timeout: 30_000 })
await assertSettled(page, 'files-pane')
await page.screenshot({ path: join(out, 'files-viewer-0-pane.png') })

await state('1-video', async () => {
  await open(FILM)
  const video = viewerBody.locator('video')
  await video.waitFor({ timeout: 15_000 })
  await page.waitForFunction(() => (document.querySelector('[data-viewer-body] video') as HTMLVideoElement | null)?.readyState as number >= 2, undefined, { timeout: 30_000 })
  const loaded = await video.evaluate((node: HTMLVideoElement) => ({ readyState: node.readyState, duration: node.duration, width: node.videoWidth, src: node.currentSrc }))
  expect(loaded.readyState >= 2 && loaded.duration > 0 && loaded.width > 0, `video loads: ${JSON.stringify(loaded)}`)
  const seek = await video.evaluate(async (node: HTMLVideoElement) => await new Promise<{ seeked: boolean; at: number; readyState: number }>((resolve) => {
    const timer = setTimeout(() => { resolve({ seeked: false, at: node.currentTime, readyState: node.readyState }) }, 20_000)
    node.addEventListener('seeked', () => { clearTimeout(timer); resolve({ seeked: true, at: node.currentTime, readyState: node.readyState }) }, { once: true })
    node.currentTime = node.duration - 1
  }))
  expect(seek.seeked && seek.at > loaded.duration - 2, `video seeks near its end: ${JSON.stringify(seek)}`)
  await page.waitForTimeout(500)
  const answers = rawFor(FILM)
  console.log(`  raw answers: ${JSON.stringify(answers.map(answer => ({ status: answer.status, asked: answer.asked, range: answer.range })))}`)
  const partial = answers.filter(answer => answer.status === 206)
  expect(partial.length > 0, `the raw route answered the film with 206 (${String(partial.length)} of ${String(answers.length)} answers)`)
  const midFile = partial.filter(answer => /^bytes [1-9]\d*-/.test(answer.range ?? ''))
  expect(midFile.length > 0, `a 206 started partway through the file: ${JSON.stringify(midFile.map(answer => answer.range))}`)
})

await state('2-audio', async () => {
  await open(SOUND)
  const audio = viewerBody.locator('audio')
  await audio.waitFor({ timeout: 15_000 })
  await page.waitForFunction(() => (document.querySelector('[data-viewer-body] audio') as HTMLAudioElement | null)?.readyState as number >= 1, undefined, { timeout: 30_000 })
  const loaded = await audio.evaluate((node: HTMLAudioElement) => ({ readyState: node.readyState, duration: node.duration }))
  expect(loaded.readyState >= 1 && loaded.duration > 0, `audio loads its metadata: ${JSON.stringify(loaded)}`)
})

await state('3-page', async () => {
  await open(PAGE)
  const element = viewerBody.locator('iframe[data-viewer-page]')
  await element.waitFor({ timeout: 15_000 })
  const sandbox = await element.getAttribute('sandbox')
  expect(sandbox === '', `the page's frame carries an empty sandbox attribute: ${JSON.stringify(sandbox)}`)
  const frame = await frameOf(PAGE)
  await frame.waitForLoadState('load')
  const answer = rawFor(PAGE).find(candidate => candidate.frame)
  console.log(`  the frame's raw answer for the page: ${JSON.stringify(answer)}`)
  // Not a failure of this state, and on record: for one render after a click the viewer still holds the
  // previous file's kind, so the previous file's player asks the raw route for the new file.
  const stray = rawFor(PAGE).filter(candidate => !candidate.frame)
  if (stray.length > 0) console.log(`  NOTE the previous file's player also asked for the page: ${JSON.stringify(stray.map(candidate => ({ status: candidate.status, asked: candidate.asked })))}`)
  // The launch-cookie question: does a frame with an opaque origin still send the app's cookie and get let in?
  expect(answer?.status === 200 && answer.cookie, `the sandboxed frame's request carried the launch cookie and got 200: status ${String(answer?.status)}, cookie sent ${String(answer?.cookie)}`)
  expect((answer?.csp ?? '').split(';')[0]?.trim() === 'sandbox', `the response keeps its sandbox policy: ${String(answer?.csp)}`)
  const heading = frame.locator('#heading')
  expect(await heading.isVisible() && await heading.textContent() === 'A page from the project', `the heading is visible in the frame: ${JSON.stringify(await heading.textContent())}`)
  const inside = await frame.evaluate(() => {
    let parent: string
    try {
      parent = `read ${String(window.parent.document.title)}`
    } catch (error) {
      parent = (error as Error).name
    }
    let cookie: string
    try {
      cookie = `read ${JSON.stringify(document.cookie)}`
    } catch (error) {
      cookie = (error as Error).name
    }
    return { title: document.title, marker: document.getElementById('marker')?.textContent ?? '', origin: window.origin, parent, cookie }
  })
  console.log(`  inside the frame: ${JSON.stringify(inside)}`)
  expect(inside.title !== 'SCRIPT RAN' && inside.marker === 'script did not run', `the page's script did not run: title ${JSON.stringify(inside.title)}, marker ${JSON.stringify(inside.marker)}`)
  expect(inside.origin === 'null' && inside.parent === 'SecurityError', `the frame has an opaque origin and cannot read the app: origin ${inside.origin}, parent ${inside.parent}, cookie ${inside.cookie}`)
  await page.screenshot({ path: join(out, 'files-viewer-3-page-rendered.png') })
  await page.locator('[data-viewer-source]').click()
  await page.waitForFunction(() => (document.querySelector('[data-viewer-body]')?.textContent ?? '').includes('document.title='), undefined, { timeout: 10_000 })
  const source = await viewerBody.textContent() ?? ''
  expect(source.includes("document.title='SCRIPT RAN'") && await viewerBody.locator('iframe').count() === 0, 'View source shows the page\'s source in place of the frame')
})

await state('4-csv', async () => {
  await open(TABLE)
  const table = viewerBody.locator('table')
  await table.waitFor({ timeout: 15_000 })
  const cells = await table.evaluate(node => ({
    head: [...node.querySelectorAll('thead th')].map(cell => cell.textContent),
    rows: [...node.querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent)),
  }))
  console.log(`  table: ${JSON.stringify(cells)}`)
  expect(cells.head.join('|') === 'name|note|count' && cells.rows.length === 2 && cells.rows.every(row => row.length === 3), `the table has one heading row, two rows and three columns: ${String(cells.rows.length)} rows`)
  expect(cells.rows[0]?.[0] === 'Widget, large' && cells.rows[0]?.[1] === 'Line one\nLine two', `the quoted field keeps its comma and its line break: ${JSON.stringify(cells.rows[0])}`)
})

await state('5-pdf', async () => {
  await open(PDF)
  const element = viewerBody.locator('iframe')
  await element.waitFor({ timeout: 15_000 })
  const src = await element.getAttribute('src') ?? ''
  expect(src.startsWith('/idealize/bar/raw?path=') && src.includes(encodeURIComponent(PDF)) && await element.getAttribute('sandbox') === null, `the PDF has a frame on the raw route, with no sandbox attribute: ${src}`)
  // The frame's own request may never report in a browser with no PDF viewer, so the same address is asked for directly too.
  const direct = await page.evaluate(async (address: string) => {
    const response = await fetch(address)
    const bytes = new Uint8Array(await response.arrayBuffer())
    return {
      status: response.status,
      type: response.headers.get('content-type'),
      csp: response.headers.get('content-security-policy'),
      nosniff: response.headers.get('x-content-type-options'),
      ranges: response.headers.get('accept-ranges'),
      magic: String.fromCharCode(...bytes.slice(0, 5)),
      length: bytes.length,
    }
  }, src)
  console.log(`  raw answer for the PDF: ${JSON.stringify(direct)}`)
  expect(direct.status === 200 && direct.type === 'application/pdf' && direct.magic === '%PDF-', `the raw route answers 200 application/pdf with the file's bytes: ${String(direct.status)} ${String(direct.type)} ${direct.magic}`)
  expect(
    direct.csp === "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'" && direct.nosniff === 'nosniff' && direct.ranges === 'bytes',
    `the PDF goes out under its own headers: ${String(direct.csp)} | ${String(direct.nosniff)} | accept-ranges ${String(direct.ranges)}`,
  )
  console.log(`  the frame's own requests: ${JSON.stringify(rawFor(PDF).filter(answer => answer.frame))}`)
  console.log('  UNPROVEN: this Chromium has no PDF viewer, so the rendered pages are not shown here.')
})

await state('6-cannot-play', async () => {
  await open(PRORES)
  const notice = viewerBody.locator('[role="alert"]')
  await notice.waitFor({ timeout: 30_000 })
  const text = (await notice.textContent() ?? '').replace(/\s+/g, ' ').trim()
  expect(text.includes('IDEalize cannot play this file.'), `the cannot-play notice shows: ${JSON.stringify(text)}`)
  const button = notice.locator('[data-viewer-open-app]')
  expect(await button.isVisible() && await button.textContent() === 'Open in its own app', `the "Open in its own app" button is offered (not pressed): ${JSON.stringify(await button.textContent().catch(() => null))}`)
  expect(await viewerBody.locator('video').count() === 0, 'the dead player is gone')
})

console.log(`\nhanded to another app ${String(handedOff.length)} time(s)${handedOff.length > 0 ? `: ${JSON.stringify(handedOff)}` : ''}`)
expect(handedOff.length === 0, 'no file was handed to another Mac app')
console.log(`\n${String(passes.length)} passed, ${String(failures.length)} failed`)
for (const line of failures) console.log(`FAILED ${line}`)
if (errors.length > 0) console.log(`page errors: ${JSON.stringify(errors)}`)
console.log(`screenshots: ${join(process.cwd(), out)}`)
await teardown()
process.exit(failures.length > 0 || errors.length > 0 ? 1 : 0)
