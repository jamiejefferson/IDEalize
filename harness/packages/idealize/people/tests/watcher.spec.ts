/**
 * The note watcher: one alert per arrival, never a second for the same note,
 * and a count for the rail. The alert is its only output.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Note } from '../src/api.ts'
import { NoteWatcher } from '../src/watcher.ts'

const note = (id: string, sender: string, body: string, viaAgent?: string): Note => ({
  id, sender, recipient: 'me', body, createdAt: '2026-12-02T12:00:00Z', ...viaAgent === undefined ? {} : { viaAgent },
})

function setup(intervalMs = 1000) {
  let unread: Note[] | undefined | Error = []
  const alerts: [string, string][] = []
  const counts: number[] = []
  const errors: unknown[] = []
  const watcher = new NoteWatcher({
    intervalMs,
    unread: () => unread instanceof Error ? Promise.reject(unread) : Promise.resolve(unread),
    nameOf: id => Promise.resolve(id === 'zed' ? 'Zed' : 'Ada'),
    alert: (title, body) => { alerts.push([title, body]) },
    onCount: (count) => { counts.push(count) },
    onError: (error) => { errors.push(error) },
  })
  return { watcher, alerts, counts, errors, set: (next: typeof unread) => { unread = next } }
}

afterEach(() => { vi.useRealTimers() })

describe('the note watcher', () => {
  it('alerts once for a note and quotes it', async () => {
    const { watcher, alerts, counts, set } = setup()
    await watcher.check()
    expect([alerts, counts]).toEqual([[], [0]])
    set([note('n1', 'zed', '  the homepage\n draft is ready  ')])
    await watcher.check()
    await watcher.check()
    expect(alerts).toEqual([['Zed sent you a note', 'the homepage draft is ready']])
    expect(counts).toEqual([0, 1, 1])
  })

  it('says a file arrived when the one new note carries one', async () => {
    const { watcher, alerts, set } = setup()
    set([{ ...note('n1', 'zed', 'brief.pdf'), file: { name: 'brief.pdf', size: 3 } }])
    await watcher.check()
    set([
      { ...note('n1', 'zed', 'brief.pdf'), file: { name: 'brief.pdf', size: 3 } },
      { ...note('n2', 'zed', 'logo.svg', 'Kit'), file: { name: 'logo.svg', size: 6 } },
    ])
    await watcher.check()
    expect(alerts).toEqual([['Zed sent you a file', 'brief.pdf'], ["Zed's agent Kit sent you a file", 'logo.svg']])
  })

  it('names the agent that sent for a person and cuts a long note', async () => {
    const { watcher, alerts, set } = setup()
    set([note('n1', 'zed', 'x'.repeat(200), 'Kit')])
    await watcher.check()
    expect(alerts[0]?.[0]).toBe('Zed\'s agent Kit sent you a note')
    expect(alerts[0]?.[1]).toBe(`${'x'.repeat(139)}…`)
  })

  it('groups several arrivals into one alert', async () => {
    const { watcher, alerts, set } = setup()
    set([note('n1', 'zed', 'one'), note('n2', 'zed', 'two')])
    await watcher.check()
    set([note('n1', 'zed', 'one'), note('n2', 'zed', 'two'), note('n3', 'zed', 'three'), note('n4', 'ada', 'four')])
    await watcher.check()
    expect(alerts).toEqual([
      ['Zed sent you a note', '2 new notes. Open People to read them.'],
      ['2 new notes from 2 people', 'Open People to read them.'],
    ])
  })

  it('forgets what it saw when the person signs out, and reports a failed check without alerting', async () => {
    const { watcher, alerts, counts, errors, set } = setup()
    set([note('n1', 'zed', 'one')])
    await watcher.check()
    set(new Error('offline'))
    await watcher.check()
    expect(errors).toHaveLength(1)
    set(undefined)
    await watcher.check()
    set([note('n1', 'zed', 'one')])
    await watcher.check()
    expect(alerts).toHaveLength(2)
    expect(counts).toEqual([1, 0, 1])
  })

  it('checks on every interval from start until stop', async () => {
    vi.useFakeTimers()
    const { watcher, counts } = setup(1000)
    watcher.start()
    watcher.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(counts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(counts).toHaveLength(3)
    watcher.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(counts).toHaveLength(3)
    watcher.stop()
  })

  it('schedules nothing when stopped during a check', async () => {
    vi.useFakeTimers()
    const { watcher, counts } = setup(1000)
    watcher.start()
    watcher.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(counts).toHaveLength(1)
  })
})
