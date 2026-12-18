/**
 * Proof run (not a vitest spec): boot the assembled IDEalize app on a blank
 * scratch home and check light and surfaces in the real layout, in a headless
 * browser (board 03): the Detailed lake cabin lit by its light setting, the
 * light and surfaces tray, one part's surface changed alone, the stages
 * switch stepping back to Simple and forward again from one camera, and the
 * angle on screen written out so Blender can render the same view.
 *
 * Nothing is sent to Poly Haven. SCENE names a folder the bridge's own
 * blender.py wrote (spaces/proof/detail-scene.py), whose latest.json lists
 * its stages. LIBRARY names the folder spaces/src/detail.ts keeps, with
 * lights/spruit_sunrise/Light.hdr and a thumbs/ folder of library pictures.
 * The page answers the view's calls from them; a stage the view asks for
 * becomes the one on show, as the bridge's stage action makes it.
 *
 * Usage: SCENE=<folder> LIBRARY=<folder> OUT=<dir> pnpm exec tsx packages/idealize/ui-gallery/proof/model-detail-proof.mts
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
const library = process.env.LIBRARY ?? ''
type Stage = { stage: string; version: string }
const latest = JSON.parse(await readFile(join(folder, 'latest.json'), 'utf8')) as {
  version: string; working: string; versions: { name: string; version: string }[]; stage: string; stages: Stage[]
}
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
  /** What the page asked Blender to change. Looking, searching and fetching pictures change nothing. */
  const changes: { action: string; name?: string; parts?: string[]; detail?: string; view?: unknown }[] = []
  const lightFiles: string[] = []
  /** What the view timed, version by version; timing changes nothing. */
  const timings: { version?: string; seen?: { frameMs: number; drawCalls: number; triangles: number; width: number; height: number } }[] = []
  /** The stage on show; the bridge's stage action changes it. */
  let shown = latest.stages.find(one => one.stage === latest.stage) ?? { stage: latest.stage, version: latest.version }
  const LIGHTS = [
    { id: 'spruit_sunrise', name: 'Sunrise' }, { id: 'kloofendal_43d_clear_puresky', name: 'Noon' },
    { id: 'snowy_field', name: 'Winter' }, { id: 'belfast_sunset_puresky', name: 'Dusk' },
  ]
  const FLOORS = [
    { id: 'wood_floor_worn', name: 'Wood Floor Worn' }, { id: 'oak_wood_planks', name: 'Oak Wood Planks' },
    { id: 'painted_plaster_wall', name: 'Painted Plaster Wall' }, { id: 'forest_ground_05', name: 'Forest Ground 05' },
  ]
  await page.route('**/idealize/blender', async (route) => {
    const asked = route.request().postDataJSON() as {
      action: string
      version?: string
      name?: string
      parts?: string[]
      detail?: string
      view?: unknown
      seen?: (typeof timings)[number]['seen']
    }
    if (asked.action === 'status') await route.fulfill({ json: { ...latest, version: shown.version, stage: shown.stage, busy: false, installed: true } })
    else if (asked.action === 'preview') await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Scene.glb')), contentType: 'model/gltf-binary' })
    else if (asked.action === 'thumb') await route.fulfill({ body: await readFile(join(folder, asked.version ?? '', 'Thumb.png')), contentType: 'image/png' })
    else if (asked.action === 'sketches') await route.fulfill({ json: { shapes: [], live: {}, spent: null, next: null, finish: null } })
    else if (asked.action === 'propThumb') await route.fulfill({ body: await readFile(join(library, 'thumbs', `${asked.name ?? ''}.png`)), contentType: 'image/png' })
    else if (asked.action === 'lights') await route.fulfill({ json: { results: LIGHTS } })
    else if (asked.action === 'surfaces') await route.fulfill({ json: { results: FLOORS } })
    else if (asked.action === 'measured') {
      timings.push({ version: asked.version, seen: asked.seen })
      await route.fulfill({ json: { ok: true } })
    }
    else if (asked.action === 'lightFile') {
      lightFiles.push(asked.name ?? '')
      await route.fulfill({ body: await readFile(join(library, 'lights', asked.name ?? '', 'Light.hdr')), contentType: 'image/vnd.radiance' })
    } else {
      changes.push({ action: asked.action, name: asked.name, parts: asked.parts, detail: asked.detail, view: asked.view })
      const next = asked.action === 'stage' ? latest.stages.find(one => one.stage === asked.name) : undefined
      if (next !== undefined) shown = next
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
    await page.locator('[data-view-tile="3d"] button').first().click()
    await page.locator('[data-gallery-kind="3d"]').waitFor()
    await page.locator('[data-model-state="on"]').waitFor({ timeout: 30_000 })
    await page.waitForFunction(() => document.querySelector('[data-model-stage] canvas') !== null, undefined, { timeout: 60_000 })
    await page.waitForTimeout(1_500)

    // ── The Detailed cabin, lit as Blender lights it, seen inside as board 03 shows it ─
    await page.locator('[data-model-open] button', { hasText: 'Inside' }).click()
    await page.waitForTimeout(800)
    check('the view fetched the light Blender lights the place with', lightFiles.join() === 'spruit_sunrise', lightFiles)
    const stages = page.locator('[data-model-stages] button')
    check('the stages switch lists Simple, Furnished and Detailed, with Detailed on',
      JSON.stringify(await stages.evaluateAll(all => all.map(one => [one.textContent, one.getAttribute('aria-pressed')])))
        === JSON.stringify([['Simple', 'false'], ['Furnished', 'false'], ['Detailed', 'true']]),
      await stages.evaluateAll(all => all.map(one => [one.textContent, one.getAttribute('aria-pressed')])))
    check('the pill says the view matches Blender', await standing() === 'Matches Blender', await standing())
    check('the Detailed stage says press anything to add detail', (await page.locator('[class*="hint"]').innerText()) === 'Press anything to add detail to it.',
      await page.locator('[class*="hint"]').innerText())
    await shot('detail-1-detailed')
    const detailed = await canvas()

    // ── Board 03: the light and surfaces tray ────────────────────────────
    await page.locator('[data-model-menu="more"]').click()
    await page.getByRole('menuitem', { name: /Light and surfaces/ }).click()
    const tray = page.locator('[data-model-detail]')
    await tray.waitFor()
    await page.waitForFunction(() => document.querySelectorAll('[data-model-detail] img').length >= 9, undefined, { timeout: 20_000 })
    const lights = await tray.locator('[data-model-light]').evaluateAll(all => all.map(one => [one.textContent, one.getAttribute('aria-pressed')]))
    check('the light row offers the studio light and four settings, with Sunrise on',
      JSON.stringify(lights) === JSON.stringify([['Studio', 'false'], ['Sunrise', 'true'], ['Noon', 'false'], ['Winter', 'false'], ['Dusk', 'false']]), lights)
    const worn = await tray.locator('[data-model-surface-part]').evaluateAll(all => all.map(one => one.textContent).sort())
    check('the surfaces row shows one swatch for each surface, the four walls as one',
      JSON.stringify(worn) === JSON.stringify(['Deck', 'Floor', 'Ground', 'Roof', 'Wall ×4']), worn)
    check('the hint still says press anything to add detail with the tray open', (await page.locator('[class*="hint"]').innerText()) === 'Press anything to add detail to it.',
      await page.locator('[class*="hint"]').innerText())
    const trayBox = await boxOf(page, '[data-model-detail]')
    const stageBox = await boxOf(page, '[data-model-stage]')
    check('the tray sits inside the stage, clear of the chat column', trayBox.right <= stageBox.right && trayBox.bottom <= stageBox.bottom && trayBox.x > 400, trayBox)
    await shot('detail-2-tray')

    // ── One part's surface changes, and only that part ───────────────────
    await tray.locator('[data-model-surface-part="Floor"]').click()
    await tray.locator('[data-model-surface="oak_wood_planks"]').waitFor()
    const pressed = await tray.locator('[data-model-surface][aria-pressed="true"]').getAttribute('data-model-surface')
    check('choosing the floor lists surfaces with the one it wears pressed', pressed === 'wood_floor_worn', pressed)
    check('the hint names the part being changed', (await page.locator('[class*="hint"]').innerText()) === 'Choose a surface for Floor.',
      await page.locator('[class*="hint"]').innerText())
    await shot('detail-3-floor')
    await tray.locator('[data-model-surface="oak_wood_planks"]').click()
    await page.waitForFunction(() => document.querySelector('[data-model-surface="oak_wood_planks"]:disabled') === null, undefined, { timeout: 10_000 })
    check('pressing a surface asks Blender to change the floor alone',
      JSON.stringify(changes) === JSON.stringify([{ action: 'surface', parts: ['Floor'], detail: 'oak_wood_planks' }]), changes)
    await tray.locator('[data-model-light="belfast_sunset_puresky"]').click()
    await page.waitForTimeout(300)
    check('pressing Dusk asks Blender for that light', changes.at(-1)?.action === 'light' && changes.at(-1)?.name === 'belfast_sunset_puresky', changes.at(-1))
    await tray.getByRole('button', { name: 'Close light and surfaces' }).click()
    await tray.waitFor({ state: 'detached' })
    changes.length = 0

    // ── Step back to Simple, and forward again from the same camera ──────
    await page.locator('[data-model-stage-pick="simple"]').click()
    await page.waitForFunction(() => document.querySelector('[data-model-state]')?.textContent === 'Simple stage. Changes stay on it.', undefined, { timeout: 30_000 })
    await page.waitForTimeout(1_500)
    check('Simple asked Blender for the stage alone', JSON.stringify(changes.map(one => [one.action, one.name])) === JSON.stringify([['stage', 'simple']]), changes)
    const simple = await canvas()
    const byStage = (stage: string): string => latest.stages.find(one => one.stage === stage)?.version ?? ''
    const [timedDetailed, timedSimple] = [byStage('detailed'), byStage('simple')].map(version => timings.find(one => one.version === version))
    console.log('  timed on this computer:', JSON.stringify({ detailed: timedDetailed?.seen, simple: timedSimple?.seen }))
    // The view draws the place twice a frame under a sunny light, once for the sun's shadow, plus its own floor.
    check('the view timed Detailed once it showed, drawing at least the file\'s 215,886 triangles',
      timedDetailed?.seen !== undefined && timedDetailed.seen.frameMs > 0 && timedDetailed.seen.triangles >= 215_886, timedDetailed)
    check('the view timed Simple too, as a lighter frame',
      timedSimple?.seen !== undefined && timedSimple.seen.triangles < (timedDetailed?.seen?.triangles ?? 0), timedSimple)
    check('Simple shows a different picture from Detailed', !simple.equals(detailed), '')
    check('Simple is lit by the studio light, so no light was fetched for it', lightFiles.length === 1, lightFiles)
    await shot('detail-4-simple')
    await page.locator('[data-model-stage-pick="detailed"]').click()
    await page.waitForFunction(() => document.querySelector('[data-model-state]')?.textContent === 'Matches Blender', undefined, { timeout: 30_000 })
    await page.waitForTimeout(1_500)
    const again = await canvas()
    // The camera's pose goes through a round trip of floating point, which can move an edge by part of a pixel.
    // Written as text, because tsx names the functions it compiles with a helper the page does not have.
    const moved = await page.evaluate(`(async () => {
      const pixels = async (data) => {
        const picture = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob())
        const pen = new OffscreenCanvas(picture.width, picture.height).getContext('2d')
        pen.drawImage(picture, 0, 0)
        return pen.getImageData(0, 0, picture.width, picture.height).data
      }
      const a = await pixels('${detailed.toString('base64')}')
      const b = await pixels('${again.toString('base64')}')
      let count = 0
      for (let at = 0; at < a.length; at += 4) {
        if (Math.max(Math.abs(a[at] - b[at]), Math.abs(a[at + 1] - b[at + 1]), Math.abs(a[at + 2] - b[at + 2])) > 8) count += 1
      }
      return { count, of: a.length / 4 }
    })()`) as { count: number; of: number }
    check('Detailed comes back as it was, from the same camera (under 1 pixel in 10,000 moved)', moved.count / moved.of < 0.0001, moved)
    check('a version shown again is not timed again', timings.length === 2, timings.map(one => one.version))
    await shot('detail-5-detailed-again')

    // ── The angle on screen, for Blender to render the same view, roof on as Blender has it ─
    await page.locator('[data-model-open] button', { hasText: 'Outside' }).click()
    await page.waitForTimeout(800)
    await page.locator('[data-model-menu="render"]').click()
    await page.getByRole('menuitem', { name: /Still/ }).click()
    await page.waitForTimeout(500)
    const still = changes.find(one => one.action === 'still')
    check('Render asks Blender for a still from the angle on screen', still?.view !== undefined, still)
    await writeFile(join(out, 'view.json'), JSON.stringify(still?.view ?? null))
    await page.locator('[data-model-stage] canvas').first().screenshot({ path: join(out, 'viewer.png') })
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
