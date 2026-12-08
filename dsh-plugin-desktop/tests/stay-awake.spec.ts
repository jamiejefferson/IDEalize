// Stay awake: one hold while agents work, released after a short idle, at once
// when the setting goes off or the app quits.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStayAwake, STAY_AWAKE_POLL_MS, STAY_AWAKE_RELEASE_DELAY_MS } from '../src/stay-awake.ts'

function world(init: { working?: number; enabled?: boolean } = {}) {
  const state = { working: init.working ?? 0, enabled: init.enabled ?? true, fail: false }
  const calls: boolean[] = []
  const warn = vi.fn()
  const stayAwake = createStayAwake({
    working: async () => {
      if (state.fail) throw new Error('pause gone')
      return state.working
    },
    enabled: () => state.enabled,
    setAwake: (awake) => { calls.push(awake) },
    warn,
  })
  return { state, calls, warn, stayAwake }
}

/** Let the pending read settle without moving the clock. */
const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0) }

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('stay awake', () => {
  it('takes no hold while nobody works', async () => {
    const { calls, stayAwake } = world()
    await settle()
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_POLL_MS * 4)
    expect(calls).toEqual([])
    stayAwake.dispose()
    expect(calls).toEqual([])
  })

  it('holds once while agents work, however often it is refreshed', async () => {
    const { state, calls, stayAwake } = world({ working: 2 })
    await settle()
    expect(calls).toEqual([true])

    state.working = 5
    stayAwake.refresh()
    stayAwake.refresh()
    await settle()
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_POLL_MS * 3)
    expect(calls).toEqual([true])
    stayAwake.dispose()
  })

  it('releases only after every agent has been idle for the delay', async () => {
    const { state, calls, stayAwake } = world({ working: 1 })
    await settle()

    state.working = 0
    stayAwake.refresh()
    await settle()
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_RELEASE_DELAY_MS - 1)
    expect(calls).toEqual([true])

    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toEqual([true, false])
    stayAwake.dispose()
    expect(calls).toEqual([true, false])
  })

  it('keeps the one hold across a short gap between turns', async () => {
    const { state, calls, stayAwake } = world({ working: 1 })
    await settle()

    state.working = 0
    stayAwake.refresh()
    await settle()
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_RELEASE_DELAY_MS - 5_000)
    state.working = 1
    stayAwake.refresh()
    await settle()
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_RELEASE_DELAY_MS * 2)
    expect(calls).toEqual([true])
    stayAwake.dispose()
  })

  it('notices work that started without an event on the next poll', async () => {
    const { state, calls, stayAwake } = world()
    await settle()
    state.working = 1
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_POLL_MS)
    expect(calls).toEqual([true])
    stayAwake.dispose()
  })

  it('releases at once when the setting is turned off, and holds again when it returns', async () => {
    const { state, calls, stayAwake } = world({ working: 1 })
    await settle()

    state.enabled = false
    stayAwake.refresh()
    expect(calls).toEqual([true, false])
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_POLL_MS * 3)
    expect(calls).toEqual([true, false])

    state.enabled = true
    stayAwake.refresh()
    await settle()
    expect(calls).toEqual([true, false, true])
    stayAwake.dispose()
  })

  it('never holds while the setting is off', async () => {
    const { calls, stayAwake } = world({ working: 3, enabled: false })
    await settle()
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_POLL_MS * 2)
    expect(calls).toEqual([])
    stayAwake.dispose()
  })

  it('releases at once on dispose and reads nothing afterwards', async () => {
    const { state, calls, stayAwake } = world({ working: 1 })
    await settle()
    stayAwake.dispose()
    expect(calls).toEqual([true, false])

    state.working = 4
    stayAwake.refresh()
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_POLL_MS * 3)
    expect(calls).toEqual([true, false])
  })

  it('treats an unreadable count as idle and warns once', async () => {
    const { state, calls, warn, stayAwake } = world({ working: 1 })
    await settle()
    state.fail = true
    await vi.advanceTimersByTimeAsync(STAY_AWAKE_POLL_MS * 2 + STAY_AWAKE_RELEASE_DELAY_MS)
    expect(calls).toEqual([true, false])
    expect(warn).toHaveBeenCalledOnce()
    stayAwake.dispose()
  })
})
