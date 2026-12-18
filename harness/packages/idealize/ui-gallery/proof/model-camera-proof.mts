/**
 * Proof run (not a vitest spec): boot the assembled IDEalize app on a blank
 * scratch home, import the GLB named by MODEL into a real Blender window, and
 * check the view's camera controls against it in a headless browser.
 *
 * Blender opens a window for the length of the run and is closed at the end.
 * The view's Finder reveal is answered by the page, so Finder stays shut. The
 * chat provider is a stand-in, so nothing is charged.
 *
 * Checks: the Look at switch moves in on a picked part and back; each still
 * is rendered from the angle on screen, and Blender reports that camera back.
 *
 * Usage: MODEL=<file.glb> OUT=<dir> pnpm exec tsx packages/idealize/ui-gallery/proof/model-camera-proof.mts
 */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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
  let chat = ''
  const stills: Array<{ view: { at: number[]; target: number[]; fov: number }; camera?: { at: number[]; target: number[]; lens: number }; file?: string }> = []
  await page.route('**/idealize/blender', async (route) => {
    const asked = (route.request().headers()['content-type'] === 'application/json' ? route.request().postDataJSON() : {}) as { id?: string; action?: string; view?: { at: number[]; target: number[]; fov: number } }
    if (typeof asked.id === 'string') chat = asked.id
    if (asked.action === 'reveal') { await route.fulfill({ json: {} }); return }
    if (asked.action !== 'still') { await route.continue(); return }
    const response = await route.fetch({ timeout: 300_000 })
    const answer = await response.json() as { camera?: { at: number[]; target: number[]; lens: number }; file?: string }
    stills.push({ view: asked.view ?? { at: [], target: [], fov: 0 }, ...answer })
    await route.fulfill({ response, json: answer })
  })
  await page.route('**/idealize/brains/services/check', route => route.fulfill({ json: { check: 'working' } }))
  await watchLaunch(page)
  await page.goto(base, { waitUntil: 'load' })
  await settleApp(page, { ready: page.getByRole('button', { name: 'Models', exact: true }) })
  const shot = async (name: string): Promise<void> => { await page.screenshot({ path: join(out, `${name}.png`) }) }
  const stageShot = async (): Promise<Buffer> => await page.locator('[data-model-stage] canvas').first().screenshot()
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
    for (let round = 0; round < 40 && chat === ''; round += 1) await page.waitForTimeout(250)
    check('the 3D chat asked Blender for its status', chat !== '', chat)

    // Into the live Blender window, through the same route the view's Import uses.
    const imported = await page.evaluate(async ({ id, bytes }) => {
      const response = await fetch('/idealize/blender', {
        method: 'POST',
        headers: { 'x-idealize-auth': '1', 'x-idealize-chat': id, 'content-type': 'model/gltf-binary' },
        body: new Uint8Array(bytes),
      })
      return { ok: response.ok, body: await response.text() }
    }, { id: chat, bytes: [...glb] })
    check('Blender took the model', imported.ok, imported)
    await page.locator('[data-model-state="on"]').waitFor({ timeout: 120_000 })
    await page.waitForTimeout(1_500)
    await shot('camera-1-whole')
    check('the switch stays hidden until a part is picked', await page.locator('[data-model-look]').count() === 0, '')

    const column = await page.locator('[data-model-column]').boundingBox()
    const view = await page.locator('[data-idealize-surface="chat"]').boundingBox()
    if (column === null || view === null) throw new Error('the view has no layout')
    const middle = { x: column.x + column.width + (view.x + view.width - column.x - column.width) / 2, y: view.y + view.height / 2 }
    await page.mouse.click(middle.x, middle.y)
    await page.locator('[data-model-draft] textarea').waitFor()
    const part = await page.locator('[data-model-draft] strong').innerText()
    const buttons = page.locator('[data-model-look] button')
    check('picking a part shows Whole room and the part', JSON.stringify(await buttons.allInnerTexts()) === JSON.stringify(['Whole room', part]), await buttons.allInnerTexts())
    const whole = await stageShot()
    await buttons.nth(1).click()
    await page.waitForTimeout(800)
    check('the part button is pressed', await buttons.nth(1).getAttribute('aria-pressed') === 'true', '')
    const near = await stageShot()
    check('the view moves in on the part', !whole.equals(near), part)
    await page.locator('[data-model-draft]').getByRole('button', { name: 'Cancel' }).click()
    await page.waitForTimeout(300)
    check('with the note closed, the switch stays while the view is on the part', await page.locator('[data-model-draft]').count() === 0 && JSON.stringify(await buttons.allInnerTexts()) === JSON.stringify(['Whole room', part]), await buttons.allInnerTexts())
    await shot('camera-2-part')

    const still = async (name: string): Promise<void> => {
      const count = stills.length
      await page.locator('[data-model-menu="render"]').click()
      await page.locator('[data-model-action="still"]').click()
      for (let round = 0; round < 1_200 && stills.length === count; round += 1) await page.waitForTimeout(250)
      const made = stills.at(-1)
      if (made?.file !== undefined) await writeFile(join(out, `${name}.png`), await readFile(made.file))
      const near = (a: number[] = [], b: number[] = []): boolean => a.length === 3 && a.every((one, at) => Math.abs(one - (b[at] ?? NaN)) < 1e-3)
      check(`${name}: Blender rendered from the angle on screen`, made !== undefined && near(made.camera?.at, made.view.at) && near(made.camera?.target, made.view.target), made)
      check(`${name}: a 30 degree view becomes a 37.8 mm lens`, made !== undefined && Math.abs((made.camera?.lens ?? 0) - 37.787) < 0.01, made?.camera?.lens)
      await page.locator('[data-model-state="on"]').waitFor({ timeout: 60_000 })
    }
    await still('camera-3-still-part')
    await page.locator('[data-model-look] button').first().click()
    await page.waitForTimeout(800)
    check('with no part picked, Whole room puts the switch away', await page.locator('[data-model-look]').count() === 0, '')
    check('the view moves back out', !(await stageShot()).equals(near), '')
    await shot('camera-4-whole-again')
    await still('camera-5-still-whole')
    check('the two stills stand in different places', JSON.stringify(stills[0]?.camera?.at) !== JSON.stringify(stills[1]?.camera?.at), stills.map(one => one.camera?.at))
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
  // The run's Blender window closes with it.
  for (const dir of await readdir(join(dshHome, 'blender')).catch(() => [] as string[])) {
    const pid = Number(await readFile(join(dshHome, 'blender', dir, 'pid.json'), 'utf8').catch(() => ''))
    if (Number.isSafeInteger(pid) && pid > 1) try { process.kill(pid) } catch { /* already closed */ }
  }
  await rm(root, { recursive: true, force: true })
}
if (failures.length > 0) {
  console.error(`FAILED: ${failures.join('; ')}`)
  process.exit(1)
}
