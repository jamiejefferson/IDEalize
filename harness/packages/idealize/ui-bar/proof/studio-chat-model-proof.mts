/**
 * Proof run (not a vitest spec): boot the assembled IDEalize app on a blank
 * scratch home and prove, in a headless browser, that Studio and 3D run on
 * chat models of their own and that a Google key connects pictures.
 *
 * 1. The Models pane lists 3D and Studio chat apart from Chat, says which were
 *    picked by the app, and counts Google in the Studio row.
 * 2. A picture chat launched from the welcome card starts on Studio's model:
 *    neither Chat's default nor the entry an old build left for the brain.
 * 3. A model chosen on the Studio chat row is the one the next picture chat gets.
 *
 * Keys are placeholders, so no model is called and nothing is charged. HOME,
 * DSH_HOME and the app's socket sit inside a temporary directory.
 *
 * Usage: OUT=<dir> pnpm exec tsx packages/idealize/ui-bar/proof/studio-chat-model-proof.mts
 */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Resolved from apps/web's devDependency: the proof borrows the web e2e browser.
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'
import { settle as settleApp, watchLaunch } from '../../../../.idealize/proof-settle.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof'
await mkdir(out, { recursive: true })
const root = await mkdtemp(join(tmpdir(), 'iscm-'))
const home = join(root, 'home')
const dshHome = join(root, 'dsh')
const projects = [join(root, 'project'), join(root, 'second')]
for (const dir of [home, join(dshHome, 'service-catalogues'), ...projects]) await mkdir(dir, { recursive: true })
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, USER: 'proof', HOME: home, DSH_HOME: dshHome,
  XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
  IDEALIZE_SOCK: join(root, 's'),
  ANTHROPIC_API_KEY: 'placeholder', OPENROUTER_API_KEY: 'placeholder', GOOGLE_API_KEY: 'placeholder', FAL_KEY: 'placeholder',
}
const CHAT = { provider: 'anthropic', model: 'claude-opus-5' }
const LEFTOVER = { provider: 'anthropic', model: 'claude-sonnet-5' }
await writeFile(join(dshHome, 'settings.yaml'), [
  'idealize-tour:', '  hasSeenTour: true',
  'agent-default-model:', `  provider: ${CHAT.provider}`, `  model: ${CHAT.model}`,
  'idealize-activity-pills:', '  models:', '    gallery:', `      provider: ${LEFTOVER.provider}`, `      model: ${LEFTOVER.model}`,
  'llm-pi-ai:', '  providers:', '    anthropic:', '      apiKeyEnv: ANTHROPIC_API_KEY', '    openrouter:', '      apiKeyEnv: OPENROUTER_API_KEY',
  '    google:', '      apiKeyEnv: GOOGLE_API_KEY', '',
].join('\n'))
// The list a working Google key would have fetched; the placeholder is refused, which leaves this one standing.
await writeFile(join(dshHome, 'service-catalogues', 'google.json'), JSON.stringify({
  fetchedAt: new Date().toISOString(),
  models: [{ id: 'gemini-nano-banana-3', name: 'Nano Banana 3', artefact: 'image', inputModalities: ['text', 'image'], outputMediaTypes: ['image/jpeg'] }],
}))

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

interface Choice { provider: string; model: string; automatic?: boolean }
interface State { default: Choice | null; spaces: Record<'studio' | '3d', Choice | null> }
const readState = async (): Promise<State> => await (await fetch(`${base}/idealize/models/state`)).json() as State

const app = spawn('node', ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'idealize', '--host', '127.0.0.1', '--port', String(port)], { cwd: repoRoot, env, stdio: ['ignore', 'ignore', 'pipe'] })
app.stderr.on('data', (chunk: Buffer) => { process.stderr.write(`  host! ${chunk.toString()}`) })
try {
  let state: State | undefined
  for (const deadline = Date.now() + 180_000; state?.spaces?.studio == null;) {
    if (app.exitCode !== null || Date.now() > deadline) throw new Error('the host never offered a Studio model')
    await new Promise(resolve => setTimeout(resolve, 1_000))
    state = await readState().catch(() => undefined)
  }
  const { studio, '3d': scene } = state.spaces
  check('Chat keeps its own default', state.default?.model === CHAT.model, state.default)
  check('Studio starts on a model the app picked', studio.automatic === true && studio.model !== CHAT.model && studio.model !== LEFTOVER.model, studio)
  check('3D starts on a model the app picked', scene?.automatic === true, scene)

  for (const path of projects) {
    const created = await fetch(new URL('/api/workspace.create', base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-idealize-auth': '1' },
      body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'workspace.create', payload: { path } }),
    })
    if (!created.ok) throw new Error(`the project could not be made: ${String(created.status)}`)
  }

  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: 2, locale: 'en-GB' })).newPage()
  page.setDefaultTimeout(20_000)
  const errors: string[] = []
  page.on('pageerror', (error) => { errors.push(String(error)) })
  /** Every model the window puts on a chat, in order. */
  const selected: Choice[] = []
  page.on('request', (request) => {
    if (!request.url().includes('selectModel')) return
    const { payload } = request.postDataJSON() as { payload: Choice }
    selected.push({ provider: payload.provider, model: payload.model })
  })
  // The services refuse a placeholder key, and the pane would then read each one as not connected.
  await page.route('**/idealize/brains/services/check', route => route.fulfill({ json: { check: 'working' } }))
  await watchLaunch(page)
  await page.goto(base, { waitUntil: 'load' })
  await settleApp(page, { ready: page.getByRole('button', { name: 'Models', exact: true }) })
  const clearScrims = async (): Promise<void> => {
    for (let round = 0; round < 12; round += 1) {
      if (await page.locator('[data-shell-overlay] [class*="scrim"]').count() === 0) return
      const later = page.getByRole('button', { name: 'Configure later' })
      if (await later.count() > 0) await later.first().click({ timeout: 5_000 }).catch(() => undefined)
      else await page.keyboard.press('Escape')
      await page.waitForTimeout(400)
    }
  }
  try {
    await clearScrims()
    const launchPicture = async (project: string): Promise<Choice | undefined> => {
      selected.length = 0
      const row = page.getByText(project, { exact: true }).first()
      await row.hover()
      if (await page.locator('[data-view-tile="studio"]').count() === 0) await page.getByRole('button', { name: `New chat in ${project}` }).click()
      await page.locator('[data-view-tile="studio"] button').first().click()
      await page.locator('[data-gallery-kind="image"], [data-gallery-kind="gallery"]').first().waitFor().catch(() => undefined)
      await page.waitForTimeout(1_500)
      return selected.at(-1)
    }

    const pane = page.getByRole('region', { name: 'Models' })
    await page.getByRole('button', { name: 'Models', exact: true }).click()
    await pane.locator('[data-view="studioChat"] [data-view-main]').waitFor()
    await page.waitForTimeout(2_000)
    const rows = async (): Promise<Record<string, string>> => Object.fromEntries(await Promise.all(
      ['chat', '3d', 'studio', 'studioChat'].map(async id => [id, (await pane.locator(`[data-view="${id}"]`).innerText()).replace(/\s*\n\s*/g, ' | ')] as const),
    ))
    const shown = await rows()
    console.log(JSON.stringify(shown, null, 2))
    check('the Studio chat row says the app picked it', shown.studioChat!.includes('IDEalize chose a light one'), shown.studioChat)
    check('pictures, video and sound each hold a default', ['Pictures', 'Video', 'Sound'].every(kind => shown.studio!.includes(kind)), shown.studio)
    await page.screenshot({ path: join(out, 'studio-chat-model-automatic.png') })

    const first = await launchPicture('project')
    check('a picture chat starts on Studio\'s model', first?.model === studio.model && first.provider === studio.provider, first)
    await page.screenshot({ path: join(out, 'studio-chat-model-launched.png') })

    if (await pane.count() === 0) await page.getByRole('button', { name: 'Models', exact: true }).click()
    await pane.locator('[data-view-action="studioChat"]').click()
    const picker = page.locator('[data-model-browser]')
    await picker.locator('[data-browser-row]').first().waitFor()
    // The list draws only the rows in view, so the model is searched for first.
    await picker.locator('input').first().fill('Claude Sonnet')
    const target = picker.locator('[data-browser-row^="anthropic claude-sonnet"]').first()
    const wanted = (await target.getAttribute('data-browser-row'))!.split(' ')[1]!
    await target.click()
    await picker.locator('[data-browser-apply]').click()
    await picker.waitFor({ state: 'detached' })
    await page.waitForTimeout(1_000)
    const after = await readState()
    check('choosing one saves it for Studio alone', after.spaces.studio?.model === wanted && after.spaces.studio.automatic === false && after.default?.model === CHAT.model && after.spaces['3d']?.model === scene?.model, { default: after.default, spaces: after.spaces })
    await page.screenshot({ path: join(out, 'studio-chat-model-chosen.png') })
    const second = await launchPicture('second')
    check('the next picture chat starts on the chosen model', second?.model === wanted, second)
    check('the page raised no errors', errors.length === 0, errors)
  } catch (error) {
    await page.screenshot({ path: join(out, 'studio-chat-model-stopped.png') })
    throw error
  } finally {
    await browser.close()
  }
} finally {
  app.kill()
  await rm(root, { recursive: true, force: true })
}
if (failures.length > 0) {
  console.error(`failed: ${failures.join('; ')}`)
  process.exit(1)
}
