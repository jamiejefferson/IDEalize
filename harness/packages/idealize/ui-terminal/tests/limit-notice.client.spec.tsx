// @vitest-environment jsdom
/**
 * A chat stopped at the usage limit (board 03): the host's stream says so,
 * and the view shows which limit and when the chat carries on, until the
 * stream clears it.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { disposeTerminals, resetWhen, TerminalView, type StreamEvent, type TerminalTransport } from '../src/client/TerminalView.tsx'
import { en } from '../src/client/locales.ts'

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options: Record<string, unknown> = {}
    element: HTMLElement | undefined
    loadAddon(): void {}
    open(host: HTMLElement): void { this.element = host.appendChild(document.createElement('div')) }
    focus(): void {}
    registerLinkProvider(): { dispose: () => void } { return { dispose: () => {} } }
    write(): void {}
    dispose(): void {}
    onData(): { dispose: () => void } { return { dispose: () => {} } }
    onResize(): { dispose: () => void } { return { dispose: () => {} } }
  },
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit(): void {} } }))

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    disconnect(): void {}
  })
})

afterEach(() => {
  cleanup()
  disposeTerminals()
  vi.useRealTimers()
})

const t = (key: keyof typeof en): string => en[key]

function streamed(): { transport: TerminalTransport; send: (event: StreamEvent) => void } {
  let listener: ((event: StreamEvent) => void) | undefined
  const transport: TerminalTransport = {
    open: () => Promise.resolve({ id: 't1' }),
    stream: (_id, onEvent) => {
      listener = onEvent
      onEvent({ kind: 'replay', data: '' })
      return () => {}
    },
    input: () => {},
    resize: () => {},
    close: () => Promise.resolve(),
  }
  return { transport, send: (event) => { act(() => { listener?.(event) }) } }
}

describe('the limit notice', () => {
  it('names the limit and the reset time, and goes when the chat carries on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(2026, 11, 10, 14, 30) })
    const { transport, send } = streamed()
    const view = render(<TerminalView sessionId="s1" cwd={undefined} transport={transport} t={t} />)
    await vi.waitFor(() => { expect(view.queryByText(en['terminal.connecting'])).toBeNull() })
    expect(view.container.querySelector('[data-terminal-limit]')).toBeNull()

    send({ kind: 'limit', limit: { window: 'session', resetsAt: new Date(2026, 11, 10, 15, 10).getTime() } })
    const notice = view.container.querySelector('[data-terminal-limit="session"]')
    expect(notice?.textContent).toBe('Claude has reached its 5-hour limit.It resets at 15:10. This chat carries on by itself then.')
    // It sits above the grid, where board 03 puts it.
    expect(notice?.nextElementSibling?.className).toMatch(/grid/)

    // Past the reset with the notice still up, it says the limit has reset.
    await act(async () => { await vi.advanceTimersByTimeAsync(41 * 60_000) })
    expect(notice?.textContent).toBe(`Claude has reached its 5-hour limit.${en['terminal.limit.reset']}`)

    send({ kind: 'limit', limit: null })
    expect(view.container.querySelector('[data-terminal-limit]')).toBeNull()

    send({ kind: 'limit', limit: {} })
    expect(view.container.querySelector('[data-terminal-limit="any"]')?.textContent).toBe(`${en['terminal.limit.any']}${en['terminal.limit.later']}`)
  })

  it('gives a reset on another day with its weekday', () => {
    const now = new Date(2026, 11, 10, 14, 30).getTime()
    expect(resetWhen(new Date(2026, 11, 10, 15, 10).getTime(), now)).toBe('at 15:10')
    expect(resetWhen(new Date(2026, 11, 14, 9, 0).getTime(), now)).toBe('Monday at 09:00')
  })
})
