/**
 * The bar's end of the sidebar's project-picked signal (`ui-workspace`
 * raises it, and this file restates its name, as `@idealize/onboarding`
 * restates the brains signal): a click on a project's row in the sidebar
 * names that project's folder, and the Files pane turns to it.
 */

/** The event name, raised on `document` by the sidebar. */
export const PROJECT_VIEWED_EVENT = 'idealize:project-viewed'

/**
 * Run `listener` with the picked project's folder until the returned disposer is called.
 * @param listener - what to run with the folder.
 * @returns the disposer.
 */
export function onProjectViewed(listener: (path: string) => void): () => void {
  const handle = (event: Event): void => {
    const detail: unknown = (event as CustomEvent<unknown>).detail
    if (typeof detail !== 'object' || detail === null) return
    const path = (detail as { path?: unknown }).path
    if (typeof path === 'string' && path !== '') listener(path)
  }
  document.addEventListener(PROJECT_VIEWED_EVENT, handle)
  return () => { document.removeEventListener(PROJECT_VIEWED_EVENT, handle) }
}

/** The part of the bar's view store this file writes. */
export interface PickedProjectStore {
  getSnapshot: () => { viewedProject: string | null }
  update: (recipe: (draft: { viewedProject: string | null }) => void) => void
}

/** The part of the chat list this file reads. */
export interface OpenChatFeed {
  getSnapshot: () => { current?: string | undefined }
  subscribe: (listener: () => void) => () => void
}

/**
 * Keep the store's picked project: a pick in the sidebar sets it, and a
 * change of the open chat clears it, so the Files pane returns to the chat's
 * own project the moment a chat is opened.
 * @param store - the bar's view store.
 * @param chats - the chat list, for its open chat.
 * @returns the disposer.
 */
export function followPickedProject(store: PickedProjectStore, chats: OpenChatFeed): () => void {
  let seen = chats.getSnapshot().current
  const disposers = [
    onProjectViewed((path) => {
      if (store.getSnapshot().viewedProject !== path) store.update((draft) => { draft.viewedProject = path })
    }),
    chats.subscribe(() => {
      const current = chats.getSnapshot().current
      if (current === seen) return
      seen = current
      if (store.getSnapshot().viewedProject !== null) store.update((draft) => { draft.viewedProject = null })
    }),
  ]
  return () => { for (const dispose of disposers) dispose() }
}
