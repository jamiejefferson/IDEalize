/**
 * The usage meter at the sidebar foot (1.1 Stage B, board 03). One bar per
 * limit window for each subscription the host has read: Claude's 5-hour and
 * weekly limits from its own Coding chats, Codex's from the Codex app. A bar
 * turns amber at 80%. A window whose reset has passed shows as empty, because
 * the reading predates the reset. Nothing shows until a reading arrives, and
 * the collapsed sidebar shows nothing.
 * @module @idealize/ui-bar/client/UsageMeter
 */
import { useEffect, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the ui-sidebar SlotMap merge that declares the foot seat.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { UsageReading, UsageState, UsageWindow } from '../usage-meter.ts'
import css from './UsageMeter.module.css'

/** How often the meter asks the host for its readings. */
export const USAGE_POLL_MS = 30_000

/** The share at which a bar turns amber; matches the host's notification. */
const WARN = 80

export type UsageMeterProps =
  PropsRuntime<'sidebar.footer.action'>
  & PropsLocale<'idealize-bar'>
  & { fetchImpl?: typeof fetch; now?: () => number }

/**
 * How long until a reset, or the day and time when it is a day or more off.
 * @param at - the reset, epoch ms.
 * @param now - the time now.
 * @returns "40 min", "3 h 5 min", or "Mon 09:00".
 */
export function untilWords(at: number, now: number): { soon: boolean; words: string } {
  const minutes = Math.max(1, Math.round((at - now) / 60_000))
  if (minutes < 60) return { soon: true, words: `${String(minutes)} min` }
  if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60)
    const rest = minutes % 60
    return { soon: true, words: rest === 0 ? `${String(hours)} h` : `${String(hours)} h ${String(rest)} min` }
  }
  const date = new Date(at)
  return { soon: false, words: `${date.toLocaleDateString('en-GB', { weekday: 'long' })} ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` }
}

/**
 * Render the meter.
 * @param props - the foot seat's column state, the bar's locale seat, and seams for tests.
 * @returns the meter, or null with nothing to show.
 */
export function UsageMeter({ wide, t, fetchImpl = fetch, now = Date.now }: UsageMeterProps) {
  const [readings, setReadings] = useState<readonly UsageReading[]>([])
  useEffect(() => {
    const alive = { current: true }
    const load = async (): Promise<void> => {
      const response = await fetchImpl('/idealize/bar/usage')
      if (!response.ok) return
      const state = await response.json() as UsageState
      if (alive.current) setReadings(state.readings)
    }
    void load().catch(() => undefined)
    const timer = setInterval(() => { void load().catch(() => undefined) }, USAGE_POLL_MS)
    return () => { alive.current = false; clearInterval(timer) }
  }, [fetchImpl])

  if (!wide || readings.length === 0) return null
  const at = now()
  const provider = (reading: UsageReading): string => t(reading.provider === 'claude' ? 'usage.claude' : 'usage.codex')

  const row = (reading: UsageReading, window: UsageWindow) => {
    const reset = window.resetsAt !== undefined && window.resetsAt <= at
    const percent = reset ? 0 : Math.round(window.percent)
    const warn = percent >= WARN
    const until = window.resetsAt === undefined || reset ? undefined : untilWords(window.resetsAt, at)
    const label = t(window.kind === 'session' ? 'usage.session' : 'usage.week', { provider: provider(reading) })
    return (
      <div key={`${reading.provider}-${window.kind}`} className={css.window} data-usage-window={`${reading.provider}-${window.kind}`} data-usage-warn={warn ? 'true' : undefined}>
        <div className={css.head}>
          <span className={css.name}>{label}</span>
          <span className={warn ? `${css.percent} ${css.warn}` : css.percent}>{`${String(percent)}%`}</span>
        </div>
        <div className={css.track} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <div className={warn ? `${css.fill} ${css.fillWarn}` : css.fill} style={{ width: `${String(percent)}%` }} />
        </div>
        {reset
          ? <p className={css.reset}>{t('usage.wasReset')}</p>
          : until === undefined
            ? null
            : <p className={css.reset}>{t(until.soon ? 'usage.resetsIn' : 'usage.resetsAt', { time: until.words })}</p>}
      </div>
    )
  }

  return (
    <section className={css.meter} aria-label={t('usage.title')} data-usage-meter="">
      {readings.flatMap(reading => reading.windows.map(window => row(reading, window)))}
    </section>
  )
}
