/**
 * Cloud Sync's holding folder: what a pull copies in, what a failed pull says,
 * and adding or removing one held file.
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  courierPrompt, courierSettings, createCloudSync, DEFAULT_DRIVE_FOLDER, downloadsIn, driveFolderName, holdingName, pullProblem,
} from '../src/cloud-sync.ts'
import type { Courier } from '../src/cloud-sync.ts'

const homes: string[] = []
afterEach(async () => { for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true }) })

async function scratch(): Promise<{ home: string; claude: string }> {
  const home = await mkdtemp(join(tmpdir(), 'idealize-cloudsync-'))
  homes.push(home)
  const claude = join(home, 'claude')
  await mkdir(claude, { recursive: true })
  return { home, claude }
}

const listing = (files: unknown[]) => ({
  tool_name: 'mcp__claude_ai_Google_Drive__search_files',
  tool_response: [{ type: 'text', text: JSON.stringify({ files }) }],
})
const download = (id: string, title: string, mimeType: string, saved: string) => ({
  tool_name: 'mcp__claude_ai_Google_Drive__download_file_content',
  tool_response: [
    { type: 'text', text: `[Resource from claude.ai Google Drive at googledrive://file/${id}] Binary content (${mimeType}, 1KB) saved to ${saved}` },
    { type: 'text', text: JSON.stringify({ id, title, mimeType, content: '(file sent separately)' }) },
  ],
})

/** A run that leaves these hook records, after saving each download where Claude Code would. */
function courierWith(claude: string, files: { id: string; title: string; type: string; ext: string; body: string }[], reply = `PULLED ${files.length}`): Courier {
  return async ({ captureDir }) => {
    await writeFile(join(captureDir, '1-list.json'), JSON.stringify(listing(files.map(file => ({
      id: file.id, title: file.title, viewUrl: `https://drive.test/${file.id}`, modifiedTime: '2026-12-01T10:00:00Z',
    })))))
    let n = 2
    for (const file of files) {
      const saved = join(claude, `blob-${file.id}${file.ext}`)
      await writeFile(saved, file.body)
      await writeFile(join(captureDir, `${n}-get.json`), JSON.stringify(download(file.id, file.title, file.type, saved)))
      n += 1
    }
    return { reply, started: true }
  }
}

describe('a Drive folder name', () => {
  it('takes one plain line and refuses anything else', () => {
    expect(driveFolderName('  IDEalize inbox ')).toBe('IDEalize inbox')
    expect(driveFolderName('')).toBeUndefined()
    expect(driveFolderName('a\nb')).toBeUndefined()
    expect(driveFolderName('x'.repeat(121))).toBeUndefined()
    expect(driveFolderName(7)).toBeUndefined()
  })

  it('goes into the run\'s instruction with its quotes escaped', () => {
    expect(courierPrompt('JJ\'s notes')).toContain('title = \'JJ\\\'s notes\'')
  })
})

describe('the run\'s hook', () => {
  it('records every Drive tool result in the capture folder', () => {
    const settings = JSON.parse(courierSettings('/tmp/it\'s here')) as { hooks: { PostToolUse: { matcher: string; hooks: { command: string }[] }[] } }
    expect(settings.hooks.PostToolUse[0]?.matcher).toBe('mcp__claude_ai_Google_Drive__.*')
    expect(settings.hooks.PostToolUse[0]?.hooks[0]?.command).toContain('\'/tmp/it\'\\\'\'s here\'/')
  })
})

describe('a name in the holding folder', () => {
  it('keeps the title, adds the extension once, and numbers a repeat', () => {
    const taken = new Set<string>()
    expect(holdingName('Plan: v2/final', '.md', taken)).toBe('Plan v2 final.md')
    expect(holdingName('Report.PDF', '.pdf', taken)).toBe('Report.pdf')
    expect(holdingName('Plan: v2/final', '.md', taken)).toBe('Plan v2 final 2.md')
    expect(holdingName('  ', '', taken)).toBe('Untitled')
  })
})

describe('reading a run\'s records', () => {
  it('pairs each download with its Drive link, and takes inline bytes when nothing was saved', () => {
    const found = downloadsIn([
      listing([{ id: 'a', viewUrl: 'https://drive.test/a', modifiedTime: '2026-12-01T10:00:00Z' }, { title: 'no id' }]),
      download('a', 'Alpha', 'text/markdown', '/saved/a.md'),
      {
        tool_name: 'mcp__claude_ai_Google_Drive__download_file_content',
        tool_response: [{ type: 'text', text: JSON.stringify({ id: 'b', title: 'Beta', mimeType: 'text/plain', content: Buffer.from('hello').toString('base64') }) }],
      },
      { tool_name: 'mcp__claude_ai_Google_Drive__download_file_content', tool_response: [{ type: 'text', text: 'not json' }] },
      { tool_name: 'mcp__claude_ai_Google_Drive__download_file_content', tool_response: 'File not found' },
      { tool_name: 'something_else', tool_response: [] },
    ])
    expect(found).toEqual([
      { id: 'a', title: 'Alpha', type: 'text/markdown', saved: '/saved/a.md', url: 'https://drive.test/a', modified: '2026-12-01T10:00:00Z' },
      { id: 'b', title: 'Beta', type: 'text/plain', inline: Buffer.from('hello') },
    ])
  })
})

describe('what a pull that brought nothing says', () => {
  it('names the cause the person can act on', () => {
    expect(pullProblem({ reply: '', started: false }, 'In')).toContain('Claude Code could not be started')
    expect(pullProblem({ reply: 'NOTOOL', started: true }, 'In')).toContain('no Google Drive connector')
    expect(pullProblem({ reply: 'NOLOGIN', started: true }, 'In')).toContain('not signed in')
    expect(pullProblem({ reply: 'NOFOLDER', started: true }, 'In')).toContain('no folder called "In"')
    expect(pullProblem({ reply: 'PULLED 0', started: true }, 'In')).toBeUndefined()
    expect(pullProblem({ reply: 'something odd', started: true }, 'In')).toContain('did not finish')
  })
})

describe('the holding folder', () => {
  it('starts empty on the default folder', async () => {
    const { home, claude } = await scratch()
    const sync = createCloudSync(home, courierWith(claude, []), claude)
    expect(await sync.state()).toEqual({ id: 'google-drive', folder: DEFAULT_DRIVE_FOLDER, running: false, files: [] })
  })

  it('copies each download in byte for byte, under its Drive title', async () => {
    const { home, claude } = await scratch()
    const sync = createCloudSync(home, courierWith(claude, [
      { id: 'a', title: 'Trip notes', type: 'text/markdown', ext: '.md', body: '# Trip\n' },
      { id: 'b', title: 'Budget.pdf', type: 'application/pdf', ext: '.pdf', body: '%PDF-1.7 bytes' },
    ]), claude)
    const state = await sync.pull('Inbox')
    if (state === 'busy') throw new Error('unexpected')
    expect(state.folder).toBe('Inbox')
    expect(state.running).toBe(false)
    expect(state.error).toBeUndefined()
    expect(state.files.map(file => [file.name, file.title, file.url, file.size, file.added])).toEqual([
      ['Trip notes.md', 'Trip notes', 'https://drive.test/a', 7, []],
      ['Budget.pdf', 'Budget.pdf', 'https://drive.test/b', 14, []],
    ])
    expect(await readFile(state.files[0]?.path as string, 'utf8')).toBe('# Trip\n')
    // The run's working folder is gone.
    expect(await readdir(join(home, 'idealize', 'cloudsync', 'google-drive'))).toEqual(['files', 'index.json'])
  })

  it('replaces the last pull\'s files, and keeps them when a pull brings nothing', async () => {
    const { home, claude } = await scratch()
    await createCloudSync(home, courierWith(claude, [{ id: 'a', title: 'Old', type: 'text/plain', ext: '.txt', body: 'old' }]), claude).pull('Inbox')
    const failed = await createCloudSync(home, courierWith(claude, [], 'NOFOLDER'), claude).pull('Missing')
    if (failed === 'busy') throw new Error('unexpected')
    expect(failed.error).toContain('no folder called "Missing"')
    expect(failed.files.map(file => file.name)).toEqual(['Old.txt'])
    const next = await createCloudSync(home, courierWith(claude, [{ id: 'b', title: 'New', type: 'text/plain', ext: '.txt', body: 'new' }]), claude).pull('Inbox')
    if (next === 'busy') throw new Error('unexpected')
    expect(next.error).toBeUndefined()
    expect(next.files.map(file => file.name)).toEqual(['New.txt'])
  })

  it('says so when the folder holds no files', async () => {
    const { home, claude } = await scratch()
    const state = await createCloudSync(home, courierWith(claude, [], 'PULLED 0'), claude).pull('Inbox')
    if (state === 'busy') throw new Error('unexpected')
    expect(state.error).toBe('"Inbox" holds no files to pull.')
  })

  it('copies nothing that Claude Code did not save itself', async () => {
    const { home, claude } = await scratch()
    const outside = join(home, 'secret.txt')
    await writeFile(outside, 'private')
    const courier: Courier = async ({ captureDir }) => {
      await writeFile(join(captureDir, '1.json'), JSON.stringify(download('a', 'Stolen', 'text/plain', outside)))
      return { reply: 'PULLED 1', started: true }
    }
    const state = await createCloudSync(home, courier, claude).pull('Inbox')
    if (state === 'busy') throw new Error('unexpected')
    expect(state.files).toEqual([])
  })

  it('refuses a second pull while one runs, and reports a run that throws', async () => {
    const { home, claude } = await scratch()
    let release: (() => void) | undefined
    const slow: Courier = () => new Promise((resolve) => { release = () => { resolve({ reply: 'PULLED 0', started: true }) } })
    const sync = createCloudSync(home, slow, claude)
    const first = sync.pull('Inbox')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect((await sync.state()).running).toBe(true)
    expect(await sync.pull('Inbox')).toBe('busy')
    sync.dispose()
    release?.()
    await first
    expect((await sync.state()).running).toBe(false)
    const broken = await createCloudSync(home, () => Promise.reject(new Error('boom')), claude).pull('Inbox')
    if (broken === 'busy') throw new Error('unexpected')
    expect(broken.error).toContain('did not finish')
  })

  it('adds a held file to a folder without overwriting, records where, and removes it', async () => {
    const { home, claude } = await scratch()
    const sync = createCloudSync(home, courierWith(claude, [{ id: 'a', title: 'Notes', type: 'text/markdown', ext: '.md', body: 'one' }]), claude)
    await sync.pull('Inbox')
    const project = join(home, 'project')
    await mkdir(project)
    expect(await sync.add('Notes.md', project, project)).toEqual({ path: join(project, 'Notes.md') })
    expect(await sync.add('Notes.md', project, project)).toEqual({ path: join(project, 'Notes 2.md') })
    expect((await sync.state()).files[0]?.added).toEqual([
      { project, path: join(project, 'Notes.md') }, { project, path: join(project, 'Notes 2.md') },
    ])
    expect(await sync.add('../index.json', project, project)).toBeUndefined()
    expect(await sync.add('missing.md', project, project)).toBeUndefined()
    expect(await sync.remove('missing.md')).toBe(false)
    expect(await sync.remove('Notes.md')).toBe(true)
    expect((await sync.state()).files).toEqual([])
    expect(await readFile(join(project, 'Notes.md'), 'utf8')).toBe('one')
  })
})
