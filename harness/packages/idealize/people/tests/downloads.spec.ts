/**
 * Saving a received file: the sender's name is reduced to a plain file name,
 * and nothing already in the folder is replaced.
 */

import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { plainName, saveInto } from '../src/downloads.ts'

const bytes = (text: string) => new Uint8Array(new TextEncoder().encode(text))

describe('saving a received file', () => {
  it('reduces a name to one that cannot leave the folder or hide', () => {
    expect(plainName('../../etc/passwd')).toBe('etc passwd')
    expect(plainName('..\\secret:stream\u0000.txt')).toBe('secret stream .txt')
    expect(plainName('.zshrc')).toBe('zshrc')
    expect(plainName(' ... ')).toBe('file')
    expect(plainName('brief v2.pdf')).toBe('brief v2.pdf')
  })

  it('makes the folder, and numbers a name that is taken instead of replacing it', async () => {
    const folder = join(await mkdtemp(join(tmpdir(), 'people-save-')), 'Downloads')
    expect(await saveInto(folder, 'brief.pdf', bytes('one'))).toBe(join(folder, 'brief.pdf'))
    expect(await saveInto(folder, 'brief.pdf', bytes('two'))).toBe(join(folder, 'brief (1).pdf'))
    expect(await saveInto(folder, '../brief.pdf', bytes('three'))).toBe(join(folder, 'brief (2).pdf'))
    expect(await readFile(join(folder, 'brief.pdf'), 'utf8')).toBe('one')
    expect((await readdir(folder)).sort()).toEqual(['brief (1).pdf', 'brief (2).pdf', 'brief.pdf'])
  })

  it('reports a folder it cannot write, and gives up when every numbered name is taken', async () => {
    const root = await mkdtemp(join(tmpdir(), 'people-save-'))
    await writeFile(join(root, 'not-a-folder'), 'x')
    await expect(saveInto(join(root, 'not-a-folder', 'Downloads'), 'a.txt', bytes('x'))).rejects.toThrow()
    const locked = join(root, 'locked')
    await mkdir(locked, { mode: 0o555 })
    await expect(saveInto(locked, 'a.txt', bytes('x'))).rejects.toMatchObject({ code: 'EACCES' })
    await writeFile(join(root, 'a.txt'), 'x')
    for (let n = 1; n < 200; n++) await writeFile(join(root, `a (${String(n)}).txt`), 'x')
    await expect(saveInto(root, 'a.txt', bytes('y'))).rejects.toThrow(/no free name for a\.txt/)
  })
})
