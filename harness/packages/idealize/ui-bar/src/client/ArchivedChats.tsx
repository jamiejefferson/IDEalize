/**
 * The Files pane's archived chats: the chats put away from the current
 * project, or from every folder, each with the way back and the way out.
 * Restore reopens a chat in its folder's project (opening the folder as a
 * project first when it is not one). Delete erases the chat for good, so it
 * waits for a second click the way Move to Trash does.
 */
import { useState } from 'react'
import type { BarKey } from './locales.ts'
import type { ArchivedChat } from './archived-chats.ts'
import css from './ArchivedChats.module.css'

/**
 * Render the list.
 * @param props - the rows, the two actions and the locale seat.
 * @param props.chats - the chats to list, newest first.
 * @param props.showFolder - name each chat's folder (the every-folder list).
 * @param props.restore - bring a chat back and open it; rejects with the reason when it cannot.
 * @param props.remove - erase a chat for good; rejects with the reason when it cannot.
 * @param props.t - the bar's translator.
 * @returns the list, or the line saying there is nothing put away.
 */
export function ArchivedChats({ chats, showFolder, restore, remove, t }: {
  chats: readonly ArchivedChat[]
  showFolder: boolean
  restore: (chat: ArchivedChat) => Promise<void>
  remove: (chat: ArchivedChat) => Promise<void>
  t: (key: BarKey, vars?: Record<string, string | number>) => string
}) {
  /** The chat whose Delete awaits its second click. */
  const [armed, setArmed] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const run = (chat: ArchivedChat, action: (chat: ArchivedChat) => Promise<void>): void => {
    setBusy(chat.id)
    setError(null)
    setArmed(null)
    action(chat)
      .catch((reason: unknown) => { setError(reason instanceof Error ? reason.message : String(reason)) })
      .finally(() => { setBusy(null) })
  }
  if (chats.length === 0) return <div className={css.empty} data-archived-empty="">{t('archived.empty')}</div>
  return (
    <div className={css.list} data-archived-chats="">
      <div className={css.hint}>{t('archived.hint')}</div>
      {error !== null && <div className={css.error} role="alert">{error}</div>}
      {chats.map(chat => (
        <div className={css.row} key={chat.id} data-archived-chat={chat.id}>
          <div className={css.text}>
            <span className={css.title}>{chat.title === '' ? t('archived.untitled') : chat.title}</span>
            <span className={css.meta}>
              {showFolder && chat.folderName !== '' && <span title={chat.folder}>{chat.folderName} · </span>}
              {new Date(chat.updatedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}
            </span>
          </div>
          <button
            type="button"
            className={css.action}
            disabled={busy !== null || chat.folder === undefined}
            onClick={() => { run(chat, restore) }}
          >
            {t('archived.restore')}
          </button>
          <button
            type="button"
            className={css.action}
            data-armed={armed === chat.id ? '' : undefined}
            disabled={busy !== null}
            onBlur={() => { setArmed(current => current === chat.id ? null : current) }}
            onClick={() => {
              if (armed !== chat.id) { setArmed(chat.id); return }
              run(chat, remove)
            }}
          >
            {t(armed === chat.id ? 'archived.deleteConfirm' : 'archived.delete')}
          </button>
        </div>
      ))}
    </div>
  )
}
