/**
 * Proof run (not a vitest spec): boot the assembled IDEalize app on a blank
 * scratch home and photograph the 3D view and the Studio message box in the
 * real layout, in a headless browser.
 *
 * Blender never opens: the page answers the view's `/idealize/blender` calls
 * with the GLB named by MODEL. A stand-in for the chat provider answers each
 * message with one line and records what it was sent, so nothing is charged.
 *
 * Usage: MODEL=<file.glb> OUT=<dir> pnpm exec tsx packages/idealize/ui-gallery/proof/model-view-proof.mts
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
const glb = await readFile(process.env.MODEL ?? '')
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
const boxOf = async (page: Page, selector: string): Promise<{ x: number; y: number; right: number; bottom: number; width: number }> => {
  const box = await page.locator(selector).first().boundingBox()
  if (box === null) throw new Error(`${selector} is not on the page`)
  return { x: Math.round(box.x), y: Math.round(box.y), right: Math.round(box.x + box.width), bottom: Math.round(box.y + box.height), width: Math.round(box.width) }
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
  const scene: { version?: string; installed?: boolean; busy: boolean } = { busy: false }
  const asked: string[] = []
  await page.route('**/idealize/blender', async (route) => {
    const { action } = route.request().postDataJSON() as { action: string }
    asked.push(action)
    if (action === 'preview') await route.fulfill({ body: glb, contentType: 'model/gltf-binary' })
    else await route.fulfill({ json: action === 'status' ? scene : {} })
  })
  await page.route('**/idealize/brains/services/check', route => route.fulfill({ json: { check: 'working' } }))
  await watchLaunch(page)
  await page.goto(base, { waitUntil: 'load' })
  await settleApp(page, { ready: page.getByRole('button', { name: 'Models', exact: true }) })
  const shot = async (name: string): Promise<void> => { await page.screenshot({ path: join(out, `${name}.png`) }) }
  const clearScrims = async (): Promise<void> => {
    for (let round = 0; round < 12; round += 1) {
      if (await page.locator('[data-shell-overlay] [class*="scrim"]').count() === 0) return
      const later = page.getByRole('button', { name: 'Configure later' })
      if (await later.count() > 0) await later.first().click({ timeout: 5_000 }).catch(() => undefined)
      else await page.keyboard.press('Escape')
      await page.waitForTimeout(400)
    }
  }
  const launch = async (tile: string): Promise<void> => {
    if (await page.locator(`[data-view-tile="${tile}"]`).count() === 0) {
      await page.getByRole('button', { name: /^New/ }).first().click()
      await page.getByRole('menuitem', { name: 'project', exact: true }).click()
    }
    await page.locator(`[data-view-tile="${tile}"] button`).first().click()
  }
  try {
    await clearScrims()
    console.log('tiles', await page.locator('[data-view-tile]').evaluateAll(all => all.map(one => (one as HTMLElement).dataset.viewTile)))
    await launch('3d')
    await page.locator('[data-gallery-kind="3d"]').waitFor()
    await page.waitForTimeout(1_500)
    await shot('3d-1-new')
    const box = page.locator('[data-composer-card] textarea')
    check('a new 3D chat asks for a model', await box.getAttribute('placeholder') === 'Describe a model', await box.getAttribute('placeholder'))
    scene.installed = false
    await page.getByRole('link', { name: 'Get Blender' }).waitFor()
    await shot('3d-1-no-blender')
    scene.installed = true

    scene.version = 'a'.repeat(32)
    await page.locator('[data-model-state="on"]').waitFor()
    await page.waitForTimeout(800)
    await shot('3d-2-model')
    const view = await boxOf(page, '[data-idealize-surface="chat"]')
    const stage = await boxOf(page, '[data-model-stage]')
    check('the model has the whole view', JSON.stringify(stage) === JSON.stringify(view), { view, stage })
    const column = await boxOf(page, '[data-model-column]')
    const card = await boxOf(page, '[data-composer-card]')
    const title = await boxOf(page, '[data-session-title-part="name"]')
    check('the title and the message box sit in the chat\'s column', card.x >= column.x && card.right <= column.right && card.bottom <= column.bottom && title.x >= column.x && title.y >= column.y && title.right <= column.right, { column, card, title })

    await box.fill('Make the bonnet longer')
    await box.press('Enter')
    await page.locator('[data-model-column]').getByText('Done. The bonnet').waitFor()
    scene.version = 'b'.repeat(32)
    await page.locator('[data-model-updated]').waitFor()
    await page.waitForTimeout(600)
    await shot('3d-3-answered')

    const free = { x: column.right + (view.right - column.right) / 2, y: (view.y + view.bottom) / 2 }
    await page.mouse.click(free.x - 60, free.y + 10)
    await page.locator('[data-model-draft] textarea').waitFor()
    const part = await page.locator('[data-model-draft] strong').innerText()
    await page.locator('[data-model-draft] textarea').fill('Two louvres, one each side')
    await page.waitForTimeout(300)
    await shot('3d-4-note')
    await page.getByRole('button', { name: 'Save note' }).click()
    await page.mouse.click(free.x + 150, free.y + 25)
    await page.locator('[data-model-draft] textarea').fill('Bring this forward 3 cm')
    await page.getByRole('button', { name: 'Save note' }).click()
    const pin = page.locator('button[data-model-at]').first()
    const before = await pin.boundingBox()
    await page.mouse.move(free.x, view.bottom - 120)
    await page.mouse.down()
    await page.mouse.move(free.x + 160, view.bottom - 130, { steps: 8 })
    await page.mouse.up()
    const after = await pin.boundingBox()
    check('a pin follows its part as the model turns', before !== null && after !== null && Math.abs(before.x - after.x) > 10, { before, after })
    await page.waitForTimeout(300)
    await shot('3d-5-notes')
    const count = (await readFile(heard, 'utf8')).trim().split('\n').length
    await page.locator('[data-composer-card] button').last().click()
    await page.waitForFunction(() => document.querySelector('[data-model-notes]') === null)
    for (let round = 0; round < 40 && (await readFile(heard, 'utf8')).trim().split('\n').length === count; round += 1) await page.waitForTimeout(250)
    const sent = JSON.parse((await readFile(heard, 'utf8')).trim().split('\n').at(-1) ?? '{}') as { text: string; model: string }
    check('one Send carries the notes with nothing typed', sent.text.includes('Two louvres, one each side') && sent.text.includes('[3D notes {'), sent)
    check('the column leaves the tag out', !(await page.locator('[data-model-column]').innerText()).includes('[3D notes'), part)
    await page.waitForTimeout(500)
    await shot('3d-6-sent')

    await page.locator('[data-model-menu="render"]').click()
    await shot('3d-7-render-menu')
    if (process.env.MOVING !== undefined) {
      check('an animated model has a timeline', await page.locator('[data-model-timeline] input').getAttribute('max') === '4', '')
    }
    await page.keyboard.press('Escape')
    await page.locator('[data-model-menu="more"]').click()
    await shot('3d-8-more-menu')
    await page.keyboard.press('Escape')
    scene.busy = true
    await page.locator('[data-model-stage][data-working]').waitFor()
    await page.waitForTimeout(400)
    await shot('3d-9-working')
    scene.busy = false
    await page.setViewportSize({ width: 800, height: 1000 })
    await page.waitForTimeout(900)
    await shot('3d-10-narrow')
    const low = await boxOf(page, '[data-composer-card]')
    const sheet = await boxOf(page, '[data-model-column]')
    check('in a narrow window the chat is a sheet under the model', sheet.y > 400 && low.y > sheet.y && low.bottom <= sheet.bottom && low.width > 500, { sheet, low })
    await page.setViewportSize({ width: 1600, height: 1000 })

    await launch('studio')
    await page.locator('[data-gallery-kind]:not([data-gallery-kind="3d"])').first().waitFor()
    await page.waitForTimeout(1_500)
    await shot('studio-1')
    const maker = await page.locator('[data-gen-settings-summary]').evaluate(element => ({ shown: element.clientWidth, whole: element.scrollWidth, text: element.textContent }))
    check('the Studio message box names its maker in full', maker.whole <= maker.shown, maker)
    await page.setViewportSize({ width: 1180, height: 900 })
    await page.waitForTimeout(600)
    await shot('studio-2-narrow')
    await page.setViewportSize({ width: 1600, height: 1000 })
    await page.getByRole('button', { name: 'Models', exact: true }).click()
    await page.locator('[data-view="images"]').waitFor()
    await page.waitForTimeout(1_500)
    await shot('models-1')
    check('the page raised no errors', errors.length === 0, errors)
    console.log('asked of Blender:', [...new Set(asked)].join(', '))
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
