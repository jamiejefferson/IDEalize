/**
 * Proof run (not a vitest spec): boot the assembled IDEalize app on a blank
 * scratch home and check finishes in the real layout, in a headless browser
 * (boards 06 and 07): Finish shape 1 at its price in the row of shapes, the
 * card while it is made, a finished shape beside its sketch through one
 * camera with the line between them dragged, the card that keeps the grey
 * sketch, a failed finish, and putting the finish in the room.
 *
 * Blender never opens and nothing is sent to fal. SCENE names a folder the
 * bridge's own blender.py wrote (spaces/proof/room-scene.py). SHAPES names a
 * folder with shape1.glb, a sketch, and finished1.glb, its finish at the
 * sketch's size (spaces/src/glb-size.ts). The page answers the view's calls
 * from them and plays the states finish_model reports
 * (spaces/tests/finish.spec.ts proves the tool itself).
 *
 * Usage: SCENE=<folder> SHAPES=<folder> OUT=<dir> pnpm exec tsx packages/idealize/ui-gallery/proof/model-finish-proof.mts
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
const shape = {
  id: 'a1', shape: 1, path: 'Models/2026-12-16_a1.glb', prompt: 'deep reading chair that swivels', modelName: 'Tripo H3.1', spot: 'Reading chair',
}
const FINISH = { id: 'f1', style: 'brown leather and walnut', modelName: 'Meshy 7', price: { amount: 0.3, currency: 'USD' }, made: '2026-12-16T14:20:00' }
/** What the server's sketch and finish tools report now; the proof moves it along as a reply would. */
let sketches: Record<string, unknown> & { live: Record<string, unknown> } = {
  shapes: [], live: {}, spent: null, next: { model: 'Tripo H3.1', price: '$0.10' }, finish: { model: 'Meshy 7', price: '$0.30' },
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
  await page.route('**/idealize/blender', async (route) => {
    const asked = route.request().postDataJSON() as { action: string; version?: string; name?: string; place?: unknown }
    if (asked.action === 'status') await route.fulfill({ json: { ...latest, busy: false, installed: true } })
    else if (asked.action === 'preview') await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Scene.glb')), contentType: 'model/gltf-binary' })
    else if (asked.action === 'thumb') await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Thumb.png')), contentType: 'image/png' })
    else if (asked.action === 'sketches') await route.fulfill({ json: sketches })
    // The view times each version it shows for its record; timing changes nothing.
    else if (asked.action === 'measured') await route.fulfill({ json: { ok: true } })
    // Result pictures are the stage 3 proof's subject; here they are left blank.
    else if (asked.action === 'propThumb') await route.fulfill({ status: 404, json: { error: 'none' } })
    else if (asked.action === 'sketch') await route.fulfill({ body: await readFile(join(shapesFolder, `shape${asked.name ?? ''}.glb`)), contentType: 'model/gltf-binary' })
    else if (asked.action === 'finished') await route.fulfill({ body: await readFile(join(shapesFolder, `finished${asked.name ?? ''}.glb`)), contentType: 'model/gltf-binary' })
    else if (asked.action === 'clearSketch') {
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
    // A sketch is under way as the view opens, as it is during a reply.
    sketches = { ...sketches, live: { making: { prompt: 'deep reading chair that swivels', count: 1, done: 0, model: 'Tripo H3.1', price: '$0.10' } } }
    await page.locator('[data-view-tile="3d"] button').first().click()
    await page.locator('[data-gallery-kind="3d"]').waitFor()
    await page.locator('[data-model-state="on"]').waitFor({ timeout: 30_000 })
    await page.waitForTimeout(1_000)

    // ── Board 06: a shape arrives, and the row offers to finish it ───────
    sketches = { ...sketches, shapes: [shape], spent: '1 shape, about $0.10 so far', live: {} }
    const row = page.locator('[data-model-shapes]')
    await row.waitFor({ timeout: 10_000 })
    await row.locator('[data-model-shape="1"]').click()
    await page.waitForFunction(() => document.querySelector('[data-model-state]')?.textContent?.includes('Shape 1') === true, undefined, { timeout: 60_000 })
    await page.waitForTimeout(1_000)
    const offer = row.locator('[data-model-shape-finish]')
    check('the row offers Finish shape 1 at its price', await offer.innerText() === 'Finish shape 1, $0.30', await offer.innerText())
    await offer.click()
    const typed = await page.locator('[data-composer-card] textarea').inputValue()
    check('Finish shape 1 starts the message for the person to say the materials', typed === 'Finish shape 1 in ', typed)
    await shot('finish-1-offer')

    // ── While Meshy works, the card names the shape and the price ────────
    sketches = { ...sketches, live: { making: { prompt: 'brown leather and walnut', count: 1, done: 0, model: 'Meshy 7', price: '$0.30', finish: 1 } } }
    await send('Finish shape 1 in brown leather and walnut.')
    const making = page.locator('[data-model-making]')
    await making.waitFor({ timeout: 10_000 })
    check('while a finish is made the card names the model, the shape and the price',
      (await making.innerText()).includes('Meshy 7 is finishing shape 1, for about $0.30. The shape will not change.'), await making.innerText())
    await shot('finish-2-making')

    // ── Board 07: the finish beside its sketch, one camera ───────────────
    const plain = await canvas()
    sketches = { ...sketches, shapes: [{ ...shape, finishes: [FINISH] }], spent: '1 shape and 1 finish, about $0.40 so far', live: {} }
    await page.waitForFunction(() => document.querySelector('[data-model-state]')?.textContent?.includes('finished') === true, undefined, { timeout: 90_000 })
    await page.locator('[data-model-split]').waitFor({ timeout: 90_000 })
    await page.waitForTimeout(1_500)
    check('the stage says the shape is finished and not in the room yet', await standing() === 'Shape 1, finished. Not in the room yet.', await standing())
    const finishCard = page.locator('[data-model-finish]')
    check('the card is titled with the materials and says the grey sketch is kept',
      (await finishCard.innerText()).includes('Brown leather and walnut') && (await finishCard.innerText()).includes('The grey sketch is kept.'), await finishCard.innerText())
    check('the card offers Put it in the room and Try another finish at its price',
      await finishCard.getByRole('button', { name: 'Put it in the room' }).count() === 1
      && await finishCard.getByRole('button', { name: 'Try another finish, $0.30' }).count() === 1, '')
    check('the hint says how to compare', (await page.getByText('Drag the line to compare. Drag elsewhere to turn.').count()) === 1, '')
    const done = page.locator('[data-model-done]')
    await done.waitFor({ timeout: 20_000 })
    check('the reply says when the finish was made and what it cost', (await done.innerText()).includes('Finished at 14:20 for about $0.30'), await done.innerText())
    const split = await canvas()
    check('the stage now shows the finish beside the sketch', !split.equals(plain), '')
    const stageBox = await boxOf(page, '[data-model-stage]')
    const handle = await boxOf(page, '[data-model-split] button')
    const column = await boxOf(page, '[data-model-column]')
    check('the line starts in the free part of the stage, right of the chat column', handle.x > column.right, { handle, column })
    await shot('finish-3-compare')

    // Drag the line left: more of the finish shows.
    const y = (handle.y + handle.bottom) / 2
    await page.mouse.move((handle.x + handle.right) / 2, y)
    await page.mouse.down()
    await page.mouse.move(column.right + 120, y, { steps: 8 })
    await page.mouse.up()
    await page.waitForTimeout(500)
    const moved = await boxOf(page, '[data-model-split] button')
    check('dragging the handle moves the line', moved.x < handle.x - 100, { from: handle.x, to: moved.x })
    check('moving the line changes the picture', !(await canvas()).equals(split), '')
    await shot('finish-4-line-moved')
    // A drag elsewhere turns both together.
    const before = await canvas()
    const turnFrom = { x: (stageBox.x + stageBox.right) / 2 + 220, y: (stageBox.y + stageBox.bottom) / 2 + 80 }
    await page.mouse.move(turnFrom.x, turnFrom.y)
    await page.mouse.down()
    await page.mouse.move(turnFrom.x + 160, turnFrom.y, { steps: 8 })
    await page.mouse.up()
    await page.waitForTimeout(500)
    check('a drag away from the line turns the view and leaves the line',
      (await boxOf(page, '[data-model-split] button')).x === moved.x && !(await canvas()).equals(before), '')
    await shot('finish-5-turned')
    check('comparing asked Blender for nothing', changes.length === 0, changes)

    // ── A failed finish says so and was not tried again ──────────────────
    sketches = { ...sketches, live: { failed: { reason: 'Meshy: 500 Internal Server Error', prompt: 'cream boucle', model: 'Meshy 7', finish: 1 } } }
    await send('Try cream boucle instead.')
    const failed = page.locator('[data-model-sketch-failed]')
    await failed.waitFor({ timeout: 10_000 })
    check('a failed finish names the shape, gives the reason and offers Try again at the finish price',
      (await failed.innerText()).includes('Meshy 7 sent back an error, so shape 1 has no finish') && (await failed.innerText()).includes('Meshy: 500')
      && await failed.getByRole('button', { name: 'Try again, $0.30' }).count() === 1, await failed.innerText())
    await shot('finish-6-failed')
    await failed.getByRole('button', { name: 'Not now' }).click()
    await failed.waitFor({ state: 'detached' })

    // ── Put it in the room: the finish, in the spot the shape was made for ─
    await finishCard.getByRole('button', { name: 'Put it in the room' }).click()
    await page.locator('[data-model-trial]').waitFor({ state: 'attached', timeout: 60_000 })
    await page.waitForTimeout(1_000)
    const trial = page.locator('[data-model-trial]')
    check('the finish stands in its spot on trial, named as a finish on a sketch',
      (await trial.innerText()).includes('A Meshy 7 finish on a Tripo H3.1 sketch, not in Blender yet.'), await trial.innerText())
    check('the compare line has gone with the room back', await page.locator('[data-model-split]').count() === 0, '')
    await shot('finish-7-trying')
    await trial.getByRole('button', { name: 'Keep it' }).click()
    await page.waitForFunction(() => document.querySelector('[data-model-trial]') === null, undefined, { timeout: 20_000 })
    const placed = changes.find(one => one.action === 'placeSketch')
    check('Keep it places shape 1, whose newest finish the tool puts in', placed?.name === '1' && JSON.stringify(placed.place) === JSON.stringify({ fit: 'Reading chair' }), placed)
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
