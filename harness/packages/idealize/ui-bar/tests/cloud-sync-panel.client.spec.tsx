// @vitest-environment jsdom
/**
 * The Files pane's Cloud Sync view: listing the latest Drive files, opening
 * one (which downloads it first), adding one to a project and hiding one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en } from '../src/client/locales.ts'
import { CloudSyncPanel } from '../src/client/CloudSyncPanel.tsx'
import type { CloudFileRow, CloudSource } from '../src/client/CloudSyncPanel.tsx'

const t = makeTranslate(en, commonEn) as never
const projects = [{ name: 'Alpha', path: '/work/alpha' }]
const source = (extra: Partial<CloudSource> = {}): CloudSource => ({ id: 'google-drive', running: false, ask: { count: 10, from: 'docs' }, files: [], ...extra })
const doc: CloudFileRow = { id: 'doc1', title: 'Trip notes', modified: '2026-12-12T15:30:06Z', added: [] }
const fetched: CloudFileRow = { ...doc, name: 'Trip notes.md', path: '/hold/Trip notes.md', size: 2048 }
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status })

afterEach(() => { cleanup(); vi.useRealTimers() })

describe('the Cloud Sync view', () => {
  it('reads as a sentence that asks for the last 10 files from Google Docs, with no folder to name', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json(200, { sources: [source()] })))
    render(<CloudSyncPanel projects={projects} onOpenFile={vi.fn()} fetchImpl={fetchImpl as never} t={t} />)
    expect(await screen.findByRole('button', { name: 'Get files' })).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByLabelText('How many files')).toHaveProperty('value', '10')
    expect(screen.getByLabelText('Where from')).toHaveProperty('value', 'docs')
    const words = [...document.querySelector('[data-cloud-ask]')?.children ?? []].map(part => part instanceof HTMLSelectElement ? part.selectedOptions[0]?.textContent : part.textContent)
    expect(words.join(' ')).toBe('Get the last 10 files from Google Docs')
  })

  it('asks for the number and place chosen, and reads the host until the list is in', async () => {
    let state = source()
    const posts: [string, unknown][] = []
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push([url, JSON.parse(init.body as string)])
      if (url.endsWith('/pull')) {
        state = source({ running: true })
        return Promise.resolve(json(202, { sources: [state] }))
      }
      return Promise.resolve(json(200, { sources: [state] }))
    })
    render(<CloudSyncPanel projects={projects} onOpenFile={vi.fn()} fetchImpl={fetchImpl as never} t={t} />)
    fireEvent.change(await screen.findByLabelText('How many files'), { target: { value: '25' } })
    fireEvent.change(screen.getByLabelText('Where from'), { target: { value: 'sheets' } })
    expect(posts).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Get files' }))
    expect(await screen.findByRole('button', { name: 'Listing…' })).toHaveProperty('disabled', true)
    state = source({ pulledAt: '2026-12-12T16:00:00Z', files: [doc] })
    await waitFor(() => { expect(screen.getByText('Trip notes')).toBeTruthy() }, { timeout: 4000 })
    expect(screen.getByLabelText('Where from')).toHaveProperty('value', 'sheets')
    expect(posts).toEqual([['/idealize/bar/cloudsync/pull', { count: 25, from: 'sheets' }]])
  })

  it('downloads a file before opening it, and opens a downloaded one straight away', async () => {
    const onOpenFile = vi.fn()
    let release: (() => void) | undefined
    const fetchImpl = vi.fn((url: string) => {
      if (url.endsWith('/fetch')) {
        return new Promise<Response>((resolve) => {
          release = () => { resolve(json(200, { path: '/hold/Trip notes.md', sources: [source({ files: [fetched] })] })) }
        })
      }
      return Promise.resolve(json(200, { sources: [source({ files: [doc] })] }))
    })
    render(<CloudSyncPanel projects={projects} onOpenFile={onOpenFile} fetchImpl={fetchImpl as never} t={t} />)
    fireEvent.click(await screen.findByText('Trip notes'))
    expect(await screen.findByText('Downloading from Drive…')).toBeTruthy()
    expect(onOpenFile).not.toHaveBeenCalled()
    release?.()
    await waitFor(() => { expect(onOpenFile).toHaveBeenCalledWith('/hold/Trip notes.md') })
    expect(await screen.findByText(/2 KB/u)).toBeTruthy()
    fireEvent.click(screen.getByText('Trip notes'))
    expect(onOpenFile).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith('/fetch'))).toHaveLength(1)
  })

  it('shows why a download failed, and a refusal from the host', async () => {
    const fetchImpl = vi.fn((url: string) => {
      if (url.endsWith('/fetch')) return Promise.resolve(json(502, { error: 'Google Drive did not send that file. Try again.' }))
      if (url.endsWith('/pull')) return Promise.resolve(json(409, { error: 'Google Drive is busy with the last request. Try again in a moment.' }))
      return Promise.resolve(json(200, { sources: [source({ files: [doc], error: 'Your Claude account has no Google Drive connector.' })] }))
    })
    render(<CloudSyncPanel projects={projects} onOpenFile={vi.fn()} fetchImpl={fetchImpl as never} t={t} />)
    expect((await screen.findByRole('alert')).textContent).toContain('no Google Drive connector')
    fireEvent.click(screen.getByText('Trip notes'))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('Google Drive did not send that file. Try again.') })
    fireEvent.click(screen.getByRole('button', { name: 'Get files' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('busy with the last request') })
  })

  it('adds a file to a project and hides another', async () => {
    const onAdded = vi.fn()
    const posts: [string, unknown][] = []
    const other: CloudFileRow = { id: 'pdf1', title: 'Budget.pdf', size: 3 * 1024 * 1024, added: [] }
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push([url, JSON.parse(init.body as string)])
      if (url.endsWith('/add')) {
        return Promise.resolve(json(200, { sources: [source({ files: [{ ...fetched, added: [{ project: '/work/alpha', path: '/work/alpha/Trip notes.md' }] }, other] })] }))
      }
      if (url.endsWith('/remove')) return Promise.resolve(json(200, { sources: [source({ files: [{ ...fetched, added: [{ project: '/work/alpha', path: '/work/alpha/Trip notes.md' }] }] })] }))
      return Promise.resolve(json(200, { sources: [source({ files: [doc, other] })] }))
    })
    render(<CloudSyncPanel projects={projects} onOpenFile={vi.fn()} onAdded={onAdded} fetchImpl={fetchImpl as never} t={t} />)
    expect(await screen.findByText('3.0 MB')).toBeTruthy()
    fireEvent.change(screen.getAllByLabelText('Add to project…')[0] as HTMLElement, { target: { value: '/work/alpha' } })
    expect(await screen.findByText(/2 KB · Added to Alpha/u)).toBeTruthy()
    expect(onAdded).toHaveBeenCalled()
    fireEvent.click(screen.getAllByRole('button', { name: 'Hide' })[1] as HTMLElement)
    await waitFor(() => { expect(screen.queryByText('Budget.pdf')).toBeNull() })
    expect(posts).toEqual([
      ['/idealize/bar/cloudsync/add', { id: 'doc1', project: '/work/alpha' }],
      ['/idealize/bar/cloudsync/remove', { id: 'pdf1' }],
    ])
  })

  it('offers no project to add to when none is open, and survives a host that does not answer', async () => {
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.reject(new Error('offline'))
      : Promise.resolve(json(200, { sources: [source({ files: [fetched, { ...doc, id: 'b', title: 'b.txt', size: 12 }] })] })))
    render(<CloudSyncPanel projects={[]} onOpenFile={vi.fn()} fetchImpl={fetchImpl as never} t={t} />)
    expect(await screen.findByText(/12 B/u)).toBeTruthy()
    expect(screen.getAllByLabelText('Add to project…')[0]).toHaveProperty('disabled', true)
    expect(screen.getAllByText('Open a project first').length).toBe(2)
    fireEvent.click(screen.getAllByRole('button', { name: 'Hide' })[0] as HTMLElement)
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('That did not work. Try again.') })
  })
})
