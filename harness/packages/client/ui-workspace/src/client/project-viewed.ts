/**
 * The signal that the person picked a project in the sidebar: the browser
 * raises it on a click on a project's own row, and the surfaces that show one
 * project's material (the Files pane's files, documentation and archived
 * chats) turn to that project.
 *
 * A document event because the sidebar and those surfaces share a document
 * and nothing else. Before it the panes followed the open chat alone, so
 * picking another project left them on the last one until one of its chats
 * was opened (feedback, 7 Dec 2026).
 */

/** The event name, raised on `document`. */
export const PROJECT_VIEWED_EVENT = 'idealize:project-viewed'

/** What the event carries. */
export interface ProjectViewedDetail {
  /** The picked project's folder. */
  path: string
}

/**
 * Tell every listening surface which project the person picked.
 * @param path - the project's folder.
 */
export function notifyProjectViewed(path: string): void {
  document.dispatchEvent(new CustomEvent<ProjectViewedDetail>(PROJECT_VIEWED_EVENT, { detail: { path } }))
}
