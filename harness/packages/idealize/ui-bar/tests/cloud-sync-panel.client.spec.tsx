// @vitest-environment jsdom
/**
 * The Files pane's Cloud Sync view: the pull, its failure line, and adding or
 * removing one pulled file.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en } from '../src/client/locales.ts'
import { CloudSyncPanel } from '../src/client/CloudSyncPanel.tsx'
import type { CloudSource } from '../src/client/CloudSyncPanel.tsx'

const t = makeTranslate(en, commonEn) as never
const projects = [{ name: 'Alpha', path: '/work/alpha' }]
const source = (extra: Partial<CloudSource> = {}): CloudSource => ({ id: 'google-drive', folder: 'IDEalize inbox', running: false, files: [], ...extra })
const file = { name: 'Notes.md', path: '/hold/Notes.md', title: 'Notes', size: 2048, added: [] }
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status })

afterEach(() => { cleanup(); vi.useRealTimers() })

describe('the Cloud Sync view', () => {
  it('shows the Drive folder and says nothing is pulled yet', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json(200, { sources: [source()] })))
    render(<CloudSyncPanel projects={projects} onOpenFile={vi.fn()} fetchImpl={fetchImpl as never} t={t} />)
    expect(await screen.findByLabelText('Drive folder')).toHaveProperty('value', 'IDEalize inbox')
    expect(screen.getByText('Nothing pulled yet.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Pull from Google Drive' })).toBeTruthy()
  })

  it('pulls the typed folder and reads the host until the pull ends', async () => {
    let state = source()
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/pull')) {
        expect(JSON.parse(init?.body as string)).toEqual({ folder: 'Phone notes' })
        state = source({ folder: 'Phone notes', running: true })
        return Promise.resolve(json(202, { sources: [state] }))
      }
      return Promise.resolve(json(200, { sources: [state] }))
    })
    render(<CloudSyncPanel projects={projects} onOpenFile={vi.fn()} fetchImpl={fetchImpl as never} t={t} />)
    fireEvent.change(await screen.findByLabelText('Drive folder'), { target: { value: 'Phone notes' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pull from Google Drive' }))
    expect(await screen.findByRole('button', { name: 'Pulling…' })).toHaveProperty('disabled', true)
    state = source({ folder: 'Phone notes', pulledAt: '2026-12-09T09:00:00Z', files: [file] })
    await waitFor(() => { expect(screen.getByText('Notes.md')).toBeTruthy() }, { timeout: 4000 })
    expect(screen.getByText('2 KB')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Pull from Google Drive' })).toBeTruthy()
  })

  it('shows why a pull brought nothing, and a refusal from the host', async () => {
    const fetchImpl = vi.fn((url: string) => Promise.resolve(url.endsWith('/pull')
      ? json(409, { error: 'A pull is already running.' })
      : json(200, { sources: [source({ error: 'Google Drive has no folder called "IDEalize inbox".' })] })))
    render(<CloudSyncPanel projects={projects} onOpenFile={vi.fn()} fetchImpl={fetchImpl as never} t={t} />)
    expect((await screen.findByRole('alert')).textContent).toContain('no folder called')
    fireEvent.click(screen.getByRole('button', { name: 'Pull from Google Drive' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('A pull is already running.') })
  })

  it('opens a file, adds it to a project and removes it', async () => {
    const onOpenFile = vi.fn()
    const onAdded = vi.fn()
    const calls: [string, unknown][] = []
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') calls.push([url, JSON.parse(init.body as string)])
      if (url.endsWith('/add')) {
        return Promise.resolve(json(200, { sources: [source({ files: [{ ...file, added: [{ project: '/work/alpha', path: '/work/alpha/Notes.md' }] }] })] }))
      }
      if (url.endsWith('/remove')) return Promise.resolve(json(200, { sources: [source()] }))
      return Promise.resolve(json(200, { sources: [source({ files: [file] })] }))
    })
    render(<CloudSyncPanel projects={projects} onOpenFile={onOpenFile} onAdded={onAdded} fetchImpl={fetchImpl as never} t={t} />)
    fireEvent.click(await screen.findByText('Notes.md'))
    expect(onOpenFile).toHaveBeenCalledWith('/hold/Notes.md')
    fireEvent.change(screen.getByLabelText('Add to project…'), { target: { value: '/work/alpha' } })
    expect(await screen.findByText('2 KB · Added to Alpha')).toBeTruthy()
    expect(onAdded).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => { expect(screen.queryByText('Notes.md')).toBeNull() })
    expect(calls).toEqual([
      ['/idealize/bar/cloudsync/add', { name: 'Notes.md', project: '/work/alpha' }],
      ['/idealize/bar/cloudsync/remove', { name: 'Notes.md' }],
    ])
  })

  it('offers no project to add to when none is open, and survives a host that does not answer', async () => {
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.reject(new Error('offline'))
      : Promise.resolve(json(200, { sources: [source({ files: [{ ...file, size: 3 * 1024 * 1024 }, { ...file, name: 'b.txt', size: 12 }] })] })))
    render(<CloudSyncPanel projects={[]} onOpenFile={vi.fn()} fetchImpl={fetchImpl as never} t={t} />)
    expect(await screen.findByText('3.0 MB')).toBeTruthy()
    expect(screen.getByText('12 B')).toBeTruthy()
    expect(screen.getAllByLabelText('Add to project…')[0]).toHaveProperty('disabled', true)
    expect(screen.getAllByText('Open a project first').length).toBe(2)
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0] as HTMLElement)
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('That did not work. Try again.') })
  })
})
