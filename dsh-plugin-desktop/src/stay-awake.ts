/**
 * Stay awake: the computer does not go to sleep while an agent is working, so
 * a long job finishes while the person is away. Once every agent has been idle
 * for a short while the hold is released and the computer sleeps as usual.
 *
 * The hold is Electron's `prevent-app-suspension` power-save blocker, which
 * leaves the display free to sleep; closing a laptop's lid still sleeps it.
 * This module decides when to hold. The native call sits behind `setAwake`
 * (the desktop runtime owns the blocker), so the decision is tested without
 * Electron.
 *
 * - Working and the setting on: hold, once. A second hold is never taken.
 * - Everyone idle: release after {@link STAY_AWAKE_RELEASE_DELAY_MS}, so the
 *   gap between two turns does not drop and retake the hold.
 * - The setting turned off, or the app quitting: release at once.
 */

/** How long every agent must stay idle before the hold is released, ms. */
export const STAY_AWAKE_RELEASE_DELAY_MS = 30_000

/** How often the working count is read again when no event prompted it, ms. */
export const STAY_AWAKE_POLL_MS = 15_000

/** What the stay-awake decision needs from the app. */
export interface StayAwakeOptions {
  /** How many agents are working right now. */
  working: () => Promise<number>
  /** Whether the person has the setting on. */
  enabled: () => boolean
  /** Take (true) or release (false) the native hold. */
  setAwake: (awake: boolean) => void
  /** Log a failure to read the working count. */
  warn: (message: string) => void
  /** Idle time before release; defaults to {@link STAY_AWAKE_RELEASE_DELAY_MS}. */
  releaseDelayMs?: number
  /** Safety-net read interval; defaults to {@link STAY_AWAKE_POLL_MS}. */
  pollMs?: number
}

/** The running stay-awake decision. */
export interface StayAwake {
  /** Read the working count and the setting again; call when either may have changed. */
  refresh(): void
  /** Stop reading and release the hold at once. */
  dispose(): void
}

/**
 * Start holding the computer awake while agents work.
 * @param options - the working count, the setting and the native hold.
 * @returns the handle that refreshes and stops the decision.
 */
export function createStayAwake(options: StayAwakeOptions): StayAwake {
  const releaseDelayMs = options.releaseDelayMs ?? STAY_AWAKE_RELEASE_DELAY_MS
  let held = false
  let disposed = false
  let reading = false
  let readAgain = false
  let readFailed = false
  let releaseTimer: ReturnType<typeof setTimeout> | undefined

  const cancelRelease = (): void => {
    if (releaseTimer !== undefined) clearTimeout(releaseTimer)
    releaseTimer = undefined
  }

  const hold = (): void => {
    cancelRelease()
    if (held) return
    held = true
    options.setAwake(true)
  }

  const releaseNow = (): void => {
    cancelRelease()
    if (!held) return
    held = false
    options.setAwake(false)
  }

  const releaseSoon = (): void => {
    if (!held || releaseTimer !== undefined) return
    releaseTimer = setTimeout(() => {
      releaseTimer = undefined
      releaseNow()
    }, releaseDelayMs)
  }

  const decide = (working: number): void => {
    if (disposed) return
    if (!options.enabled()) releaseNow()
    else if (working > 0) hold()
    else releaseSoon()
  }

  const refresh = (): void => {
    if (disposed) return
    // Turning the setting off releases without waiting on the read.
    if (!options.enabled()) {
      releaseNow()
      return
    }
    if (reading) {
      readAgain = true
      return
    }
    reading = true
    void options.working().then((working) => {
      readFailed = false
      decide(working)
    }, (cause: unknown) => {
      // An unreadable count reads as idle, so a broken read never holds the
      // computer awake for ever. One line per run of failures.
      if (!readFailed) options.warn(`stay awake: working count unreadable: ${cause instanceof Error ? cause.message : String(cause)}`)
      readFailed = true
      decide(0)
    }).finally(() => {
      reading = false
      if (!readAgain) return
      readAgain = false
      refresh()
    })
  }

  const poll = setInterval(refresh, options.pollMs ?? STAY_AWAKE_POLL_MS)
  poll.unref()
  refresh()

  return {
    refresh,
    dispose() {
      if (disposed) return
      disposed = true
      clearInterval(poll)
      releaseNow()
    },
  }
}
