import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexTrustHash, codexTrustKey, ensureCodexTrust, takesCodexHooks, withCodexHooks } from '../src/codex-turns.ts'

let home: string
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'codex-turns-')) })
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

describe('Codex turn hooks', () => {
  it('hashes a hook as Codex 0.162.1 does', () => {
    // Codex's own hooks/list reported this hash for this command-line hook on 10 Dec 2026.
    expect(codexTrustHash('stop', 'date > /private/tmp/claude-502/s/131395523132/scratchpad/cx-hook/stop.txt', 600))
      .toBe('sha256:0492fa0bd7b8c28bed71dfa675e9db347de53b8fb0931ccd50e3995b23298bf0')
    expect(codexTrustKey('stop')).toBe('/<session-flags>/config.toml:stop:0:0')
  })

  it('takes the interactive screen and resume, and leaves subcommands and Windows alone', () => {
    expect(takesCodexHooks('codex', 'darwin')).toBe(true)
    expect(takesCodexHooks('/opt/homebrew/bin/codex --search', 'darwin')).toBe(true)
    expect(takesCodexHooks('codex resume 0193', 'darwin')).toBe(true)
    expect(takesCodexHooks('codex exec "hi"', 'darwin')).toBe(false)
    expect(takesCodexHooks('codex', 'win32')).toBe(false)
    expect(takesCodexHooks('claude', 'darwin')).toBe(false)
  })

  it('puts the four hooks straight after the program', () => {
    const line = withCodexHooks('codex resume 0193')
    expect(line.startsWith('codex -c \'hooks.SessionStart=[{hooks=[{type="command",command="idealize turn open >/dev/null 2>&1 || true",timeout=10}]}]\'')).toBe(true)
    expect(line.endsWith(' resume 0193')).toBe(true)
    expect(line.match(/-c 'hooks\./g)).toHaveLength(4)
    expect(line).toContain('hooks.PermissionRequest=[{hooks=[{type="command",command="idealize turn wait')
  })

  it('appends missing trust tables once and keeps the person\'s config as it was', async () => {
    const own = 'model = "gpt-6-luna"\n\n[tui]\nnotifications = true\n'
    await writeFile(join(home, 'config.toml'), own)
    expect(await ensureCodexTrust(home)).toBe(4)
    const text = await readFile(join(home, 'config.toml'), 'utf8')
    expect(text.startsWith(own)).toBe(true)
    expect(text).toContain(`[hooks.state."/<session-flags>/config.toml:permission_request:0:0"]\ntrusted_hash = "${codexTrustHash('permission_request', 'idealize turn wait >/dev/null 2>&1 || true')}"`)
    expect(await ensureCodexTrust(home)).toBe(0)
    expect(await readFile(join(home, 'config.toml'), 'utf8')).toBe(text)
  })

  it('starts a config file when Codex has none', async () => {
    expect(await ensureCodexTrust(join(home, 'fresh'))).toBe(4)
    expect((await readFile(join(home, 'fresh', 'config.toml'), 'utf8')).split('[hooks.state.')).toHaveLength(5)
  })
})
