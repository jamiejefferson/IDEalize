// @vitest-environment jsdom
/**
 * The Files pane's archived chats: which chats count as put away, and the
 * list's Restore and two-click Delete.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en } from '../src/client/locales.ts'
import { ArchivedChats } from '../src/client/ArchivedChats.tsx'
import { archivedChats, type ArchivedChat, type ArchivedChatSource } from '../src/client/archived-chats.ts'

const t = makeTranslate(en, commonEn) as never
const chat = (id: string, updatedAt: number, extra: Partial<ArchivedChatSource> = {}): ArchivedChatSource => ({
  id, displayTitle: id, cwd: '/work/alpha', updatedAt, blank: false, ...extra,
})

afterEach(() => { cleanup() })

describe('archivedChats', () => {
  const alpha = { path: '/work/alpha', title: 'Alpha', sessionIds: ['live', 'put-away'] }

  it('lists archived chats and chats whose folder is no project, newest first, and no live chat', () => {
    const rows = archivedChats(
      [chat('live', 9), chat('put-away', 2), chat('closed-folder', 5, { cwd: '/work/beta' })],
      [alpha], ['put-away'], undefined,
    )
    expect(rows.map(row => [row.id, row.archived, row.folderName])).toEqual([
      ['closed-folder', false, 'beta'], ['put-away', true, 'Alpha'],
    ])
  })

  it('limits the list to one project folder', () => {
    const rows = archivedChats(
      [chat('put-away', 2), chat('closed-folder', 5, { cwd: '/work/beta' })], [alpha], ['put-away'], '/work/alpha',
    )
    expect(rows.map(row => row.id)).toEqual(['put-away'])
  })

  it('leaves out subagent runs, Powell, Studio chats and unused blank chats', () => {
    const rows = archivedChats([
      chat('sub', 1, { origin: 'subagent' }), chat('powell', 2, { agentPreset: 'powell' }),
      chat('studio', 3, { projectionValues: { space: { space: 'studio' } } }), chat('blank', 4, { blank: true }),
      chat('shell', 5, { blank: true, projectionValues: { space: { space: 'terminal' } } }),
    ], [], ['sub', 'powell', 'studio', 'blank', 'shell'], undefined)
    // A Terminal chat has no prompts of its own, so "blank" says nothing about it.
    expect(rows.map(row => row.id)).toEqual(['shell'])
  })
})

describe('ArchivedChats', () => {
  const row = (id: string): ArchivedChat => ({ id, title: id, folder: '/work/alpha', folderName: 'Alpha', updatedAt: 1, archived: true })

  it('says so when nothing is put away', () => {
    render(<ArchivedChats chats={[]} showFolder={false} restore={vi.fn()} remove={vi.fn()} t={t} />)
    expect(screen.getByText('No archived chats here.')).toBeTruthy()
  })

  it('restores on one click and deletes only on the second', async () => {
    const restore = vi.fn(() => Promise.resolve())
    const remove = vi.fn(() => Promise.resolve())
    render(<ArchivedChats chats={[row('one'), row('two')]} showFolder restore={restore} remove={remove} t={t} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Restore' })[0]!)
    expect(restore).toHaveBeenCalledWith(expect.objectContaining({ id: 'one' }))
    await waitFor(() => { expect(screen.getAllByRole<HTMLButtonElement>('button', { name: 'Delete' })[1]!.disabled).toBe(false) })
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[1]!)
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Click again to delete for good' }))
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'two' }))
  })

  it('shows why a restore or delete was refused', async () => {
    const remove = vi.fn(() => Promise.reject(new Error('session delete failed: agent-busy: still running')))
    render(<ArchivedChats chats={[row('one')]} showFolder={false} restore={vi.fn()} remove={remove} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Click again to delete for good' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('still running') })
  })
})
