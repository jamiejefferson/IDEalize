/** Loopback Host endpoint taking the number the Dock icon's badge shows. */
export const DESKTOP_DOCK_BADGE_PATH = '/_dsh/desktop/badge'

/** The badge as the renderer reports it. */
export interface DesktopDockBadge {
  /** How many chats need the person; zero clears the badge. */
  count: number
}
