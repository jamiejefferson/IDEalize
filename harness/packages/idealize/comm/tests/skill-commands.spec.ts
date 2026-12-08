import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { skillsDir } from '../src/roles.ts'

/**
 * The bundled role guides tell a coordinator which `idealize` commands to run.
 * A guide that names a command or a flag the CLI lacks sends the coordinator
 * into an error (the `spawn --isolated` fault, 8 Dec 2026), so every one the
 * guides name must exist in the CLI source.
 */
describe('bundled role guides', async () => {
  const cli = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts'), 'utf8')
  const commands = new Set([...cli.matchAll(/^\s+case '([a-z-]+)':/gm)].map(match => match[1]))
  const roles = await readdir(skillsDir())

  it('finds the CLI command list and the guides', () => {
    expect(commands.has('spawn')).toBe(true)
    expect(roles.length).toBeGreaterThan(0)
  })

  for (const role of roles) {
    it(`${role} names only commands and flags the CLI has`, async () => {
      const guide = await readFile(join(skillsDir(), role, 'SKILL.md'), 'utf8')
      const named = new Set([...guide.matchAll(/`idealize ([a-z-]+)/g)].map(match => match[1]!))
      expect([...named].filter(command => !commands.has(command))).toEqual([])
      const flags = new Set([...guide.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map(match => match[1]!))
      expect([...flags].filter(flag => !cli.includes(`--${flag}`))).toEqual([])
    })
  }
})
