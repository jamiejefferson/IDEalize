/**
 * Proof run (not a vitest spec): boot the assembled IDEalize app on a blank
 * scratch home and check free models in the real layout, in a headless
 * browser: finding one for a spot, trying it in the view, removing it,
 * keeping it, the list of objects, and dragging a spot.
 *
 * Blender never opens. SCENE names a folder the bridge's own blender.py wrote
 * in a background Blender (spaces/proof/room-scene.py), and the page answers
 * the view's `/idealize/blender` calls from it. Searches, pictures and models
 * come from Poly Haven through the library's own code, kept in PROPS. The
 * chat provider is a stand-in, so nothing is charged.
 *
 * Usage: SCENE=<folder> PROPS=<kept models folder> OUT=<dir> pnpm exec tsx packages/idealize/ui-gallery/proof/model-props-proof.mts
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
import { fetchProp, propThumb, searchProps } from '../../spaces/src/props.ts'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof'
const folder = process.env.SCENE ?? ''
const kept = process.env.PROPS ?? ''
const latest = JSON.parse(await readFile(join(folder, 'latest.json'), 'utf8')) as { version: string; working: string; versions: { name: string; version: string }[] }
await mkdir(out, { recursive: true })
const root = await mkdtemp(join(tmpdir(), 'ipp-'))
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
  /** What the page asked Blender to change. Looking, searching and trying change nothing. */
  const changes: { action: string; name?: string; place?: unknown; at?: number[] }[] = []
  await page.route('**/idealize/blender', async (route) => {
    const asked = route.request().postDataJSON() as { action: string; version?: string; name?: string; place?: unknown; at?: number[] }
    if (asked.action === 'status') await route.fulfill({ json: { ...latest, busy: false, installed: true } })
    else if (asked.action === 'preview') await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Scene.glb')), contentType: 'model/gltf-binary' })
    else if (asked.action === 'thumb') await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Thumb.png')), contentType: 'image/png' })
    else if (asked.action === 'props') await route.fulfill({ json: { results: await searchProps(asked.name ?? '') } })
    else if (asked.action === 'propThumb') await route.fulfill({ body: Buffer.from(await propThumb(asked.name ?? '', { home: kept })), contentType: 'image/png' })
    else if (asked.action === 'prop') await route.fulfill({ body: await readFile((await fetchProp(asked.name ?? '', { home: kept })).file), contentType: 'model/gltf-binary' })
    // The view reads the chat's sketched shapes as it opens; this chat has none.
    else if (asked.action === 'sketches') await route.fulfill({ json: { shapes: [], live: {}, spent: null, next: null, finish: null } })
    // The view times each version it shows for its record; timing changes nothing.
    else if (asked.action === 'measured') await route.fulfill({ json: { ok: true } })
    else {
      changes.push(asked)
      await route.fulfill({ json: {} })
    }
  })
  await page.route('**/idealize/brains/services/check', route => route.fulfill({ json: { check: 'working' } }))
  await watchLaunch(page)
  await page.goto(base, { waitUntil: 'load' })
  await settleApp(page, { ready: page.getByRole('button', { name: 'Models', exact: true }) })
  const shot = async (name: string): Promise<void> => { await page.screenshot({ path: join(out, `${name}.png`) }) }
  const canvas = async (): Promise<Buffer> => await page.locator('[data-model-stage] canvas').first().screenshot()
  const standing = async (): Promise<string> => await page.locator('[data-model-state]').innerText()
  /** Where a spot's name is pinned: the middle of the top of its block, on the page. */
  const spotPoint = async (part: string): Promise<{ x: number; y: number }> => await page.locator(`[data-model-spot="${part}"]`).evaluate((label: HTMLElement) => {
    const layer = (label.parentElement as HTMLElement).getBoundingClientRect()
    return { x: layer.x + Number(label.style.getPropertyValue('--x')) * layer.width, y: layer.y + Number(label.style.getPropertyValue('--y')) * layer.height }
  })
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
    await page.locator('[data-model-state="on"]').waitFor({ timeout: 30_000 })
    await page.waitForTimeout(1_500)

    // ── Board 05: what is in the room, and where it came from ────────────
    const list = page.locator('[data-model-menu="objects"]')
    check('the bar counts the kept models', await list.innerText() === '1 object', await list.innerText())
    await list.click()
    const rows = page.locator('[role="menu"] [data-model-action]')
    const listed = await rows.evaluateAll(all => all.map(row => row.textContent))
    check('the list names the kept model with its source, then the spots', listed[0] === 'ShelvesPoly Haven, no credit needed' && JSON.stringify(listed.slice(1).sort()) === JSON.stringify(['Coffee tableSpot to fill', 'Reading chairSpot to fill']), listed)
    check('a room of CC0 models offers no credit lines', await page.locator('[data-model-action="credits"]').count() === 0, '')
    await shot('props-1-objects')
    await page.keyboard.press('Escape')

    // ── Board 02 to 04: a free model for a spot ──────────────────────────
    await page.locator('[data-model-spot="Reading chair"]').click()
    await page.getByRole('button', { name: 'Find a free one' }).click()
    const tray = page.locator('[data-model-find]')
    await tray.waitFor()
    await page.locator('[data-model-result]').first().waitFor({ timeout: 30_000 })
    const count = await tray.locator('[role="status"]').innerText()
    check('Find a free one searches the library for the spot by name, with no key', /^\d+ free models? from Poly Haven$/.test(count), count)
    check('the tray says which spot it fills', await tray.getByText('For Reading chair').count() === 1, '')
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('[data-model-result] img')].some(img => img.naturalWidth > 0), undefined, { timeout: 30_000 })
    const caption = await page.locator('[data-model-result] span:last-child').first().innerText()
    check('each result shows its picture and size', /^\d+ × \d+ cm$/.test(caption), caption)
    await page.waitForTimeout(500)
    const before = await canvas()
    const first = page.locator('[data-model-result]').first()
    const name = await first.getAttribute('title')
    await first.click()
    await page.locator('[data-model-trial]').waitFor({ state: 'attached', timeout: 30_000 })
    await page.waitForTimeout(500)
    check('a pressed result is tried in the room and the stage says Blender is unchanged', await standing() === `Trying ${name ?? ''}. Blender is unchanged.`, await standing())
    check('the trial card names it, with its size and source', (await page.locator('[data-model-trial]').innerText()).includes('Free from Poly Haven, no credit needed'), await page.locator('[data-model-trial]').innerText())
    const trying = await canvas()
    check('the model shows on the stage', !trying.equals(before), '')
    check('trying asks Blender for nothing', changes.length === 0, changes)
    await shot('props-2-trying')
    await page.getByRole('button', { name: 'Remove' }).click()
    await page.waitForTimeout(500)
    const removed = await canvas()
    check('Remove takes it off the stage', await page.locator('[data-model-trial]').count() === 0 && !removed.equals(trying) && await standing() === 'Matches Blender', await standing())
    check('Remove leaves Blender as it was', changes.length === 0, changes)
    await page.locator('[data-model-result]').nth(1).click()
    await page.locator('[data-model-trial]').waitFor({ state: 'attached', timeout: 30_000 })
    await page.getByRole('button', { name: 'Keep it' }).click()
    await page.locator('[data-model-find]').waitFor({ state: 'detached' })
    const kept = changes.find(one => one.action === 'keep')
    check('Keep it asks Blender to fill the spot with that model', kept !== undefined && JSON.stringify(kept.place) === JSON.stringify({ fit: 'Reading chair' }), kept)
    changes.length = 0

    // ── Board 04: a free model anywhere ──────────────────────────────────
    await page.locator('[data-model-menu="more"]').click()
    await page.locator('[data-model-action="find"]').click()
    await page.getByRole('searchbox', { name: 'Search free models' }).fill('coffee table')
    await page.getByRole('searchbox', { name: 'Search free models' }).press('Enter')
    await page.locator('[data-model-result]').first().waitFor({ timeout: 30_000 })
    await page.waitForTimeout(800)
    check('"coffee table" finds free models with no key', /^\d+ free models from Poly Haven$/.test(await tray.locator('[role="status"]').innerText()), await tray.locator('[role="status"]').innerText())
    await page.locator('[data-model-result="modern_coffee_table_01"]').click()
    await page.locator('[data-model-trial]').waitFor({ state: 'attached', timeout: 30_000 })
    await page.waitForTimeout(500)
    check('a model tried away from a spot shows its real size', (await page.locator('[data-model-trial]').innerText()).includes('120 × 60 cm, 39 cm high'), await page.locator('[data-model-trial]').innerText())
    await shot('props-3-coffee-table')
    const trial = await boxOf(page, '[data-model-trial] > div')
    const stageBox = await boxOf(page, '[data-idealize-surface="chat"]')
    const findBox = await boxOf(page, '[data-model-find]')
    check('the trial card stands on the stage above the tray', trial.bottom <= findBox.y && trial.right <= stageBox.right, { trial, findBox })
    await page.getByRole('button', { name: 'Keep it' }).click()
    await page.locator('[data-model-find]').waitFor({ state: 'detached' })
    const table = changes.find(one => one.action === 'keep') as { place?: { at?: number[]; turn?: number } } | undefined
    check('Keep it sends the floor point under it', table?.place?.at?.length === 3 && Math.abs(table.place.at[2] ?? 1) < 0.05, table)
    changes.length = 0

    // ── Board 02: drag a spot to move it ─────────────────────────────────
    await page.waitForTimeout(600)
    const from = await spotPoint('Coffee table')
    const still = await canvas()
    await page.mouse.move(from.x, from.y + 8)
    await page.mouse.down()
    for (let step = 1; step <= 10; step += 1) await page.mouse.move(from.x + step * 12, from.y + 8 + step * 3)
    await page.waitForTimeout(200)
    await shot('props-4-dragging')
    await page.mouse.up()
    await page.waitForTimeout(400)
    const moved = changes.find(one => one.action === 'move')
    check('dragging a spot asks Blender to move it', moved?.name === 'Coffee table' && moved.at?.length === 3, moved)
    check('it slides along the floor', moved?.at !== undefined && Math.abs((moved.at[2] ?? 0) - 0.2) < 0.01 && Math.hypot((moved.at[0] ?? 0) - 0.2, (moved.at[1] ?? 0) + 0.3) > 0.2, moved?.at)
    check('the view did not turn while it was dragged', !(await canvas()).equals(still) && (await spotPoint('Coffee table')).x > from.x + 40, await spotPoint('Coffee table'))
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
