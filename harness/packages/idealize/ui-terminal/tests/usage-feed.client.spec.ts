import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ownStatusLine, reachedLimit, usageFeedFolder, usageStatusLine, writeUsageFeed } from '../src/usage-feed.ts'

/** A status line input as Claude Code 2.1.341 sends it, cut to the fields that matter. */
const LINE = JSON.stringify({
  session_id: 'e23aa98a-e2c8-4e7a-94d6-c4c664206870',
  cwd: '/tmp/work',
  model: { id: 'claude-haiku-5-5' },
  rate_limits: { five_hour: { used_percentage: 12, resets_at: 1796910000 }, seven_day: { used_percentage: 56, resets_at: 1796936400 } },
})

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'usage-feed-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

/** Run the status line command the way Claude Code does: through a shell, the line on stdin. */
function runStatusLine(command: string, input: string): string {
  return execFileSync('/bin/sh', ['-c', command], { input, encoding: 'utf8' })
}

describe('usage feed', () => {
  it('keeps the line that carries rate_limits, named by its session, and prints nothing of its own', async () => {
    const folder = usageFeedFolder(root)
    const script = await writeUsageFeed(join(root, 'turns'), folder)
    const printed = runStatusLine(usageStatusLine(script).command, LINE)
    expect(printed).toBe('')
    expect(await readdir(folder)).toEqual(['e23aa98a-e2c8-4e7a-94d6-c4c664206870.json'])
    expect(await readFile(join(folder, 'e23aa98a-e2c8-4e7a-94d6-c4c664206870.json'), 'utf8')).toBe(LINE)
  })

  it('leaves a line without rate_limits unkept', async () => {
    const folder = usageFeedFolder(root)
    const script = await writeUsageFeed(join(root, 'turns'), folder)
    runStatusLine(usageStatusLine(script).command, JSON.stringify({ session_id: 'abc', cwd: '/tmp' }))
    expect(await readdir(folder)).toEqual([])
  })

  it('hands the same line to the person\'s own status line and prints what it prints', async () => {
    const folder = usageFeedFolder(root)
    const script = await writeUsageFeed(join(root, 'turns'), folder)
    const own = 'read -r line; printf "mine: %s" "$(printf %s "$line" | grep -o \'"cwd":"[^"]*"\')"'
    const printed = runStatusLine(usageStatusLine(script, own).command, LINE)
    expect(printed).toBe('mine: "cwd":"/tmp/work"')
    expect(await readdir(folder)).toHaveLength(1)
  })

  it('finds the person\'s status line, the project\'s local settings first', async () => {
    const project = join(root, 'project')
    const user = join(root, 'claude-home')
    await mkdir(join(project, '.claude'), { recursive: true })
    await mkdir(user, { recursive: true })
    expect(await ownStatusLine(project, user)).toBeUndefined()
    await writeFile(join(user, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'user-line' } }))
    expect(await ownStatusLine(project, user)).toBe('user-line')
    await writeFile(join(project, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'project-line' } }))
    expect(await ownStatusLine(project, user)).toBe('project-line')
    await writeFile(join(project, '.claude', 'settings.local.json'), '{ not json')
    expect(await ownStatusLine(project, user)).toBe('project-line')
    await writeFile(join(project, '.claude', 'settings.local.json'), JSON.stringify({ statusLine: { type: 'command', command: 'local-line' } }))
    expect(await ownStatusLine(project, user)).toBe('local-line')
  })
})

describe('the limit a chat stopped at', () => {
  it('reads the most-used window still to reset from the newest reading', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'idealize-limit-'))
    try {
      const now = Date.UTC(2026, 11, 10, 12)
      const at = (minutes: number): number => Math.floor(now / 1000) + minutes * 60
      expect(await reachedLimit(join(folder, 'missing'), now)).toBeUndefined()
      await writeFile(join(folder, 'old.json'), JSON.stringify({ rate_limits: { five_hour: { used_percentage: 100, resets_at: at(10) } } }))
      await utimes(join(folder, 'old.json'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
      const newest = join(folder, 'new.json')
      const reading = (session: [number, number], week: [number, number]): string => JSON.stringify({ rate_limits: {
        five_hour: { used_percentage: session[0], resets_at: at(session[1]) },
        seven_day: { used_percentage: week[0], resets_at: at(week[1]) },
      } })
      await writeFile(newest, reading([64, 40], [100, 3000]))
      expect(await reachedLimit(folder, now)).toEqual({ window: 'week', resetsAt: at(3000) * 1000 })
      // A tie goes to the 5-hour window; a window already reset is passed over.
      await writeFile(newest, reading([100, 40], [100, -5]))
      expect(await reachedLimit(folder, now)).toEqual({ window: 'session', resetsAt: at(40) * 1000 })
      await writeFile(newest, 'not json')
      expect(await reachedLimit(folder, now)).toBeUndefined()
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
})
