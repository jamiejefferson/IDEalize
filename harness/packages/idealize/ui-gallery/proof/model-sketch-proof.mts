/**
 * Proof run (not a vitest spec): boot the assembled IDEalize app on a blank
 * scratch home and check sketches in the real layout, in a headless browser
 * (boards 06 and 08): the question before the first one, what a refusal
 * offers, the card while shapes are made, the row of shapes with pictures
 * drawn on the page, a failed sketch, one shape on its own, trying it in its
 * spot, and placing it.
 *
 * Blender never opens and nothing is sent to fal. SCENE names a folder the
 * bridge's own blender.py wrote in a background Blender
 * (spaces/proof/room-scene.py). SHAPES names a folder of plain grey GLBs that
 * stand in for what the sketch model returns. The page answers the view's
 * `/idealize/blender` calls from both, and plays the sketch states the
 * server's sketch_model tool reports (spaces/tests/sketch.spec.ts proves the
 * tool itself). Searches come from Poly Haven through the library's own code.
 *
 * Usage: SCENE=<folder> SHAPES=<folder of shape1.glb…> OUT=<dir> pnpm exec tsx packages/idealize/ui-gallery/proof/model-sketch-proof.mts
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
import { searchProps } from '../../spaces/src/props.ts'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof'
const folder = process.env.SCENE ?? ''
const shapesFolder = process.env.SHAPES ?? ''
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
const QUESTION = 'Sketch this with Tripo H3.1? It costs about $0.10 a shape on your fal account.'
const shape = (number: number, spot?: string) => ({
  id: `a${String(number)}`, shape: number, path: `Models/2026-12-16_a${String(number)}.glb`, prompt: 'deep reading chair that swivels',
  modelName: 'Tripo H3.1', ...spot === undefined ? {} : { spot },
})
/** What the server's sketch tool reports now; the proof moves it along as a reply would. */
let sketches: { shapes: unknown[]; live: Record<string, unknown>; spent: string | null; next: { model: string; price: string } } = {
  shapes: [], live: {}, spent: null, next: { model: 'Tripo H3.1', price: '$0.10' },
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
  /** What the page asked Blender or the sketch tool to change. Looking, reading shapes and trying change nothing. */
  const changes: { action: string; name?: string; place?: unknown }[] = []
  const answers: string[] = []
  await page.route('**/idealize/blender', async (route) => {
    const asked = route.request().postDataJSON() as { action: string; version?: string; name?: string; place?: unknown }
    if (asked.action === 'status') await route.fulfill({ json: { ...latest, busy: false, installed: true } })
    else if (asked.action === 'preview') await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Scene.glb')), contentType: 'model/gltf-binary' })
    else if (asked.action === 'thumb') await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Thumb.png')), contentType: 'image/png' })
    else if (asked.action === 'props') await route.fulfill({ json: { results: await searchProps(asked.name ?? '') } })
    else if (asked.action === 'sketches') await route.fulfill({ json: sketches })
    // The view times each version it shows for its record; timing changes nothing.
    else if (asked.action === 'measured') await route.fulfill({ json: { ok: true } })
    // Result pictures are the stage 3 proof's subject; here they are left blank.
    else if (asked.action === 'propThumb') await route.fulfill({ status: 404, json: { error: 'none' } })
    else if (asked.action === 'sketch') await route.fulfill({ body: await readFile(join(shapesFolder, `shape${asked.name ?? ''}.glb`)), contentType: 'model/gltf-binary' })
    else if (asked.action === 'answer') {
      answers.push(asked.name ?? '')
      // As the tool does: a no leaves the refusal, a yes starts the shapes.
      sketches = { ...sketches, live: asked.name === 'allow'
        ? { making: { prompt: 'deep reading chair that swivels', count: 3, done: 0, model: 'Tripo H3.1', price: '$0.10' } }
        : { refused: { prompt: 'deep reading chair that swivels' } } }
      await route.fulfill({ json: { ok: true } })
    } else if (asked.action === 'clearSketch') {
      sketches = { ...sketches, live: {} }
      await route.fulfill({ json: { ok: true } })
    } else {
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
  const send = async (text: string): Promise<void> => {
    const box = page.locator('[data-composer-card] textarea')
    await box.fill(text)
    await box.press('Enter')
  }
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
    // The tool is waiting on the question before the view opens.
    sketches = { ...sketches, live: { asking: { question: QUESTION, model: 'Tripo H3.1', price: '$0.10', count: 1 } } }
    await page.locator('[data-view-tile="3d"] button').first().click()
    await page.locator('[data-gallery-kind="3d"]').waitFor()
    await page.locator('[data-model-state="on"]').waitFor({ timeout: 30_000 })
    await page.waitForTimeout(1_000)

    // ── Board 06 and 08: the question names the model and the price ──────
    const ask = page.locator('[data-model-ask]')
    await ask.waitFor()
    check('the first sketch asks, naming the model and the price', (await ask.innerText()).includes(QUESTION), await ask.innerText())
    check('the question offers Don\'t allow and Allow', await ask.getByRole('button', { name: 'Don\'t allow' }).count() === 1 && await ask.getByRole('button', { name: 'Allow', exact: true }).count() === 1, '')
    const askBox = await boxOf(page, '[data-model-ask]')
    const column = await boxOf(page, '[data-model-column]')
    const composer = await boxOf(page, '[data-composer-card]')
    check('the question sits in the chat column, above the message box', askBox.x >= column.x && askBox.right <= column.right && askBox.bottom <= composer.y, { askBox, column, composer })
    await shot('sketch-1-ask')
    await ask.getByRole('button', { name: 'Don\'t allow' }).click()
    const refused = page.locator('[data-model-sketch-refused]')
    await refused.waitFor()
    check('Don\'t allow answers no', JSON.stringify(answers) === '["deny"]', answers)
    check('a refusal says nothing was sent or spent, and offers a free model or Blender',
      (await refused.innerText()).includes('Nothing was sent or spent') && await refused.getByRole('button', { name: 'Find a free model' }).count() === 1
      && await refused.getByRole('button', { name: 'Build it in Blender' }).count() === 1, await refused.innerText())
    await shot('sketch-2-refused')
    await refused.getByRole('button', { name: 'Find a free model' }).click()
    const tray = page.locator('[data-model-find]')
    await tray.waitFor()
    await page.waitForFunction(() => !(document.querySelector('[data-model-find] [role="status"]')?.textContent ?? '').startsWith('Searching'), undefined, { timeout: 30_000 })
    await page.waitForTimeout(500)
    const found = await tray.locator('[role="status"]').innerText()
    const query = await page.getByRole('searchbox', { name: 'Search free models' }).inputValue()
    check('Find a free model searches the library with the words of the request', query !== '' && 'deep reading chair that swivels'.includes(query), query)
    // A search that finds nothing offers a sketch at its price (board 08).
    await page.getByRole('searchbox', { name: 'Search free models' }).fill('swivelling egg pod')
    await page.getByRole('searchbox', { name: 'Search free models' }).press('Enter')
    await page.locator('[data-model-no-match]').waitFor({ timeout: 30_000 })
    check('no free match offers Sketch one, $0.10', (await page.locator('[data-model-no-match]').innerText()).includes('Sketch one, $0.10'), await page.locator('[data-model-no-match]').innerText())
    await shot('sketch-3-no-match')
    console.log('first search said', found)
    await page.getByRole('button', { name: 'Close free models' }).click()
    await tray.waitFor({ state: 'detached' })
    check('nothing has been sent to Blender', changes.length === 0, changes)

    // ── Board 06: yes makes shapes, which arrive in a row ────────────────
    sketches = { ...sketches, live: { asking: { question: 'Sketch 3 shapes with Tripo H3.1? They cost about $0.30 on your fal account, $0.10 each.', model: 'Tripo H3.1', price: '$0.10', count: 3 } } }
    await send('Sketch me three deep reading chairs that swivel.')
    await ask.waitFor({ timeout: 30_000 })
    await ask.getByRole('button', { name: 'Allow', exact: true }).click()
    const making = page.locator('[data-model-making]')
    await making.waitFor()
    check('Allow answers yes', answers.at(-1) === 'allow', answers)
    check('while shapes are made the card names the model, the shapes and the price', (await making.innerText()).includes('Tripo H3.1 is sketching shapes 1 to 3, for about $0.10 each'), await making.innerText())
    await shot('sketch-4-making')
    sketches = {
      ...sketches, shapes: [shape(1, 'Reading chair'), shape(2, 'Reading chair')], spent: '2 shapes, about $0.20 so far',
      live: { making: { prompt: 'deep reading chair that swivels', count: 3, done: 2, model: 'Tripo H3.1', price: '$0.10' } },
    }
    const row = page.locator('[data-model-shapes]')
    await row.waitFor({ timeout: 10_000 })
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('[data-model-shape] img')].filter(img => img.naturalWidth > 0).length === 2, undefined, { timeout: 30_000 })
    const tiles = await row.locator('[data-model-shape] span:last-child').allInnerTexts()
    check('new shapes open the row, each with a picture drawn on the page', JSON.stringify(tiles) === '["Shape 1","Shape 2"]', tiles)
    check('the shape still being made holds its place', await row.locator('[data-model-shape-making]').count() === 1, '')
    check('with one shape left, the card names that one shape', (await making.innerText()).includes('Tripo H3.1 is sketching shape 3, for about $0.10.'), await making.innerText())
    check('Another names its price', (await row.locator('[data-model-shape-another]').innerText()).replace(/\s+/g, ' ').trim() === '+ Another, $0.10', await row.locator('[data-model-shape-another]').innerText())
    await shot('sketch-5-row')
    sketches = { ...sketches, live: { failed: { reason: 'Tripo: 500 Internal Server Error', prompt: 'deep reading chair that swivels', model: 'Tripo H3.1' } } }
    const failed = page.locator('[data-model-sketch-failed]')
    await failed.waitFor({ timeout: 10_000 })
    check('a failed sketch says so, gives its reason, and offers Try again at its price',
      (await failed.innerText()).includes('Tripo H3.1 sent back an error') && (await failed.innerText()).includes('Tripo: 500')
      && await failed.getByRole('button', { name: 'Try again, $0.10' }).count() === 1, await failed.innerText())
    await shot('sketch-6-failed')
    await failed.getByRole('button', { name: 'Not now' }).click()
    await failed.waitFor({ state: 'detached' })

    // ── Board 06: one shape on its own, then in the room ─────────────────
    const room = await canvas()
    await row.locator('[data-model-shape="1"]').click()
    await page.waitForFunction(() => document.querySelector('[data-model-state]')?.textContent?.includes('Shape 1') === true, undefined, { timeout: 20_000 })
    await page.waitForTimeout(800)
    check('a pressed shape shows alone, not in the room yet', await standing() === 'Shape 1. Not in the room yet.', await standing())
    check('the stage shows the shape in place of the room', !(await canvas()).equals(room), '')
    check('the hint says how to see it in place', (await page.locator('[data-model-stage] ~ div').getByText('Try it in the room to see it in place').count()) === 1, '')
    const middle = await boxOf(page, '[data-model-stage]')
    await page.mouse.click((middle.x + middle.right) / 2 + 160, (middle.y + middle.bottom) / 2)
    await page.waitForTimeout(300)
    check('pressing the shape alone opens no note', await page.locator('[data-model-draft]').count() === 0, '')
    check('the shape is pressed in the row', await row.locator('[data-model-shape="1"]').getAttribute('aria-pressed') === 'true', '')
    await shot('sketch-7-shape')
    await row.getByRole('button', { name: 'Try it in the room' }).click()
    await page.locator('[data-model-trial]').waitFor({ state: 'attached', timeout: 30_000 })
    await page.waitForTimeout(800)
    const trial = page.locator('[data-model-trial]')
    check('Try it in the room stands the shape in its spot, on trial', (await trial.innerText()).includes('Shape 1') && (await trial.innerText()).includes('A plain Tripo H3.1 shape, not in Blender yet.'), await trial.innerText())
    check('the stage says Blender is unchanged', await standing() === 'Trying Shape 1. Blender is unchanged.', await standing())
    check('looking and trying asked Blender for nothing', changes.length === 0, changes)
    await shot('sketch-8-trying')
    await trial.getByRole('button', { name: 'Keep it' }).click()
    await page.waitForFunction(() => document.querySelector('[data-model-trial]') === null, undefined, { timeout: 20_000 })
    const placed = changes.find(one => one.action === 'placeSketch')
    check('Keep it places shape 1 in the spot it was made for', placed?.name === '1' && JSON.stringify(placed.place) === JSON.stringify({ fit: 'Reading chair' }), placed)

    // ── What the shapes cost, under the reply ────────────────────────────
    const fact = page.locator('[data-model-fact]')
    await fact.waitFor({ timeout: 10_000 })
    check('the reply says what the sketches have cost so far', (await fact.innerText()).includes('2 shapes, about $0.20 so far'), await fact.innerText())

    // ── Board 02 and 04: a spot offers a new one at its price ───────────
    await page.locator('[data-model-spot="Coffee table"]').click()
    const offer = page.locator('[data-model-sketch-spot]')
    await offer.waitFor()
    check('a spot offers Make a new one with its price', await offer.innerText() === 'Make a new one, $0.10', await offer.innerText())
    await shot('sketch-9-spot')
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
