/**
 * Proof run (not a vitest spec) for 1.1's "waiting for you": the chain from a
 * Claude Code hook, through `idealize turn wait`, to the bell on the chat's
 * sidebar row, end to end and with no real Claude.
 *
 * A stand-in executable named `claude` leads the scratch PATH. The app
 * launches it the way it launches Claude Code, so it receives the real
 * `--settings <file>`. It reads that file, records which hooks it holds, and
 * runs the exact command lines the hooks name: PermissionRequest for the
 * first wait, the Notification hook for the second, Stop to end each. The
 * `idealize` on the PATH is this checkout's built command.
 *
 * The host boots with its launch gate SHUT, as the packaged app runs: only
 * then does a chat's shell get the session id and key `idealize` speaks with.
 * The embedded terminal comes from a proof-only pty host written into the
 * scratch root (the Electron shell's own is never started).
 *
 * Isolation: the run refuses to start unless `DSH_HOME` and `HOME` both point
 * inside the temporary directory it made. Every `DSH_*` and `IDEALIZE_*`
 * variable of the calling shell is dropped, and the PATH is rebuilt from the
 * scratch bin and the system folders, so neither the live app nor a real
 * `claude` can be reached. The browser is headless.
 *
 * Unproven here: a real Claude Code firing these hooks at a real prompt, the
 * macOS notification itself (the run sees the request for one), Telegram and
 * the Dock badge.
 *
 * Usage: OUT=.idealize/proof/waiting pnpm exec tsx packages/idealize/ui-terminal/proof/waiting-proof.mts
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Resolved from apps/web's devDependency: the proof borrows the web e2e browser.
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'
import type { Locator } from '../../../../apps/web/node_modules/playwright/index.mjs'
import { assertSettled, settle, watchLaunch } from '../../../../.idealize/proof-settle.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof/waiting'
await mkdir(out, { recursive: true })

// ── Isolation, verified before anything is written ─────────────────────────
const root = await realpath(await mkdtemp(join(tmpdir(), 'idealize-waiting-proof-')))
const home = join(root, 'home')
const dshHome = join(root, 'dsh-home')
const projectDir = join(root, 'project')
const bin = join(root, 'bin')
const standIn = join(root, 'stand-in')
for (const dir of [home, dshHome, projectDir, bin, standIn]) await mkdir(dir, { recursive: true })
await writeFile(join(projectDir, 'README.md'), '# Waiting proof\n')
// An empty rc file: a first interactive zsh in a blank home would otherwise offer its new-user questions.
await writeFile(join(home, '.zshrc'), '')

/** The calling shell's environment without anything the live app exported. */
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(DSH_|IDEALIZE_|CLAUDE)/.test(key)),
)
const launchToken = randomBytes(32).toString('hex')
const env: Record<string, string | undefined> = {
  ...inherited,
  HOME: home,
  DSH_HOME: dshHome,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  // Only the scratch bin and the system folders: the person's own `claude` is on none of them.
  PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
  IDEALIZE_SKIP_TOUR: '1',
  PROOF_LAUNCH_TOKEN: launchToken,
}
if (env.DSH_HOME?.startsWith(root) !== true || env.HOME?.startsWith(root) !== true) {
  throw new Error('refusing to run: DSH_HOME and HOME must both be inside the scratch root')
}
const leaked = Object.keys(env).filter(key => /^(DSH_|IDEALIZE_)/.test(key) && !['DSH_HOME', 'IDEALIZE_SKIP_TOUR'].includes(key))
if (leaked.length > 0) throw new Error(`refusing to run: the live app's variables would reach the scratch host: ${leaked.join(', ')}`)
console.log(`isolated: HOME=${String(env.HOME)}`)
console.log(`isolated: DSH_HOME=${String(env.DSH_HOME)}`)
console.log(`isolated: PATH=${String(env.PATH)}`)

// ── The scratch bin: node, this checkout's `idealize`, and the stand-in ────
await symlink(process.execPath, join(bin, 'node'))
const idealizeCli = join(repoRoot, 'packages', 'idealize', 'comm', 'lib', 'cli.js')
if (!existsSync(idealizeCli)) throw new Error(`no built idealize command at ${idealizeCli}; run pnpm run build:lib first`)
await writeFile(join(bin, 'idealize'), `#!/bin/sh\nexec node '${idealizeCli}' "$@"\n`)

/** The events whose hooks must report a wait, and the Notification types that count. */
const WAITING_EVENTS = ['PermissionRequest', 'Elicitation', 'Notification'] as const
const WAITING_MATCHER = 'permission_prompt|elicitation_dialog'

// Reads the settings file the launch named, writes what it holds as
// hooks.json, and leaves each event's command line in its own file so the
// shell runs it byte for byte.
await writeFile(join(standIn, 'read-hooks.mjs'), `
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [file, dir] = process.argv.slice(2)
const report = { settings: file, readable: false, events: [], commands: {}, notificationMatcher: null, missing: [] }
try {
  const hooks = JSON.parse(readFileSync(file, 'utf8')).hooks ?? {}
  report.readable = true
  report.events = Object.keys(hooks)
  for (const [event, groups] of Object.entries(hooks)) {
    const command = groups?.[0]?.hooks?.[0]?.command
    if (typeof command !== 'string') continue
    report.commands[event] = command
    writeFileSync(join(dir, 'cmd-' + event), command)
  }
  report.notificationMatcher = hooks.Notification?.[0]?.matcher ?? null
} catch (error) {
  report.error = String(error)
}
report.missing = ${JSON.stringify(WAITING_EVENTS)}.filter(event => !/idealize turn wait/.test(report.commands[event] ?? ''))
if (report.notificationMatcher !== ${JSON.stringify(WAITING_MATCHER)}) report.missing.push('Notification matcher')
writeFileSync(join(dir, 'hooks.json'), JSON.stringify(report, null, 2))
process.exit(report.missing.length === 0 ? 0 : 3)
`)

// The stand-in. Silent between its first and last line: output after a wait
// would read as the agent working again and end the wait by itself.
await writeFile(join(bin, 'claude'), `#!/bin/sh
# Stand-in for Claude Code, written by waiting-proof.mts. It talks to no model.
DIR='${standIn}'
echo "stand-in claude: started (not the real Claude Code)"
printf '%s\\n' "$*" > "$DIR/argv"
settings=""
previous=""
for arg in "$@"; do
  [ "$previous" = "--settings" ] && settings="$arg"
  case "$arg" in --settings=*) settings="\${arg#--settings=}" ;; esac
  previous="$arg"
done
node "$DIR/read-hooks.mjs" "$settings" "$DIR"
echo "$?" > "$DIR/hooks-exit"
# Run one event's hook, exactly as the settings file wrote its command.
run() { [ -f "$DIR/cmd-$1" ] && sh -c "$(cat "$DIR/cmd-$1")"; }
# Wait for the proof to create a file.
until_file() { n=0; while [ ! -e "$DIR/$1" ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n+1)); done; }
run SessionStart
round=1
for event in PermissionRequest Notification; do
  until_file "go-$round"
  run UserPromptSubmit
  if [ -f "$DIR/cmd-$event" ]; then
    run "$event"
    echo "hook $event" > "$DIR/waited-$round"
  else
    # No such hook in this build's settings: ask the command directly and keep its refusal.
    idealize turn wait > "$DIR/direct-wait-$round.out" 2>&1
    echo "exit $?" >> "$DIR/direct-wait-$round.out"
    echo "no hook for $event" > "$DIR/waited-$round"
  fi
  until_file "release-$round"
  run Stop
  echo done > "$DIR/stopped-$round"
  round=$((round+1))
done
run SessionEnd
echo "stand-in claude: finished"
`)
for (const file of ['idealize', 'claude']) await chmod(join(bin, file), 0o755)

// ── The proof-only pty host ────────────────────────────────────────────────
// `.idealize/proof-terminal-host.mjs` with one difference that this chain
// depends on: the per-chat environment the open route passes (session id,
// host address, session key) reaches the shell, as the desktop shell's does.
const terminalHost = join(root, 'proof-terminal-host.mjs')
await writeFile(terminalHost, `
import { spawn } from 'node:child_process'
export const name = 'proof-desktop-terminals'
export function apply(ctx) {
  const terminals = new Map()
  let counter = 0
  const open = ({ key, cwd, cols = 80, rows = 24, env = {} }) => {
    const existing = key === undefined ? undefined : terminals.get('key:' + key)
    if (existing !== undefined && existing.exit === undefined) return existing
    const id = 'proof-' + String(++counter)
    const child = spawn('/usr/bin/python3', ['-c', "import pty; pty.spawn(['/bin/zsh','-i'])"], {
      cwd,
      env: { ...process.env, ...env, TERM: 'xterm-256color' },
    })
    let buffer = ''
    const listeners = new Set()
    const terminal = {
      id, cols, rows, exit: undefined,
      replay: () => buffer,
      write: (data) => { child.stdin.write(data) },
      resize: (nextCols, nextRows) => { terminal.cols = nextCols; terminal.rows = nextRows },
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      close: () => { child.kill() },
    }
    const emit = (event) => { for (const listener of listeners) listener(event) }
    child.stdout.on('data', (chunk) => { const data = chunk.toString('utf8'); buffer += data; emit({ kind: 'data', data }) })
    child.on('exit', (code) => { terminal.exit = { exitCode: code ?? 0 }; emit({ kind: 'exit', exitCode: code ?? 0 }) })
    terminals.set(id, terminal)
    if (key !== undefined) terminals.set('key:' + key, terminal)
    return terminal
  }
  ctx.provide('desktopTerminals', { open, get: (id) => terminals.get(id) })
  ctx.effect(() => () => { for (const terminal of terminals.values()) terminal.close() }, 'proof terminals')
}
`)
const terminalPatch = join(root, 'terminal.patch.yml')
await writeFile(terminalPatch, ['- insert:', '    - id: proof-desktop-terminals', `      name: '${terminalHost}'`, ''].join('\n'))

// ── The host, with its launch gate shut ────────────────────────────────────
const gate = join(root, 'launch-gate.mjs')
await writeFile(gate, "globalThis[Symbol.for('idealize.launch-token')] = process.env.PROOF_LAUNCH_TOKEN\n")
/** What a caller outside the browser sends to pass the gate as the app. */
const asApp = { 'x-idealize-key': launchToken }

/** A port the OS has just confirmed is free. */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => { resolve(port) })
    })
  })
}

/** Boot `dsh --profile idealize` and wait for an IDEalize route and the RPC channel to answer. */
async function boot(port: number): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ['--import', gate, '--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'idealize', '--patch', terminalPatch, '--host', '127.0.0.1', '--port', String(port)],
    { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  child.stderr?.on('data', (chunk: Buffer) => { process.stderr.write(`  host! ${chunk.toString()}`) })
  const deadline = Date.now() + 180_000
  for (;;) {
    if (child.exitCode !== null) throw new Error(`the host exited with ${String(child.exitCode)} before it listened (its last words are above; a missing frontend needs pnpm run build:web)`)
    if (Date.now() > deadline) throw new Error('the host never started listening')
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/idealize/spaces`, { headers: asApp })
      if (response.ok && Array.isArray((await response.json() as { spaces?: unknown }).spaces)) {
        const probe = await fetch(`http://127.0.0.1:${String(port)}/api/workspace.list`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...asApp },
          body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'workspace.list', payload: {} }),
        })
        if (probe.ok) return child
      }
    } catch {
      // Not listening yet; the loop is the wait.
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
}

/** Stop a booted host and wait for it to exit. */
async function stop(child: ChildProcess): Promise<void> {
  child.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 10_000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

const port = await freePort()
const host = await boot(port)
const base = `http://127.0.0.1:${String(port)}`
console.log(`app: ${base}`)

const created = await fetch(new URL('/api/workspace.create', base), {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...asApp },
  body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'workspace.create', payload: { path: projectDir } }),
})
const workspaceId = (await created.json() as { result?: { value?: { workspace?: { id?: string } } } }).result?.value?.workspace?.id
console.log(`workspace.create: ${String(created.status)} ${String(workspaceId)}`)

const browser = await chromium.launch({ headless: true }).catch(async (error: unknown) => {
  // A browser that never starts must not leave the scratch host running.
  await stop(host)
  throw error
})
const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, deviceScaleFactor: 2, locale: 'en-GB' })
// The cookie the packaged app's windows carry, with the same attributes.
await context.addCookies([{ name: 'idealize_launch', value: launchToken, url: `${base}/`, httpOnly: true, sameSite: 'Strict' }])
const page = await context.newPage()
const errors: string[] = []
page.on('pageerror', (error) => { errors.push(String(error)) })

/** Every notification the page asked the host to raise: the title it carried, and when. */
const notified: { title: string; at: number }[] = []
page.on('request', (request) => {
  if (new URL(request.url()).pathname !== '/idealize/notify/native') return
  const title = (JSON.parse(request.postData() ?? '{}') as { title?: string }).title ?? ''
  notified.push({ title, at: Date.now() })
  console.log(`  notify request: ${JSON.stringify(title)}`)
})
/** The requests for a "waiting for you" notification. */
const waitingNotices = (): number => notified.filter(notice => /waiting for you/.test(notice.title)).length

const passes: string[] = []
const failures: string[] = []
/** Record one expectation and carry on, so a failed state still leaves the others on record. */
function expect(ok: boolean, what: string): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`)
  ;(ok ? passes : failures).push(what)
}

/** Release the browser and the host whatever the outcome. */
async function teardown(): Promise<void> {
  await browser.close().catch(() => undefined)
  await stop(host).catch(() => undefined)
}
/** Report and leave; the exit code says whether every expectation held. */
async function finish(): Promise<never> {
  console.log(`\n${String(passes.length)} passed, ${String(failures.length)} failed`)
  for (const line of failures) console.log(`FAILED ${line}`)
  if (errors.length > 0) console.log(`page errors: ${JSON.stringify(errors)}`)
  console.log(`screenshots: ${join(process.cwd(), out)}`)
  await teardown()
  process.exit(failures.length > 0 || errors.length > 0 ? 1 : 0)
}
process.on('uncaughtException', (error) => {
  console.error(error)
  void teardown().then(() => { process.exit(1) })
})
process.on('unhandledRejection', (reason) => {
  console.error(reason)
  void teardown().then(() => { process.exit(1) })
})

/** Wait for a file the stand-in writes, and read it. */
async function standInFile(name: string, timeout = 30_000): Promise<string> {
  const deadline = Date.now() + timeout
  while (!existsSync(join(standIn, name))) {
    if (Date.now() > deadline) throw new Error(`the stand-in never wrote ${name}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return (await readFile(join(standIn, name), 'utf8')).trim()
}
/** Tell the stand-in to move on. */
async function signal(name: string): Promise<void> {
  await writeFile(join(standIn, name), '')
}
/** The bridge's record of this chat's waits, oldest first. */
async function waitEvents(sessionId: string): Promise<{ seq: number; kind: string; muted?: boolean }[]> {
  const events = await (await fetch(`${base}/idealize/events/recent?since=0`, { headers: asApp })).json() as { seq: number; kind: string; sessionId?: string; muted?: boolean }[]
  return events.filter(event => event.kind === 'agent-waiting' && event.sessionId === sessionId)
}
/** What a sidebar row's status slot shows: the glyph's state and the words a screen reader hears. */
async function rowStatus(row: Locator): Promise<{ bell: boolean; glyph: string | null; label: string }> {
  return await row.evaluate((node) => {
    const glyph = node.querySelector('svg[data-state]')
    const hidden = [...node.querySelectorAll('[class*="visuallyHidden"]')].map(span => span.textContent ?? '')
    return { bell: node.querySelector('svg[data-state="warning"]') !== null, glyph: glyph?.getAttribute('data-state') ?? null, label: hidden.join(' | ') }
  })
}

await watchLaunch(page)
await page.goto(base, { waitUntil: 'load' })
await settle(page, { ready: page.getByRole('button', { name: 'Files', exact: true }) })
for (let attempt = 0; attempt < 8; attempt++) {
  if (await page.locator('[class*="scrim"]').count() === 0) break
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
}
const later = page.getByRole('button', { name: 'Configure later' })
if (await later.isVisible()) await later.click()

// ── A Coding chat, launched the way a person launches one ──────────────────
console.log('\n0-launch')
await page.getByRole('button', { name: /^Coding/ }).first().click()
await page.locator('.xterm').first().waitFor({ timeout: 30_000 })
const argv = await standInFile('argv', 45_000)
await standInFile('hooks-exit')
const hooks = JSON.parse(await standInFile('hooks.json')) as { settings: string; readable: boolean; events: string[]; commands: Record<string, string>; notificationMatcher: string | null; missing: string[] }
console.log(`  the app launched the stand-in with: ${argv}`)
console.log(`  settings file: ${hooks.settings}`)
console.log(`  hooks in it: ${JSON.stringify(hooks.events)}; Notification matcher ${JSON.stringify(hooks.notificationMatcher)}`)
console.log(`  PermissionRequest runs: ${String(hooks.commands.PermissionRequest)}`)
expect(/--settings /.test(argv) && hooks.readable && hooks.settings.startsWith(dshHome), `the launch names a settings file inside the scratch home: ${hooks.settings}`)
expect(
  hooks.missing.length === 0,
  hooks.missing.length === 0
    ? `the settings file hooks PermissionRequest, Elicitation and Notification (${WAITING_MATCHER}) to idealize turn wait`
    : `the settings file lacks waiting hooks for: ${hooks.missing.join(', ')} (it holds ${hooks.events.join(', ')})`,
)

const listed = await (await fetch(`${base}/idealize/comm`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-idealize-auth': '1', ...asApp },
  body: JSON.stringify({ command: 'list', json: true }),
})).json() as { sessions?: { id: string; title?: string; name?: string }[] }
console.log(`  chats: ${JSON.stringify(listed).slice(0, 400)}`)
const sessionId = listed.sessions?.[0]?.id ?? ''
if (sessionId === '') throw new Error('the host lists no chat after the Coding launch')

const sidebar = page.getByRole('tree').first()
const projectRow = sidebar.locator('[role="treeitem"][aria-expanded]').filter({ hasText: 'project' }).first()
const chatRow = sidebar.locator('[role="treeitem"]:not([aria-expanded])').first()
await chatRow.waitFor({ timeout: 15_000 })
await page.waitForTimeout(1_500)
await assertSettled(page, 'waiting-0-launched')
await page.screenshot({ path: join(out, 'waiting-0-launched.png') })
console.log(`  the chat's row before any wait: ${JSON.stringify(await rowStatus(chatRow))}`)

// ── 1. The PermissionRequest hook: bell, label, notification ───────────────
console.log('\n1-waiting')
await signal('go-1')
const how1 = await standInFile('waited-1')
console.log(`  the stand-in reported its wait through: ${how1}`)
if (existsSync(join(standIn, 'direct-wait-1.out'))) {
  const refusal = await standInFile('direct-wait-1.out')
  console.log(`  with no hook to run, \`idealize turn wait\` typed directly answered: ${JSON.stringify(refusal)}`)
  expect(/exit 0$/.test(refusal), `this build's idealize accepts turn wait: ${JSON.stringify(refusal)}`)
}
await chatRow.locator('svg[data-state="warning"]').waitFor({ timeout: 10_000 }).catch(() => undefined)
const waiting1 = await rowStatus(chatRow)
expect(waiting1.bell, `while the agent waits, the chat's row shows the bell: ${JSON.stringify(waiting1)}`)
expect(waiting1.label.includes('Waiting for answer'), `the row's accessible label says so: ${JSON.stringify(waiting1.label)}`)
await page.waitForTimeout(2_500)
const events1 = await waitEvents(sessionId)
console.log(`  bridge events: ${JSON.stringify(events1)}`)
expect(events1.length === 1 && events1[0]?.muted !== true, `the bridge carries one agent-waiting event for the chat, not muted: ${JSON.stringify(events1)}`)
expect(waitingNotices() === 1, `the page asked the host for one "waiting for you" notification: ${JSON.stringify(notified.map(notice => notice.title))}`)
await page.screenshot({ path: join(out, 'waiting-1-bell.png') })

// ── 2. The folded project carries the bell ─────────────────────────────────
console.log('\n2-folded')
await projectRow.click()
// Off the row: under the pointer the row shows its buttons where the mark sits.
await page.mouse.move(900, 600)
const folded = sidebar.locator('[data-project-activity]')
await folded.waitFor({ timeout: 5_000 }).catch(() => undefined)
const foldedState = await folded.count() === 0
  ? null
  : await folded.first().evaluate(node => ({ activity: node.getAttribute('data-project-activity'), title: node.getAttribute('title'), bell: node.querySelector('svg[data-state="warning"]') !== null }))
const foldedSeen = foldedState !== null && await folded.first().locator('svg[data-state="warning"]').isVisible()
expect(foldedState?.activity === 'waiting' && foldedSeen && foldedState.title === 'A chat here is waiting for you', `the folded project shows the bell and says a chat is waiting: ${JSON.stringify(foldedState)}, visible ${String(foldedSeen)}`)
await page.screenshot({ path: join(out, 'waiting-2-folded-project.png') })
await projectRow.click()
await chatRow.waitFor({ timeout: 5_000 })

// ── 3. The Stop hook clears it ─────────────────────────────────────────────
console.log('\n3-cleared')
await signal('release-1')
await standInFile('stopped-1')
await page.waitForFunction(() => document.querySelector('[role="tree"] [role="treeitem"]:not([aria-expanded]) svg[data-state="warning"]') === null, undefined, { timeout: 10_000 }).catch(() => undefined)
const cleared1 = await rowStatus(chatRow)
expect(!cleared1.bell && !cleared1.label.includes('Waiting for answer'), `after the Stop hook's command the bell is gone: ${JSON.stringify(cleared1)}`)
await page.screenshot({ path: join(out, 'waiting-3-cleared.png') })

// ── 4. Mute the project from its sidebar menu ──────────────────────────────
console.log('\n4-muted')
await projectRow.hover()
await projectRow.getByRole('button', { name: /^Project actions for/ }).click()
const muteItem = page.getByRole('menuitem', { name: 'Mute notifications' }).or(page.getByText('Mute notifications', { exact: true }))
const offered = await muteItem.first().isVisible().catch(() => false)
expect(offered, 'the project\'s menu offers "Mute notifications"')
await page.screenshot({ path: join(out, 'waiting-4-mute-menu.png') })
if (offered) await muteItem.first().click()
else await page.keyboard.press('Escape')
await page.waitForTimeout(800)
const look = await (await fetch(`${base}/idealize/project-look`, { headers: asApp })).text()
console.log(`  project look: ${look.slice(0, 300)}`)
expect(/"muted":true/.test(look), 'the host holds the project as muted')

const noticesBefore = waitingNotices()
await signal('go-2')
const how2 = await standInFile('waited-2')
console.log(`  the stand-in reported its wait through: ${how2}`)
await chatRow.locator('svg[data-state="warning"]').waitFor({ timeout: 10_000 }).catch(() => undefined)
const waiting2 = await rowStatus(chatRow)
expect(waiting2.bell && waiting2.label.includes('Waiting for answer'), `a muted project's chat still shows the bell: ${JSON.stringify(waiting2)}`)
// Long enough for a notification to have been asked for, had one been coming: the first arrived well inside this.
await page.waitForTimeout(4_000)
const events2 = await waitEvents(sessionId)
console.log(`  bridge events: ${JSON.stringify(events2)}`)
expect(events2.length === 2 && events2[1]?.muted === true, `the second agent-waiting event carries muted: true: ${JSON.stringify(events2[1])}`)
expect(waitingNotices() === noticesBefore, `no notification was asked for while muted (${String(waitingNotices() - noticesBefore)} new requests)`)
await page.screenshot({ path: join(out, 'waiting-5-muted-bell.png') })

await signal('release-2')
await standInFile('stopped-2')
await page.waitForFunction(() => document.querySelector('[role="tree"] [role="treeitem"]:not([aria-expanded]) svg[data-state="warning"]') === null, undefined, { timeout: 10_000 }).catch(() => undefined)
const cleared2 = await rowStatus(chatRow)
expect(!cleared2.bell, `the muted chat's bell clears on Stop too: ${JSON.stringify(cleared2)}`)
await page.screenshot({ path: join(out, 'waiting-6-muted-cleared.png') })

await finish()
