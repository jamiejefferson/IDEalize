// @vitest-environment jsdom
/** The usage meter at the sidebar foot: each window's share, reset and amber state. */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en } from '../src/client/locales.ts'
import { UsageMeter, untilWords } from '../src/client/UsageMeter.tsx'
import type { UsageState } from '../src/usage-meter.ts'

afterEach(() => { cleanup() })

const NOW = new Date(2026, 11, 10, 12, 0, 0).getTime()
const MIN = 60_000

const t = makeTranslate(en, commonEn)
const unused = (() => { throw new Error('unused') }) as never

function serve(state: UsageState): typeof fetch {
  return async () => new Response(JSON.stringify(state), { status: 200 })
}

function mount(state: UsageState, wide = true) {
  return render(
    <UsageMeter wide={wide} t={t as never} useSessions={unused} useWorkspaces={unused} fetchImpl={serve(state)} now={() => NOW} />,
  )
}

describe('UsageMeter', () => {
  it('shows each window with its share and reset, amber from 80%', async () => {
    mount({ readings: [
      { provider: 'claude', readAt: NOW, windows: [{ kind: 'session', percent: 82, resetsAt: NOW + 40 * MIN }, { kind: 'week', percent: 41, resetsAt: new Date(2026, 11, 14, 9, 0).getTime() }] },
      { provider: 'codex', readAt: NOW, windows: [{ kind: 'week', percent: 6, resetsAt: NOW + 4 * 60 * MIN }] },
    ] })
    await waitFor(() => { expect(document.querySelectorAll('[data-usage-window]')).toHaveLength(3) })
    expect(screen.getByText('Claude · 5-hour limit')).toBeTruthy()
    expect(screen.getByText('82%')).toBeTruthy()
    expect(screen.getByText('Resets in 40 min')).toBeTruthy()
    expect(screen.getByText('Resets Monday 09:00')).toBeTruthy()
    expect(screen.getByText('Codex · this week')).toBeTruthy()
    expect(screen.getByText('Resets in 4 h')).toBeTruthy()
    expect(document.querySelector('[data-usage-window="claude-session"]')?.getAttribute('data-usage-warn')).toBe('true')
    expect(document.querySelector('[data-usage-window="claude-week"]')?.getAttribute('data-usage-warn')).toBeNull()
  })

  it('shows a window whose reset has passed as empty', async () => {
    mount({ readings: [{ provider: 'claude', readAt: NOW - 600 * MIN, windows: [{ kind: 'session', percent: 95, resetsAt: NOW - MIN }] }] })
    await waitFor(() => { expect(screen.getByText('Reset since the last reading')).toBeTruthy() })
    expect(screen.getByText('0%')).toBeTruthy()
  })

  it('shows nothing before a reading arrives or in the collapsed sidebar', async () => {
    const { container } = mount({ readings: [] })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(container.innerHTML).toBe('')
    cleanup()
    const collapsed = mount({ readings: [{ provider: 'codex', readAt: NOW, windows: [{ kind: 'week', percent: 6 }] }] }, false)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(collapsed.container.innerHTML).toBe('')
  })

  it('words a reset by minutes, hours, then the day', () => {
    expect(untilWords(NOW + 30_000, NOW).words).toBe('1 min')
    expect(untilWords(NOW + 125 * MIN, NOW).words).toBe('2 h 5 min')
    expect(untilWords(NOW + 30 * 60 * MIN, NOW).soon).toBe(false)
  })
})
