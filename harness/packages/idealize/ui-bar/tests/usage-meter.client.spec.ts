import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeUsageFolder, createUsageMeter, noticesFor, parseClaudeLine, parseCodexLimits, readClaudeUsage, type UsageNotice } from '../src/usage-meter.ts'

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const HOUR = 3_600_000

/** A status line input as Claude Code 2.1.341 saves it, cut to the fields that matter. */
function line(session: number, week: number): string {
  return JSON.stringify({
    session_id: 'abc',
    rate_limits: {
      five_hour: { used_percentage: session, resets_at: (NOW + 2 * HOUR) / 1000 },
      seven_day: { used_percentage: week, resets_at: (NOW + 50 * HOUR) / 1000 },
    },
  })
}

let home: string
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'usage-meter-')) })
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

describe('usage meter readings', () => {
  it('reads Claude\'s two windows from a status line input, seconds turned to ms', () => {
    expect(parseClaudeLine(line(12, 56))).toEqual([
      { kind: 'session', percent: 12, resetsAt: NOW + 2 * HOUR },
      { kind: 'week', percent: 56, resetsAt: NOW + 50 * HOUR },
    ])
    // Claude Code 2.1.341 sent only the weekly window on 10 Dec 2026.
    expect(parseClaudeLine(JSON.stringify({ rate_limits: { seven_day: { used_percentage: 56, resets_at: 1796936400 } } }))).toEqual([
      { kind: 'week', percent: 56, resetsAt: 1796936400000 },
    ])
    expect(parseClaudeLine('{"session_id":"x"}')).toEqual([])
    expect(parseClaudeLine('not json')).toEqual([])
  })

  it('takes the newest Claude reading and deletes readings over eight days old', async () => {
    const folder = claudeUsageFolder(home)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'old.json'), line(90, 90))
    await writeFile(join(folder, 'new.json'), line(20, 40))
    await writeFile(join(folder, 'ancient.json'), line(99, 99))
    await utimes(join(folder, 'old.json'), new Date(NOW - HOUR), new Date(NOW - HOUR))
    await utimes(join(folder, 'new.json'), new Date(NOW - 60_000), new Date(NOW - 60_000))
    await utimes(join(folder, 'ancient.json'), new Date(NOW - 9 * 24 * HOUR), new Date(NOW - 9 * 24 * HOUR))
    const reading = await readClaudeUsage(folder, NOW)
    expect(reading?.windows.map(window => window.percent)).toEqual([20, 40])
    expect((await readdir(folder)).sort()).toEqual(['new.json', 'old.json'])
    expect(await readClaudeUsage(join(home, 'missing'), NOW)).toBeUndefined()
  })

  it('reads Codex\'s answer as codex-cli 0.162.1 gave it on 10 Dec 2026', () => {
    const answer = {
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 1796949433 },
        secondary: null,
        credits: { hasCredits: false, unlimited: false, balance: '0' },
        planType: 'plus',
      },
    }
    expect(parseCodexLimits(answer, NOW)).toEqual({ provider: 'codex', plan: 'plus', readAt: NOW, windows: [{ kind: 'week', percent: 4, resetsAt: 1796949433000 }] })
    expect(parseCodexLimits({ rateLimits: { primary: { usedPercent: 81, windowDurationMins: 300, resetsAt: 1 }, secondary: { usedPercent: 30, windowDurationMins: 10080 } } }, NOW)?.windows.map(window => window.kind)).toEqual(['session', 'week'])
    expect(parseCodexLimits({}, NOW)).toBeUndefined()
  })
})

describe('usage notices', () => {
  it('raises one notice at 80% and one at the limit, each once per reset', () => {
    const sent = new Set<string>()
    const reading = (percent: number, resetsAt = NOW + HOUR) => ({ provider: 'claude' as const, readAt: NOW, windows: [{ kind: 'session' as const, percent, resetsAt }] })
    expect(noticesFor(reading(70), sent, NOW)).toEqual([])
    const warned = noticesFor(reading(82), sent, NOW)
    expect(warned.map(notice => notice.title)).toEqual(['Claude is at 82% of its 5-hour limit'])
    expect(noticesFor(reading(90), sent, NOW)).toEqual([])
    expect(noticesFor(reading(100), sent, NOW).map(notice => notice.title)).toEqual(['Claude has reached its 5-hour limit'])
    expect(noticesFor(reading(100), sent, NOW)).toEqual([])
    // A new window (a later reset) counts afresh.
    expect(noticesFor(reading(85, NOW + 6 * HOUR), sent, NOW)).toHaveLength(1)
    // A window whose reset has passed is stale and stays quiet.
    expect(noticesFor(reading(95, NOW - 1), new Set(), NOW)).toEqual([])
  })

  it('jumps straight to the limit notice when the first reading is already spent', () => {
    const notices = noticesFor({ provider: 'codex', readAt: NOW, windows: [{ kind: 'week', percent: 100, resetsAt: NOW + 3 * 24 * HOUR }] }, new Set(), NOW)
    expect(notices.map(notice => notice.title)).toEqual(['Codex has reached its weekly limit'])
  })
})

describe('createUsageMeter', () => {
  it('serves Claude then Codex and notifies once for a window past 80%', async () => {
    const folder = claudeUsageFolder(home)
    await mkdir(folder, { recursive: true })
    const resets = Date.now() + 2 * HOUR
    await writeFile(join(folder, 's.json'), JSON.stringify({ rate_limits: { five_hour: { used_percentage: 85, resets_at: resets / 1000 } } }))
    const notices: UsageNotice[] = []
    let asked = 0
    const meter = createUsageMeter(home, (notice) => { notices.push(notice) }, async () => {
      asked += 1
      return { provider: 'codex', readAt: Date.now(), windows: [{ kind: 'week', percent: 10 }] }
    })
    try {
      const state = await meter.refresh()
      expect(state.readings.map(reading => reading.provider)).toEqual(['claude', 'codex'])
      await meter.refresh()
      expect(notices.map(notice => notice.title)).toEqual(['Claude is at 85% of its 5-hour limit'])
      // Codex is asked at start and not again within the minute.
      expect(asked).toBe(1)
    } finally {
      meter.dispose()
    }
  })
})
