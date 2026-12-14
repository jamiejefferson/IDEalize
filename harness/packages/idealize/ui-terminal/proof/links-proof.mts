/**
 * Proof run (not a vitest spec): files and web addresses printed in a
 * terminal open on one real mouse click. Headless Chromium, the shipped
 * `TerminalView` and the real xterm.js inside the shipped column styles.
 *
 * Each case prints output, finds the words on screen, moves the pointer there
 * and clicks, then compares what opened. The cases cover a command's plain
 * output, text Claude Code breaks across rows itself, a row being redrawn
 * while it is clicked, a selection left over from before, and words that must
 * not open anything.
 *
 * Usage: OUT=.idealize/proof/terminal-links pnpm exec tsx packages/idealize/ui-terminal/proof/links-proof.mts
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// Resolved from pnpm's virtual store: esbuild arrives transitively (vite).
import { build } from '../../../../node_modules/.pnpm/node_modules/esbuild/lib/main.js'
// Resolved from apps/web's devDependency: the proof borrows the web e2e browser.
import { chromium } from '../../../../apps/web/node_modules/playwright/index.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')
const out = process.env.OUT ?? '.idealize/proof/terminal-links'
await mkdir(out, { recursive: true })

const root = await mkdtemp(join(tmpdir(), 'terminal-links-proof-'))
await build({
  entryPoints: [join(here, 'links-entry.tsx')],
  outfile: join(root, 'proof.js'),
  bundle: true,
  format: 'esm',
  jsx: 'automatic',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
  absWorkingDir: repoRoot,
  alias: { 'react-dom': join(repoRoot, 'packages/idealize/ui-gallery/node_modules/react-dom') },
  logLevel: 'warning',
})
const themeDir = join(repoRoot, 'packages/client/ui-theme/src/styles')
const css = (await Promise.all([join(themeDir, 'base.css'), join(themeDir, 'design-platform.css'), join(root, 'proof.css')].map(path => readFile(path, 'utf8')))).join('\n')
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${css}
html, body { margin: 0; height: 100%; overflow: hidden; } #stage { height: 100vh; }</style></head>
<body><div id="stage"></div><script type="module">${await readFile(join(root, 'proof.js'), 'utf8')}</script></body></html>`
const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html) })
await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })

const FILES = [
  '/proj/src/app/page.tsx', '/proj/hero.png', '/proj/docs/plan.md', '/Users/me/My Pictures/hero image.png',
  '/Users/me/Library/Application Support/IDEalize/a-long-folder-name/prototype/index.html', '/proj/app/(shop)/[id]/page.tsx', '/proj/logo.ai',
  '/proj/Brief v2.docx', '/proj/bin/setup',
]
const LONG = 'https://example.com/a/very/long/path/that/will/certainly/run/over/the/edge/of/the/row?x=1&y=2'

interface Case { name: string; print: (cols: number) => string; point: string; opens: string[]; before?: 'select' | 'redraw' | 'rest' }

/** Break text the way a full-screen agent does: its own rows, with an indent, one cell short of the edge. */
const broken = (text: string, cols: number): string => {
  const rows: string[] = []
  for (let rest = text; rest !== ''; rest = rest.slice(cols - 3)) rows.push(`  ${rest.slice(0, cols - 3)}`)
  return rows.join('\r\n')
}

const cases: Case[] = [
  { name: 'address in command output', print: () => '  Local:   http://localhost:5173/', point: 'localhost', opens: ['http://localhost:5173/'] },
  { name: 'address closing a sentence', print: () => 'Live at https://idealize.projject.ai/download.', point: 'projject', opens: ['https://idealize.projject.ai/download'] },
  { name: 'address without a scheme', print: () => 'See idealize.projject.ai for it', point: 'projject', opens: ['https://idealize.projject.ai/'] },
  { name: 'address marked by the agent', print: () => 'the \u001b]8;;https://example.org/docs\u0007manual\u001b]8;;\u0007', point: 'manual', opens: ['https://example.org/docs'] },
  { name: 'address the agent broke, first row', print: cols => broken(`${'x'.repeat(cols - 30)} ${LONG}`, cols), point: 'https', opens: [LONG] },
  { name: 'address the agent broke, last row', print: cols => broken(`${'x'.repeat(cols - 30)} ${LONG}`, cols), point: 'y=2', opens: [LONG] },
  { name: 'address the terminal wrapped', print: cols => `${'x'.repeat(cols - 20)} ${LONG}`, point: 'y=2', opens: [LONG] },
  { name: 'address full to the edge, then a word', print: cols => `  ${'x'.repeat(cols - 33)} https://example.com/one/two/a\r\n  and more`, point: 'https', opens: ['https://example.com/one/two/a'] },
  { name: 'code file with a line number', print: () => '⏺ Update(src/app/page.tsx:12)', point: 'page.tsx', opens: ['/proj/src/app/page.tsx'] },
  { name: 'picture', print: () => 'Saved hero.png.', point: 'hero', opens: ['/proj/hero.png'] },
  { name: 'markdown', print: () => 'wrote `docs/plan.md`', point: 'plan', opens: ['/proj/docs/plan.md'] },
  { name: 'name with spaces', print: () => 'Saved to /Users/me/My Pictures/hero image.png now', point: 'image', opens: ['/Users/me/My Pictures/hero image.png'] },
  { name: 'relative name with spaces', print: () => 'I updated Brief v2.docx for you', point: 'v2', opens: ['/proj/Brief v2.docx'] },
  { name: 'brackets in the path', print: () => 'app/(shop)/[id]/page.tsx changed', point: 'shop', opens: ['/proj/app/(shop)/[id]/page.tsx'] },
  { name: 'path the agent broke, last row', print: cols => broken(`${'x'.repeat(cols - 40)} /Users/me/Library/Application Support/IDEalize/a-long-folder-name/prototype/index.html`, cols), point: 'index', opens: ['/Users/me/Library/Application Support/IDEalize/a-long-folder-name/prototype/index.html'] },
  { name: 'file named like a domain', print: () => 'exported logo.ai', point: 'logo', opens: ['/proj/logo.ai'] },
  { name: 'file with no extension', print: () => 'run bin/setup first', point: 'setup', opens: ['/proj/bin/setup'] },
  { name: 'row redrawn while it is clicked', print: () => 'Saved hero.png.', point: 'hero', opens: ['/proj/hero.png'], before: 'redraw' },
  { name: 'pointer already resting on the row', print: () => 'Saved hero.png.', point: 'hero', opens: ['/proj/hero.png'], before: 'rest' },
  { name: 'text selected beforehand', print: () => 'Saved hero.png.', point: 'hero', opens: ['/proj/hero.png'], before: 'select' },
  { name: 'ordinary words', print: () => 'either and/or Node.js 1.1.5 missing.tsx e.g. this', point: 'and/or', opens: [] },
  { name: 'missing file', print: () => 'either and/or Node.js 1.1.5 missing.tsx e.g. this', point: 'missing', opens: [] },
]

const browser = await chromium.launch()
const results: { name: string; pass: boolean; opened: string[]; expected: string[]; underlined: boolean }[] = []
const errors: string[] = []
for (const [index, item] of cases.entries()) {
  const page = await browser.newPage({ viewport: { width: 760, height: 420 } })
  page.on('pageerror', (error: unknown) => errors.push(`${item.name}: ${String(error)}`))
  await page.goto(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`)
  await page.locator('.xterm-rows > div').first().waitFor()
  await page.waitForTimeout(200)
  const cols = await page.evaluate((files) => {
    const proof = (window as unknown as { __links: { files: string[]; cols: number } }).__links
    proof.files = files
    return proof.cols
  }, FILES)
  const write = (data: string): Promise<void> => page.evaluate((text) => { (window as unknown as { __links: { write: (text: string) => void } }).__links.write(text) }, data)
  const text = `earlier words\r\n${item.print(cols)}\r\n`
  const locate = (): Promise<{ x: number; y: number } | undefined> => page.evaluate((needle) => {
    for (const row of [...document.querySelectorAll('.xterm-rows > div')].reverse()) {
      const at = (row.textContent ?? '').lastIndexOf(needle)
      if (at < 0) continue
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
      let seen = 0
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const length = (node.textContent ?? '').length
        if (seen + length > at) {
          const range = document.createRange()
          range.setStart(node, at - seen)
          range.setEnd(node, at - seen + 1)
          const box = range.getBoundingClientRect()
          return { x: box.x + box.width / 2 + 2, y: box.y + box.height / 2 }
        }
        seen += length
      }
    }
    return undefined
  }, item.point)
  if (item.before === 'rest') {
    // Rest the pointer on the row's far end while it is still blank, then approach along it.
    await write(text)
    await page.waitForTimeout(80)
    const spot = (await locate())!
    await write('\u001b[2J\u001b[H')
    await page.waitForTimeout(80)
    await page.mouse.move(spot.x + 300, spot.y + 1)
    await page.mouse.move(spot.x + 301, spot.y)
    await page.waitForTimeout(150)
  }
  await write(text)
  await page.waitForTimeout(80)
  const spot = await locate()
  if (spot === undefined) throw new Error(`${item.name}: "${item.point}" is not on screen`)
  if (item.before === 'select') {
    await page.mouse.dblclick(spot.x, spot.y - 17)
    await page.waitForTimeout(600)
  }
  await page.mouse.move(spot.x + 30, spot.y, { steps: 3 })
  await page.mouse.move(spot.x, spot.y, { steps: 5 })
  await page.waitForTimeout(200)
  const underlined = await page.evaluate(() => document.querySelector('.xterm-screen.xterm-cursor-pointer, .xterm-cursor-pointer') !== null)
  if (index === 5 || index === 11) await page.screenshot({ path: join(out, `${String(index)}.png`) })
  const redraw = item.before === 'redraw'
  if (redraw) {
    for (let tick = 0; tick < 4; tick += 1) { await write(`\u001b[A\r${item.print(cols)}\r\n`); await page.waitForTimeout(25) }
  }
  await page.mouse.down()
  if (redraw) { await write(`\u001b[A\r${item.print(cols)}\r\n`); await page.waitForTimeout(25) }
  await page.mouse.up()
  await page.waitForTimeout(80)
  const opened = await page.evaluate(() => (window as unknown as { __links: { opened: string[] } }).__links.opened)
  results.push({ name: item.name, pass: JSON.stringify(opened) === JSON.stringify(item.opens) && underlined === item.opens.length > 0, opened, expected: item.opens, underlined })
  await page.close()
}
await browser.close()
server.close()
await rm(root, { recursive: true, force: true })
await writeFile(join(out, 'result.json'), JSON.stringify({ results, errors }, null, 2))
for (const result of results) console.log(`${result.pass ? 'PASS' : 'FAIL'}  ${result.name}${result.pass ? '' : `  opened ${JSON.stringify(result.opened)} pointer ${String(result.underlined)}`}`)
for (const error of errors) console.log(`ERROR ${error}`)
process.exit(results.every(result => result.pass) && errors.length === 0 ? 0 : 1)
