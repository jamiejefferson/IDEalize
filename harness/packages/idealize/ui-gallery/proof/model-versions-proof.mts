/**
 * Proof run (not a vitest spec): boot the assembled IDEalize app on a blank
 * scratch home and check starting from an idea in the real layout, in a
 * headless browser: the four starts, the row of versions, spots and Inside.
 *
 * Blender never opens. SCENE names a folder the bridge's own blender.py wrote
 * in a background Blender (latest.json, and each version's Scene.glb and
 * Thumb.png), and the page answers the view's `/idealize/blender` calls from
 * it. The chat provider is a stand-in, so nothing is charged.
 *
 * Usage: SCENE=<folder> OUT=<dir> pnpm exec tsx packages/idealize/ui-gallery/proof/model-versions-proof.mts
 */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Resolved from apps/web's devDependency: the proof borrows the web e2e browser.
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'
import type { Page } from '../../../../apps/web/node_modules/playwright/index.mjs'
import { settle as settleApp, watchLaunch } from '../../../../.idealize/proof-settle.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof'
const folder = process.env.SCENE ?? ''
const latest = JSON.parse(await readFile(join(folder, 'latest.json'), 'utf8')) as { version: string; working: string; versions: { name: string; version: string }[] }
await mkdir(out, { recursive: true })
const root = await mkdtemp(join(tmpdir(), 'imv-'))
const home = join(root, 'home')
const dshHome = join(root, 'dsh')
const heard = join(root, 'heard.jsonl')
for (const dir of [home, dshHome, join(root, 'project')]) await mkdir(dir, { recursive: true })
await writeFile(join(dshHome, 'settings.yaml'), [
  'idealize-tour:', '  hasSeenTour: true',
  'llm-pi-ai:', '  providers:', '    openrouter:', '      apiKeyEnv: OPENROUTER_API_KEY', '',
].join('\n'))
const provider = join(root, 'provider.mjs')
await writeFile(provider, `
import { appendFileSync } from 'node:fs'
const real = globalThis.fetch
const model = (id, name, output) => ({ id, name, context_length: 272000, architecture: { input_modalities: ['text', 'image'], output_modalities: output }, supported_parameters: ['tools'], pricing: { prompt: '0.000001', completion: '0.000002' } })
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input)
  if (url.startsWith('https://openrouter.ai/api/v1/models')) return Response.json({ data: [
    model('anthropic/claude-opus-5.5', 'Anthropic: Claude Opus 5.5', ['text']), model('google/gemini-3-flash', 'Google: Gemini 3 Flash', ['text']),
    model('google/gemini-3-pro-image', 'Google: Nano Banana 3', ['image', 'text']),
  ] })
  if (url.includes('/chat/completions')) {
    const body = JSON.parse(init?.body ?? await input.text())
    const last = body.messages.filter(one => one.role === 'user').at(-1)
    appendFileSync(${JSON.stringify(heard)}, JSON.stringify({ model: body.model, text: typeof last.content === 'string' ? last.content : last.content.map(part => part.text ?? '').join('') }) + '\\n')
    const events = [{ role: 'assistant' }, { content: 'Done. The bonnet is 12 cm longer and the arches follow it. The wheels, glass and sills are as they were.' }, {}]
      .map((delta, at) => ({ id: 'stub', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: at === 2 ? 'stop' : null }] }))
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\\n\\n').join('') + 'data: [DONE]\\n\\n', { headers: { 'content-type': 'text/event-stream' } })
  }
  if (url.startsWith('https://openrouter.ai/') && url.includes('/messages')) {
    const body = JSON.parse(init?.body ?? await input.text())
    const last = body.messages.filter(one => one.role === 'user').at(-1)
    appendFileSync(${JSON.stringify(heard)}, JSON.stringify({ model: body.model, text: typeof last.content === 'string' ? last.content : last.content.map(part => part.text ?? '').join('') }) + '\\n')
    const events = [
      { type: 'message_start', message: { id: 'stub', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done. The bonnet is 12 cm longer and the arches follow it. The wheels, glass and sills are as they were.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ]
    return new Response(events.map(event => 'event: ' + event.type + '\\ndata: ' + JSON.stringify(event) + '\\n\\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  return real(input, init)
}
`)
const port = await new Promise<number>((resolve, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    server.close(() => { resolve(typeof address === 'object' && address !== null ? address.port : 0) })
  })
})
const base = `http://127.0.0.1:${String(port)}`
const failures: string[] = []
function check(claim: string, pass: boolean, detail: unknown): void {
  console.log(`${pass ? 'PASS' : 'FAIL'} ${claim}: ${JSON.stringify(detail)}`)
  if (!pass) failures.push(claim)
}

const app = spawn('node', ['--import', provider, '--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'idealize', '--host', '127.0.0.1', '--port', String(port)], {
  cwd: repoRoot,
  env: {
    PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, USER: 'proof', HOME: home, DSH_HOME: dshHome,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
    IDEALIZE_SOCK: join(root, 's'), OPENROUTER_API_KEY: 'placeholder',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
})
app.stderr.on('data', (chunk: Buffer) => { process.stderr.write(`  host! ${chunk.toString()}`) })

/** A box on the page, rounded. */
const boxOf = async (page: Page, selector: string): Promise<{ x: number; y: number; right: number; bottom: number }> => {
  const box = await page.locator(selector).first().boundingBox()
  if (box === null) throw new Error(`${selector} is not on the page`)
  return { x: Math.round(box.x), y: Math.round(box.y), right: Math.round(box.x + box.width), bottom: Math.round(box.y + box.height) }
}
try {
  for (const deadline = Date.now() + 180_000; ;) {
    if (app.exitCode !== null || Date.now() > deadline) throw new Error('the host never came up')
    const state = await fetch(`${base}/idealize/models/state`).then(async one => await one.json() as { spaces?: { '3d'?: unknown } }).catch(() => undefined)
    if (state?.spaces?.['3d'] != null) break
    await new Promise(resolve => setTimeout(resolve, 1_000))
  }
  await fetch(new URL('/api/workspace.create', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-idealize-auth': '1' },
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'workspace.create', payload: { path: join(root, 'project') } }),
  })
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu'] })
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, locale: 'en-GB' })).newPage()
  page.setDefaultTimeout(20_000)
  const errors: string[] = []
  page.on('pageerror', (error) => { errors.push(String(error)) })
  const scene: { built: boolean; working: string; version: string } = { built: false, working: latest.working, version: latest.version }
  const chosen: string[] = []
  await page.route('**/idealize/blender', async (route) => {
    const asked = route.request().postDataJSON() as { action: string; version?: string; name?: string }
    if (asked.action === 'status') {
      await route.fulfill({ json: scene.built ? { ...latest, working: scene.working, version: scene.version, busy: false, installed: true } : { busy: false, installed: true } })
    } else if (asked.action === 'preview') {
      await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Scene.glb')), contentType: 'model/gltf-binary' })
    } else if (asked.action === 'thumb') {
      await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Thumb.png')), contentType: 'image/png' })
    } else if (asked.action === 'choose') {
      chosen.push(asked.name ?? '')
      scene.working = asked.name ?? ''
      scene.version = latest.versions.find(one => one.name === asked.name)?.version ?? ''
      await route.fulfill({ json: {} })
    } else await route.fulfill({ json: {} })
  })
  await page.route('**/idealize/brains/services/check', route => route.fulfill({ json: { check: 'working' } }))
  await watchLaunch(page)
  await page.goto(base, { waitUntil: 'load' })
  await settleApp(page, { ready: page.getByRole('button', { name: 'Models', exact: true }) })
  const shot = async (name: string): Promise<void> => { await page.screenshot({ path: join(out, `${name}.png`) }) }
  const canvas = async (): Promise<Buffer> => await page.locator('[data-model-stage] canvas').first().screenshot()
  const standing = async (): Promise<string> => await page.locator('[data-model-state]').innerText()
  try {
    for (let round = 0; round < 12; round += 1) {
      if (await page.locator('[data-shell-overlay] [class*="scrim"]').count() === 0) break
      const later = page.getByRole('button', { name: 'Configure later' })
      if (await later.count() > 0) await later.first().click({ timeout: 5_000 }).catch(() => undefined)
      else await page.keyboard.press('Escape')
      await page.waitForTimeout(400)
    }
    if (await page.locator('[data-view-tile="3d"]').count() === 0) {
      await page.getByRole('button', { name: /^New/ }).first().click()
      await page.getByRole('menuitem', { name: 'project', exact: true }).click()
    }
    await page.locator('[data-view-tile="3d"] button').first().click()
    await page.locator('[data-gallery-kind="3d"]').waitFor()

    // ── Board 01: four starts ────────────────────────────────────────────
    const starts = page.locator('[data-model-starts] button')
    await starts.first().waitFor()
    check('a new 3D chat offers four starts', JSON.stringify(await starts.locator('strong').allInnerTexts()) === JSON.stringify(['A building', 'A room', 'An outdoor space', 'One object']), await starts.locator('strong').allInnerTexts())
    await page.waitForTimeout(600)
    await shot('ideas-1-starts')
    await starts.nth(1).click()
    const box = page.locator('[data-composer-card] textarea')
    check('a start puts its example in the message box', await box.inputValue() === 'A listening room for two', await box.inputValue())
    const starting = await boxOf(page, '[data-model-starts]')
    const column = await boxOf(page, '[data-model-column]')
    check('the starts sit clear of the chat column', starting.x > column.right, { starting, column })
    await box.fill('')

    // ── Board 01: three versions ─────────────────────────────────────────
    scene.built = true
    await page.locator('[data-model-state="on"]').waitFor({ timeout: 30_000 })
    await page.waitForTimeout(1_500)
    const tiles = page.locator('[data-model-versions] [data-model-version]')
    check('the row shows the three versions in the order they were made', JSON.stringify(await tiles.locator('span').allInnerTexts()) === JSON.stringify(latest.versions.map(one => one.name)), await tiles.locator('span').allInnerTexts())
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('[data-model-version] img')].filter(img => img.naturalWidth > 0).length === 3)
    check('each version shows its picture', true, '')
    check('the version being worked on is pressed', await tiles.nth(2).getAttribute('aria-pressed') === 'true', await standing())
    check('the stage says which version matches Blender', await standing() === 'Long and low matches Blender', await standing())
    const tray = await boxOf(page, '[data-model-versions]')
    const foot = await boxOf(page, '[data-model-look], [data-model-open]')
    check('the bar of controls sits above the row', foot.bottom <= tray.y, { foot, tray })
    await shot('ideas-2-versions')

    // ── Board 02: spots, shown with the place opened up ──────────────────
    const open = page.locator('[data-model-open] button')
    check('a place with spots opens up to show them', JSON.stringify(await open.allInnerTexts()) === JSON.stringify(['Inside', 'Outside']) && await open.nth(0).getAttribute('aria-pressed') === 'true', await open.allInnerTexts())
    const labels = page.locator('[data-model-spot]')
    check('each spot is named on the stage', JSON.stringify((await labels.allInnerTexts()).sort()) === JSON.stringify(['Bed', 'Reading chair', 'Stove', 'Table']), await labels.allInnerTexts())
    const stage = await boxOf(page, '[data-idealize-surface="chat"]')
    const spotBoxes = await labels.evaluateAll(all => all.map((one) => { const r = one.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom } }))
    check('the spot names stand over the free part of the stage, above the row', spotBoxes.every(one => one.x > column.right && one.right < stage.right && one.bottom < tray.y), spotBoxes)
    check('the row offers Look outside while inside', await page.locator('[data-model-versions]').getByRole('button', { name: 'Look outside' }).count() === 1, '')
    const inside = await canvas()
    await shot('ideas-3-inside')

    // ── Board 02: Outside and back ───────────────────────────────────────
    await open.nth(1).click()
    await page.waitForTimeout(500)
    const outside = await canvas()
    check('Outside puts the roof and near walls back', !inside.equals(outside), '')
    check('Outside leaves the spot names off, as the spots are out of sight', await labels.count() === 0, await labels.count())
    await shot('ideas-3b-outside')
    await open.nth(0).click()
    await page.waitForTimeout(500)
    check('Inside takes them away again', (await canvas()).equals(inside), '')
    await labels.filter({ hasText: 'Reading chair' }).click()
    const detail = await page.locator('[data-model-draft] small').innerText()
    check('a pressed spot opens its note with its size', detail === '95 × 95 cm, 100 cm high', detail)
    await page.locator('[data-model-draft] textarea').fill('Something special by the window')
    await shot('ideas-4-spot')
    await page.locator('[data-model-draft]').getByRole('button', { name: 'Cancel' }).click()
    await page.waitForTimeout(300)

    // ── Board 01: another version, without changing anything ─────────────
    await tiles.nth(0).click()
    await page.locator('[data-model-state="wait"]').waitFor()
    await page.waitForTimeout(1_200)
    check('pressing a version shows it and says nothing has changed', await standing() === 'Showing A-frame. Nothing has changed.', await standing())
    check('the shown version is pressed', await tiles.nth(0).getAttribute('aria-pressed') === 'true', '')
    check('the A-frame replaces the long cabin on the stage', !(await canvas()).equals(inside), '')
    check('Render waits until the version is built on', await page.locator('[data-model-menu="render"]').isDisabled(), '')
    check('the A-frame has no spots to name', await labels.count() === 0, await labels.count())
    check('the A-frame shows its outside, as it has no spots', await open.nth(1).getAttribute('aria-pressed') === 'true', await open.nth(1).getAttribute('aria-pressed'))
    await shot('ideas-5-peek')
    await page.getByRole('button', { name: 'Build on this one' }).click()
    await page.locator('[data-model-state="on"]').waitFor()
    check('Build on this one asks Blender to work on that version', JSON.stringify(chosen) === JSON.stringify(['A-frame']), chosen)
    await page.waitForFunction(() => document.querySelector('[data-model-state]')?.textContent === 'A-frame matches Blender')
    check('the stage then says the A-frame matches Blender', true, '')
    await page.getByRole('button', { name: 'Another', exact: true }).click()
    check('Another starts a message for one more version', await box.inputValue() === 'Another version: ', await box.inputValue())
    await box.fill('')
    await shot('ideas-6-built-on')
    await page.setViewportSize({ width: 800, height: 1000 })
    await page.waitForTimeout(900)
    await shot('ideas-7-narrow')
    const narrowTray = await boxOf(page, '[data-model-versions]')
    const sheet = await boxOf(page, '[data-model-column]')
    check('in a narrow window the row sits above the chat sheet', narrowTray.bottom <= sheet.y, { narrowTray, sheet })
    check('the page raised no errors', errors.length === 0, errors)
  } catch (error) {
    await shot('stopped')
    console.log('page errors', errors)
    throw error
  } finally {
    await browser.close()
  }
} finally {
  app.kill()
  await rm(root, { recursive: true, force: true })
}
if (failures.length > 0) {
  console.error(`FAILED: ${failures.join('; ')}`)
  process.exit(1)
}
