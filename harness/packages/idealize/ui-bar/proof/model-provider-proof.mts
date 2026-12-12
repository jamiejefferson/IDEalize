/**
 * Proof run (not a vitest spec): boot the REAL assembled IDEalize app on a
 * blank scratch home with placeholder connections and prove in a headless
 * browser that the chat model list can be narrowed to one provider.
 *
 * 1. The Provider chips name every connection with its model count, and the
 *    counts add up to the whole list.
 * 2. Anthropic leaves only models reached with the Anthropic key; OpenRouter
 *    only OpenRouter's; a search stays inside the chosen provider.
 * 3. No batch-only version is offered, because none of them answers a chat.
 * 4. The chips, the list and the footer fit the window in light and dark.
 *
 * A local fixture supplies provider responses for a repeatable catalogue check.
 *
 * Usage: OUT=<dir> pnpm exec tsx packages/idealize/ui-bar/proof/model-provider-proof.mts
 */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'
import { settle as settleApp, watchLaunch } from '../../../../.idealize/proof-settle.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof'
await mkdir(out, { recursive: true })
const root = await mkdtemp(join(tmpdir(), 'imp-'))
const home = join(root, 'home')
const dshHome = join(root, 'dsh')
for (const dir of [home, dshHome]) await mkdir(dir, { recursive: true })
const env: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: home,
  DSH_HOME: dshHome,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  IDEALIZE_SOCK: join(root, 's'),
  OPENROUTER_API_KEY: 'placeholder-never-sent',
  ANTHROPIC_API_KEY: 'placeholder-never-sent',
  FAL_KEY: '',
}
delete env.IDEALIZE_FREETOKENS_SERVER
await writeFile(join(dshHome, 'settings.yaml'), [
  'idealize-tour:', '  hasSeenTour: true',
  'llm-pi-ai:', '  providers:',
  '    openai-codex:', '      apiKeyEnv: OPENAI_CODEX_API_KEY',
  '    anthropic:', '      apiKeyEnv: ANTHROPIC_API_KEY',
  '    openrouter:', '      apiKeyEnv: OPENROUTER_API_KEY', '',
].join('\n'))

await writeFile(join(dshHome, '.idealize-oauth.json'), JSON.stringify({
  'openai-codex': { type: 'oauth', accountId: 'test', access: 'local-test', refresh: '', expires: Date.now() + 3600000 },
}))
const directories = join(root, 'directories.mjs')
await writeFile(directories, `
const real = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = String(input)
  if (url.startsWith('https://chatgpt.com/backend-api/codex/models?')) {
    if (init?.headers?.authorization !== 'Bearer local-test') return new Response(null, { status: 401 })
    return Response.json({ models: [
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', supported_in_api: true,
        context_window: 272000, input_modalities: ['text', 'image'], supported_reasoning_levels: [{ effort: 'medium' }] },
      { slug: 'hidden-test', visibility: 'hide', context_window: 272000 },
    ] })
  }
  if (url.startsWith('https://api.anthropic.com/v1/models')) return Response.json({
    data: [{ id: 'claude-test-release', display_name: 'Claude Test Release' }],
  })
  if (url === 'https://openrouter.ai/api/v1/models') return Response.json({ data:
    ['openai/gpt-6.3-astra', 'anthropic/claude-opus-5.5', 'example/model:batch'].map(id => ({
      id, name: id, context_length: 272000, architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      supported_parameters: ['tools'], pricing: { prompt: '0.000001', completion: '0.000002' },
    }))
  })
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
const stamps: string[] = []
const failures: string[] = []
function check(claim: string, pass: boolean, detail: unknown): void {
  const line = `${pass ? 'PASS' : 'FAIL'} ${claim}: ${JSON.stringify(detail)}`
  stamps.push(line)
  console.log(line)
  if (!pass) failures.push(claim)
}

const app = spawn(
  'node',
  ['--import', directories, '--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'idealize', '--host', '127.0.0.1', '--port', String(port)],
  { cwd: repoRoot, env, stdio: ['ignore', 'ignore', 'pipe'] },
)
app.stderr.on('data', (chunk: Buffer) => { process.stderr.write(`  host! ${chunk.toString()}`) })
try {
  interface State { providers: { provider: string; displayName: string; auth: string; connected: boolean; models: string[] }[] }
  let state: State | undefined
  // OpenRouter's directory lands a moment after the start; wait for a model only it lists.
  for (const deadline = Date.now() + 180_000; ;) {
    if (Date.now() > deadline) throw new Error('the live OpenRouter list never arrived')
    state = await fetch(`${base}/idealize/models/state`).then(async response => await response.json() as State).catch(() => undefined)
    if (state?.providers.find(row => row.provider === 'openrouter')?.models.includes('openai/gpt-6.3-astra') === true) break
    await new Promise(resolve => setTimeout(resolve, 1_000))
  }
  const offered = state.providers.filter(row => row.models.length > 0 && (row.connected || row.auth === 'free'))
  console.log(`connections: ${JSON.stringify(offered.map(row => [row.provider, row.displayName, row.models.length]))}`)
  check('the signed-in catalogue lists only the visible test model',
    JSON.stringify(offered.find(row => row.provider === 'openai-codex')?.models) === '["gpt-6.3-astra"]', 'ChatGPT')
  check('a new Anthropic id joins the shipped models',
    offered.some(row => row.provider === 'anthropic' && row.models.includes('claude-test-release')), 'Anthropic')
  const batch = offered.flatMap(row => row.models).filter(id => id.endsWith(':batch'))
  check('no batch-only version is offered', batch.length === 0, { batch: batch.length })

  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 }, deviceScaleFactor: 2, locale: 'en-GB' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => { errors.push(String(error)) })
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
  const list = page.locator('[data-model-browser="chat"]')
  const total = async (): Promise<number[]> =>
    ((await list.locator('[data-browser-count]').textContent()) ?? '').match(/\d+/g)?.map(Number) ?? []
  const rows = async (): Promise<string[]> =>
    await list.locator('[data-browser-row]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-browser-row') ?? ''))

  for (const shade of ['Light', 'Dark'] as const) {
    await clearScrims()
    await page.getByRole('button', { name: 'Appearance', exact: true }).click()
    await page.getByRole('button', { name: shade, exact: true }).first().click()
    await page.waitForTimeout(700)
    await clearScrims()
    await page.getByRole('button', { name: 'Models', exact: true }).click()
    await page.locator('[data-view-action="chat"]').click({ timeout: 60_000 })
    await list.locator('[data-browser-row]').first().waitFor({ timeout: 60_000 })
    await page.waitForTimeout(500)
    await page.screenshot({ path: join(out, `provider-all-${shade.toLowerCase()}.png`) })

    const chips = await list.locator('[data-browser-provider]').evaluateAll(nodes =>
      nodes.map(node => ({ id: node.getAttribute('data-browser-provider') ?? '', text: node.textContent ?? '' })))
    const [, all = 0] = await total()
    const counts = chips.map(chip => Number(/(\d+)$/.exec(chip.text)?.[1] ?? 0))
    check(`${shade}: a chip per connection, counting the whole list`,
      chips.length === offered.length && counts.reduce((sum, count) => sum + count, 0) === all, { chips, all })
    for (const id of ['openai-codex', 'anthropic', 'openrouter']) {
      const chip = list.locator(`[data-browser-provider="${id}"]`)
      if (await chip.count() === 0) {
        check(`${shade}: ${id} can be chosen`, false, 'no chip')
        continue
      }
      await list.locator('[data-browser-list]').evaluate((node) => { node.scrollTop = 4_000 })
      await chip.click()
      await page.waitForTimeout(300)
      const seen = await rows()
      const [shown] = await total()
      check(`${shade}: ${id} alone, from its first row`,
        seen.length > 0 && seen.every(value => value.startsWith(`${id} `)) && shown === offered.find(row => row.provider === id)?.models.length,
        { shown, first: seen.slice(0, 3) })
      await list.locator('[data-browser-search]').fill(id === 'anthropic' ? 'test release' : '6.3 astra')
      await page.waitForTimeout(300)
      const found = await rows()
      check(`${shade}: a search stays inside ${id}`, found.length > 0 && found.every(value => value.startsWith(`${id} `)), found)
      await list.locator('[data-browser-row]').first().click()
      await list.locator('[data-browser-search]').fill('')
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(out, `provider-${id}-${shade.toLowerCase()}.png`) })
      await chip.click()
    }
    const fit = await list.evaluate((node) => {
      const dialog = node.getBoundingClientRect()
      const pane = node.querySelector('[data-browser-list]')!.getBoundingClientRect()
      const apply = node.querySelector('[data-browser-apply]')!.getBoundingClientRect()
      return { top: dialog.top, bottom: window.innerHeight - dialog.bottom, listHeight: Math.round(pane.height), applyInside: apply.bottom <= dialog.bottom }
    })
    check(`${shade}: the window fits, with four rows or more in view`,
      fit.top >= 0 && fit.bottom >= 0 && fit.applyInside && fit.listHeight >= 4 * 62, fit)
    await list.getByRole('button', { name: 'Cancel' }).click()
    await page.getByRole('button', { name: 'Models', exact: true }).click()
  }
  check('no page errors', errors.length === 0, errors)
  await browser.close()
} finally {
  app.kill('SIGTERM')
  await new Promise(resolve => setTimeout(resolve, 1_500))
  if (app.exitCode === null) app.kill('SIGKILL')
  await writeFile(join(out, 'model-provider-proof.txt'), `${stamps.join('\n')}\n`)
  await rm(root, { recursive: true, force: true })
}
if (failures.length > 0) {
  console.error(`FAILED: ${failures.join('; ')}`)
  process.exit(1)
}
console.log(`all checks passed; captures in ${out}`)
