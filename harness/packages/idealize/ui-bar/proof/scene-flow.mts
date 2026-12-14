/** Run with pnpm exec tsx packages/idealize/ui-bar/proof/scene-flow.mts on macOS.
 * Set SCENE_PACKAGE to the installed .app to exercise the desktop distribution.
 * A local provider fixture supplies tool calls. The host opens an actual Blender
 * window for an isolated project, updates its model and receives a timed note.
 */
import assert from 'node:assert/strict'
import { readFile, readdir, symlink } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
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
await writeFile(
  join(dshHome, 'settings.yaml'),
  [
    'idealize-tour:',
    '  hasSeenTour: true',
    'llm-pi-ai:',
    '  providers:',
    '    openai-codex:',
    '      apiKeyEnv: OPENAI_CODEX_API_KEY',
    '    anthropic:',
    '      apiKeyEnv: ANTHROPIC_API_KEY',
    '    openrouter:',
    '      apiKeyEnv: OPENROUTER_API_KEY',
    '',
  ].join('\n'),
)

await writeFile(
  join(dshHome, '.idealize-oauth.json'),
  JSON.stringify({
    'openai-codex': {
      type: 'oauth',
      accountId: 'test',
      access: 'local-test',
      refresh: '',
      expires: Date.now() + 3600000,
    },
  }),
)
const directories = join(root, 'directories.mjs')
await writeFile(
  directories,
  `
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

  if (url.includes('/chat/completions')) {
    const body=JSON.parse(init.body)
    const tools=body.tools?.map(x=>x.function.name)??[]
    const latest=body.messages.at(-1)
    const active=tools.includes('blender_scene')
    const n=body.messages.filter(m=>m.role==='tool').length
    const edit=n===1?{parts:[{shape:'cylinder',name:'Plinth',size:[2,2,.2],colour:'#317A69',bevel:.04},{shape:'sphere',name:'Ball',at:[0,0,1],colour:'#FF5F18',keys:[{frame:1,at:[0,0,1]},{frame:24,at:[.3,0,1]}]}],end:24}:{parts:[{name:'Ball',colour:'#2244ee'}]}
    const action=n===0?'inspect':'edit'
    const args=JSON.stringify(n===0?{action}:{action,scene:JSON.stringify(edit)})
    const call=active && (n===0||n===1||n===2&&latest.role==='user')
    console.error('STUB',url,active,n,latest.role,JSON.stringify(latest.content).slice(-200))
    const delta=call?{tool_calls:[{index:0,id:'scene'+n,type:'function',function:{name:'blender_scene',arguments:args}}]}:{content:'Scene ready.'}
    const events=[{role:'assistant'},delta,{}].map((delta,i)=>({id:'chatcmpl-STUB',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason:i===2?(call?'tool_calls':'stop'):null}]}))
    return new Response(events.map(event=>'data: '+JSON.stringify(event)+'\\n\\n').join('')+'data: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}})
  }
  return real(input, init)
}
`,
)

const port = await new Promise<number>((resolve, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    server.close(() => {
      resolve(typeof address === 'object' && address !== null ? address.port : 0)
    })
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

const pkg = process.env.SCENE_PACKAGE
const modules = pkg && join(pkg, 'Contents/Resources/app.asar.unpacked/node_modules')
if (modules) {
  const profile = join(dshHome, 'profiles', 'idealize')
  await mkdir(profile, { recursive: true })
  await mkdir(join(profile,"node_modules"))
  await symlink(join(modules,"@idealize"),join(profile,"node_modules","@idealize"))
  await writeFile(
    join(profile, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-idealize',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@idealize/bundle-idealize'] } },
    }),
  )
  for (const file of ['cordis.yml', 'cordis.patch.yml']) await writeFile(join(profile, file), '[]\n')
}
const app = spawn(
  'node',
  [
    '--import',
    directories,
    ...(modules ? [join(modules, '@deepseek-ai/dsh/lib/bin.js')] : ['--import', 'tsx/esm', 'apps/cli/src/bin.ts']),
    '--profile',
    'idealize',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
  ],
  { cwd: repoRoot, env, stdio: ['ignore', 'ignore', 'pipe'] },
)
app.stderr.on('data', (chunk: Buffer) => {
  process.stderr.write(`  host! ${chunk.toString()}`)
})
try {
  interface State {
    providers: { provider: string; displayName: string; auth: string; connected: boolean; models: string[] }[]
  }
  let state: State | undefined
  // OpenRouter's directory lands a moment after the start; wait for a model only it lists.
  for (const deadline = Date.now() + 180_000; ;) {
    if (app.exitCode !== null) throw Error('Host stopped')
    if (Date.now() > deadline) throw new Error('the live OpenRouter list never arrived')
    state = await fetch(`${base}/idealize/models/state`)
      .then(async (response) => (await response.json()) as State)
      .catch(() => undefined)
    if (state?.providers.find((row) => row.provider === 'openrouter')?.models.includes('openai/gpt-6.3-astra') === true)
      break
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  const offered = state.providers.filter((row) => row.models.length > 0 && (row.connected || row.auth === 'free'))
  console.log(
    `connections: ${JSON.stringify(offered.map((row) => [row.provider, row.displayName, row.models.length]))}`,
  )
  check(
    'the signed-in catalogue lists only the visible test model',
    JSON.stringify(offered.find((row) => row.provider === 'openai-codex')?.models) === '["gpt-6.3-astra"]',
    'ChatGPT',
  )
  check(
    'a new Anthropic id joins the shipped models',
    offered.some((row) => row.provider === 'anthropic' && row.models.includes('claude-test-release')),
    'Anthropic',
  )
  const batch = offered.flatMap((row) => row.models).filter((id) => id.endsWith(':batch'))
  check('no batch-only version is offered', batch.length === 0, { batch: batch.length })

  const projectDir = join(root, 'project')
  await mkdir(projectDir)
  const created = await fetch(new URL('/api/workspace.create', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-idealize-auth': '1' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method: 'workspace.create',
      payload: { path: projectDir },
    }),
  })
  console.log(`workspace.create: ${String(created.status)}`)
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] })
  const context = await browser.newContext({
    viewport: { width: 1440, height: 940 },
    deviceScaleFactor: 1,
    locale: 'en-GB',
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('response', async (r) => {
    if (r.status() >= 400) console.log('HTTP', r.status(), r.url(), (await r.text().catch(() => '')).slice(0, 180))
  })
  page.on('pageerror', (error) => {
    errors.push(String(error))
  })
  console.log('Home', dshHome)
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('Browser error', m.text().slice(0, 240))
  })
  page.on('pageerror', (e) => console.log('PAGE', e.message))
  await watchLaunch(page)
  await page.goto(base, { waitUntil: 'load' })
  await settleApp(page, { ready: page.getByRole('button', { name: 'Models', exact: true }) })
  const clearScrims = async (): Promise<void> => {
    for (let round = 0; round < 12; round += 1) {
      if ((await page.locator('[data-shell-overlay] [class*="scrim"]').count()) === 0) return
      const later = page.getByRole('button', { name: 'Configure later' })
      if ((await later.count()) > 0)
        await later
          .first()
          .click({ timeout: 5_000 })
          .catch(() => undefined)
      else await page.keyboard.press('Escape')
      await page.waitForTimeout(400)
    }
  }

  await clearScrims()
  page.setDefaultTimeout(18000)
  try {
    console.log((await page.locator('body').innerText()).slice(0, 900))
    if ((await page.locator('[data-view-tile="3d"]').count()) === 0)
      await page
        .getByText('project', { exact: true })
        .first()
        .click({ timeout: 3000 })
        .catch(() => {})
    await page.locator('[data-view-tile="3d"] button').first().click()
    const rootView = page.locator('[data-gallery-kind="3d"]')
    await rootView.waitFor()
    const composer = page.locator('[data-composer-card] textarea').first()
    await composer.fill('Create a green plinth with a moving orange ball in Blender.')
    await composer.press('Enter')
    page.setDefaultTimeout(60000)
    const canvas = rootView.locator('canvas')
    await canvas.waitFor()
    await page.waitForTimeout(650)
    await page.screenshot({ path: join(out, 'scene.png') })
    await rootView.getByText('Play', { exact: true }).click()
    await page.waitForTimeout(300)
    await rootView.getByText('Pause', { exact: true }).click()
    await canvas.click()
    await rootView
      .locator('button')
      .filter({ hasText: /add note/i })
      .click()
    await rootView.locator('textarea').fill('Make this part blue')
    await page.screenshot({ path: join(out, 'review.png') })
    const [chat] = await readdir(join(dshHome, 'blender'))
    assert(chat)
    const dir = join(dshHome, 'blender', chat)
    const version = async () => JSON.parse(await readFile(join(dir, 'latest.json'), 'utf8')).version
    const before = await version()
    const old = await canvas.elementHandle()
    await rootView.locator('[data-notes-send]').click()
    await page.waitForFunction((el) => !el.isConnected, old)
    await canvas.waitFor()
    const after = await version()
    assert.notEqual(before, after)
    const glb = await readFile(join(dir, after, 'Scene.glb'))
    const scene = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)))
    assert(scene.animations.length > 0)
    assert(
      scene.materials.some(
        (m: { pbrMetallicRoughness: { baseColorFactor: number[] } }) =>
          m.pbrMetallicRoughness.baseColorFactor[2]! > 0.7,
      ),
    )
    await page.waitForTimeout(400)
    await page.screenshot({ path: join(out, 'edited.png') })
    await page.getByRole('button', { name: 'Appearance', exact: true }).click()
    await page.getByRole('tab', { name: '3D', exact: true }).click()
    await page.getByRole('slider', { name: 'Horizon', exact: true }).press('ArrowRight')
    await page.waitForTimeout(650)
    await page.screenshot({ path: join(out, 'grid.png') })
    console.log('grid', await page.locator('[data-model-grid]').first().getAttribute('height'))
    assert.equal(await page.locator('[data-model-grid]').first().getAttribute('height'), '51%')
    assert.deepEqual(errors, [])
    console.log('PASS scene review and grid')
  } finally {
    console.log((await page.locator('body').innerText()).slice(-1300))
    await page.screenshot({ path: join(out, 'last.png') })
    await browser.close()
  }
} finally {
  app.kill('SIGTERM')
  console.log('Scratch files and Blender window', root)
}
