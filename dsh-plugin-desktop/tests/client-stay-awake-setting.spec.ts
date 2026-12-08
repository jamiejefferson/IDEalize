// The stay-awake Settings row: one switch over the desktop section's
// `keepAwake` field, shown at once and corrected by what the Host stores.
import { describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { registerStayAwakeSetting, type StayAwakeRowInjected } from '../src/client/stay-awake-setting.tsx'

function clientDouble(stored: { keepAwake?: boolean } | undefined) {
  let value = stored
  const listeners = new Set<() => void>()
  const publish = (next: { keepAwake?: boolean } | undefined): void => {
    value = next
    for (const listener of [...listeners]) listener()
  }
  const set = vi.fn(async (_field: string, _next: unknown) => {})
  const bind = vi.fn(() => ({
    getSnapshot: () => ({ value }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set,
  }))
  const dictionaries: Record<string, Record<string, Record<string, string>>> = {}
  const rows: { options: { name: string; id: string; locale: string; inject: () => StayAwakeRowInjected } }[] = []
  const ctx = {
    effect: (register: () => unknown) => register(),
    locale: {
      register: (ns: string, dicts: Record<string, Record<string, string>>) => {
        dictionaries[ns] = dicts
        return () => {}
      },
    },
    settingsScope: { bind },
    slots: {
      inject: (_name: string, register: () => unknown) => register(),
      register: (options: (typeof rows)[number]['options']) => {
        rows.push({ options })
        return () => {}
      },
    },
  } as unknown as ClientContext
  return { ctx, bind, set, publish, dictionaries, rows }
}

describe('stay-awake Settings row', () => {
  it('registers one General row bound to the desktop settings section', () => {
    const { ctx, bind, rows, dictionaries } = clientDouble(undefined)
    registerStayAwakeSetting(ctx, 'darwin')

    expect(bind).toHaveBeenCalledWith({ namespace: 'dsh-desktop' })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.options).toEqual(expect.objectContaining({
      name: 'settings.general.item',
      id: 'desktop-stay-awake',
      locale: 'dsh-desktop',
    }))
    expect(dictionaries['dsh-desktop']?.en).toEqual(expect.objectContaining({
      'keepAwake.title.mac': 'Keep the Mac awake while agents work',
      'keepAwake.description.mac': 'The screen can still sleep, and closing the lid still sleeps the Mac.',
    }))
    expect(Object.keys(dictionaries['dsh-desktop']?.zh ?? {})).toEqual(Object.keys(dictionaries['dsh-desktop']?.en ?? {}))
  })

  it('is on until the person turns it off, and names the Mac only on a Mac', () => {
    const mac = clientDouble(undefined)
    registerStayAwakeSetting(mac.ctx, 'darwin')
    const macRow = mac.rows[0]?.options.inject()
    expect(macRow?.hooks.keepAwake.getSnapshot()).toBe(true)
    expect(macRow?.machine).toBe('mac')

    const windows = clientDouble({ keepAwake: false })
    registerStayAwakeSetting(windows.ctx, 'win32')
    const windowsRow = windows.rows[0]?.options.inject()
    expect(windowsRow?.hooks.keepAwake.getSnapshot()).toBe(false)
    expect(windowsRow?.machine).toBe('other')
  })

  it('shows the choice at once and writes the one field', () => {
    const { ctx, set, rows } = clientDouble({ keepAwake: true })
    registerStayAwakeSetting(ctx, 'darwin')
    const row = rows[0]?.options.inject() as StayAwakeRowInjected
    const heard = vi.fn()
    row.hooks.keepAwake.subscribe(heard)

    row.setKeepAwake(false)

    expect(row.hooks.keepAwake.getSnapshot()).toBe(false)
    expect(heard).toHaveBeenCalledOnce()
    expect(set).toHaveBeenCalledWith('keepAwake', false)
  })

  it('returns to the stored value when the Host refuses the write', async () => {
    const { ctx, rows } = clientDouble({ keepAwake: true })
    registerStayAwakeSetting(ctx, 'darwin')
    const row = rows[0]?.options.inject() as StayAwakeRowInjected

    row.setKeepAwake(false)
    await Promise.resolve()
    await Promise.resolve()

    expect(row.hooks.keepAwake.getSnapshot()).toBe(true)
  })

  it('follows a change made elsewhere', () => {
    const { ctx, rows, publish } = clientDouble({ keepAwake: true })
    registerStayAwakeSetting(ctx, 'darwin')
    const row = rows[0]?.options.inject() as StayAwakeRowInjected

    publish({ keepAwake: false })

    expect(row.hooks.keepAwake.getSnapshot()).toBe(false)
  })
})
