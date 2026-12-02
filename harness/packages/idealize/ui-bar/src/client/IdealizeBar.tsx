/**
 * The IDEalize tool rail: a 48px column on the shell.rail seat (per the
 * "Dock launcher" Paper frame), icons stacked from the top. The seat stays on
 * the window edge whatever is open. Every button opens a pane in the docked
 * drawer column beside the rail (DrawerPanel on shell.drawer) — nothing on the rail opens a
 * modal. The Terminal entry opens a plain shell in the drawer for running
 * commands beside a chat (JJ, 15 Sep 2026); it shows only where the host
 * serves an embedded terminal. Which space a chat runs in is chosen in the
 * composer and the welcome card, never here.
 */
import { PEOPLE_CHANGED_EVENT } from './PeoplePanel.tsx'
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { BarPanel, BarViewStore } from './bar-store.ts'
import {
  BarIconAppearance, BarIconFeedback, BarIconPeople, BarIconFiles, BarIconHatch, BarIconModels, BarIconNotes,
  BarIconPlugins, BarIconSchedule, BarIconSettings, BarIconTerminal, BarIconTrajectory, BarIconWork,
} from './BarIcons.tsx'
import css from './IdealizeBar.module.css'

/** Icon size on the rail (the Paper frame's 15px glyph in a 22px hit box). */
const ICON = 15

/** Registration-side face: the view store plus the pane transitions (index.ts owns the writes). */
export interface IdealizeBarInjected {
  hooks: {
    /** The bar's view state (arrives as the `useBarView` selector hook). */
    barView: BarViewStore
  }
  /** Open the pane, or close the drawer when it is already the open pane. */
  togglePanel: (panel: BarPanel) => void
  /** Show the Notes scratchpad in the deck, or close the deck when it already shows it. */
  toggleNotes: () => void
  /**
   * Open the upstream settings dialog, or undefined in a composition without
   * `settingsOpen` — the rail then carries no Settings button.
   */
  openSettings: (() => void) | undefined
}

export type IdealizeBarProps = PropsRuntime<'shell.rail'>
  & PropsLocale<'idealize-bar'>
  & InjectFace<IdealizeBarInjected>

/** `@idealize/people`'s status route; the People button's unread dot reads it. */
const PEOPLE_STATUS_PATH = '/idealize/people/status'
/** How often the rail re-reads the unread count. */
const PEOPLE_STATUS_MS = 20_000

/** Sidebar launcher the Plugins button proxies (hidden by this bar's CSS). */
export const MARKET_LAUNCHER_SELECTOR = '.dshMarketLauncher'

export function IdealizeBar(props: IdealizeBarProps) {
  const { useBarView, togglePanel, toggleNotes, openSettings, t } = props
  const panel = useBarView(state => state.panel)
  const notesShowing = useBarView(state => state.file !== null && state.file === state.notesFile)
  const terminalAvailable = useBarView(state => state.terminalAvailable)
  const [marketPresent, setMarketPresent] = useState(false)

  useEffect(() => {
    let cancelled = false
    // The market launcher mounts from another plugin; look for it briefly.
    let tries = 0
    const probe = setInterval(() => {
      tries += 1
      const found = document.querySelector(MARKET_LAUNCHER_SELECTOR) !== null
      if (found || tries >= 5) {
        clearInterval(probe)
        if (!cancelled && found) setMarketPresent(true)
      }
    }, 1000)
    return () => {
      cancelled = true
      clearInterval(probe)
    }
  }, [])

  // The People button carries a dot while notes from other people wait unread.
  // `@idealize/people` counts them on its own check; this reads that count.
  const [peopleUnread, setPeopleUnread] = useState(false)
  useEffect(() => {
    let cancelled = false
    const read = async (): Promise<void> => {
      let unread = false
      try {
        const response = await fetch(PEOPLE_STATUS_PATH)
        unread = response.ok && Number((await response.json() as { unread?: unknown }).unread) > 0
      } catch {
        // The host is away, or the answer is not JSON: no dot.
        unread = false
      }
      if (!cancelled) setPeopleUnread(unread)
    }
    void read()
    const timer = setInterval(() => { void read() }, PEOPLE_STATUS_MS)
    // The open pane says when a note was read, so the dot clears at once.
    const changed = (): void => { void read() }
    window.addEventListener(PEOPLE_CHANGED_EVENT, changed)
    return () => {
      cancelled = true
      clearInterval(timer)
      window.removeEventListener(PEOPLE_CHANGED_EVENT, changed)
    }
  }, [panel])

  const openMarket = (): void => {
    document.querySelector<HTMLButtonElement>(MARKET_LAUNCHER_SELECTOR)?.click()
  }

  const barButton = (
    label: string,
    onClick: () => void,
    icon: ReactNode,
    pressed?: boolean,
    dot?: boolean,
  ) => (
    <Tooltip label={label} delayMs={400}>
      <button
        type="button"
        className={css.button}
        data-active={pressed === true ? '' : undefined}
        aria-label={label}
        aria-pressed={pressed}
        data-dot={dot === true ? '' : undefined}
        onClick={onClick}
      >
        {icon}
      </button>
    </Tooltip>
  )

  const paneButton = (target: BarPanel, label: string, icon: ReactNode, dot?: boolean) =>
    barButton(label, () => { togglePanel(target) }, icon, panel === target, dot)

  // Order is JJ's 11 Sep 2026 list: the things read most often at the top
  // (Files, Schedule, Trajectory, Brains), the things that change the app
  // below (Plugins, Appearance, Settings), and the Service hatch last. The
  // Terminal (15 Sep 2026) sits under Files, with the working tools.
  // Time & cost (24 Sep 2026) sits under Brains: it took Brains' budget tab.
  // Feedback is not on that list and keeps its place before Settings, the
  // only pane either side of it that it could be confused with. The mini-mode
  // toggle left the rail for the sidebar header, beside the other
  // window-level controls (MinimodeButton on `sidebar.header.action`).
  // People (2 Dec 2026) sits above Feedback: both reach other people, and
  // neither changes the app.
  // Notes (6 Oct 2026) sits under Files: it opens in the deck beside the
  // files tree, the same viewer every Markdown file opens in.
  return (
    <nav className={css.root} aria-label={t('rail.label')}>
      {paneButton('files', t('bar.files'), <BarIconFiles size={ICON} />)}
      {barButton(t('bar.notes'), toggleNotes, <BarIconNotes size={ICON} />, notesShowing)}
      {terminalAvailable && paneButton('terminal', t('bar.terminal'), <BarIconTerminal size={ICON} />)}
      {paneButton('schedule', t('bar.schedule'), <BarIconSchedule size={ICON} />)}
      {paneButton('trajectory', t('bar.trajectory'), <BarIconTrajectory size={ICON} />)}
      {paneButton('models', t('bar.models'), <BarIconModels size={ICON} />)}
      {paneButton('work', t('bar.work'), <BarIconWork size={ICON} />)}
      {marketPresent && barButton(t('bar.plugins'), openMarket, <BarIconPlugins size={ICON} />)}
      {paneButton('appearance', t('bar.appearance'), <BarIconAppearance size={ICON} />)}
      {paneButton('people', peopleUnread ? t('bar.people.unread') : t('bar.people'), <BarIconPeople size={ICON} />, peopleUnread)}
      {paneButton('feedback', t('bar.feedback'), <BarIconFeedback size={ICON} />)}
      {openSettings !== undefined
        && barButton(t('bar.settings'), openSettings, <BarIconSettings size={ICON} />)}
      {paneButton('hatch', t('bar.hatch'), <BarIconHatch size={ICON} />)}
    </nav>
  )
}
