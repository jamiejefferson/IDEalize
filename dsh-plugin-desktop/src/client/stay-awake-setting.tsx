/**
 * General Settings row for stay awake: one switch over the desktop section's
 * `keepAwake` field. The Host reads the field on every settings change, so the
 * switch applies at once and no restart is asked for.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the locale service and the `settings.general.item` slot.
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: `ctx.settingsScope`.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { DESKTOP_SETTINGS_SECTION, KEEP_AWAKE_DEFAULT } from '../stay-awake-contract.ts'
import type { DesktopClientPlatform } from './environment.ts'

/** Dictionary namespace of the desktop client's own copy. */
const NS = 'dsh-desktop'

/** Simplified Chinese dictionary (the key-set source of truth). */
const zh = {
  'keepAwake.title.mac': '智能体工作时保持 Mac 唤醒',
  'keepAwake.description.mac': '屏幕仍可休眠，合上盖子后 Mac 仍会睡眠。',
  'keepAwake.title.other': '智能体工作时保持电脑唤醒',
  'keepAwake.description.other': '屏幕仍可休眠，合上盖子后电脑仍会睡眠。',
} as const

/** Translation key set. */
export type DesktopClientKey = keyof typeof zh

const en: Record<DesktopClientKey, string> = {
  'keepAwake.title.mac': 'Keep the Mac awake while agents work',
  'keepAwake.description.mac': 'The screen can still sleep, and closing the lid still sleeps the Mac.',
  'keepAwake.title.other': 'Keep the computer awake while agents work',
  'keepAwake.description.other': 'The screen can still sleep, and closing the lid still sleeps the computer.',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The desktop client's Settings copy. */
    'dsh-desktop': DesktopClientKey
  }
}

/** The one field of the desktop settings section this row reads and writes. */
interface KeepAwakeSection {
  keepAwake: boolean
}

/** A value the row can watch. */
interface Observable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** Registration-side face. */
export interface StayAwakeRowInjected {
  hooks: {
    /** Whether stay awake is on. */
    keepAwake: Observable<boolean>
  }
  /** Which machine the copy names. */
  machine: 'mac' | 'other'
  setKeepAwake: (keepAwake: boolean) => void
}

/** Full Settings-row props. */
export type StayAwakeRowProps =
  PropsRuntime<'settings.general.item'>
  & PropsLocale<'dsh-desktop'>
  & InjectFace<StayAwakeRowInjected>

/**
 * Render the stay-awake row. Its styles are inline because the desktop client
 * bundle ships no stylesheet of its own for Settings.
 * @param props - composed Settings slot props.
 */
export function StayAwakeRow({ useKeepAwake, machine, setKeepAwake, t }: StayAwakeRowProps) {
  const keepAwake = useKeepAwake(value => value)
  return (
    <div
      data-stay-awake-row
      style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '16px 0', borderBottom: '1px solid var(--dsw-alias-border-l2)' }}
    >
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div style={{ fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-primary)' }}>
          {t(`keepAwake.title.${machine}`)}
        </div>
        <div style={{ fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' }}>
          {t(`keepAwake.description.${machine}`)}
        </div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={keepAwake}
        aria-label={t(`keepAwake.title.${machine}`)}
        onClick={() => { setKeepAwake(!keepAwake) }}
        style={{
          position: 'relative',
          flex: 'none',
          width: 36,
          height: 20,
          padding: 0,
          border: 'none',
          borderRadius: 10,
          background: keepAwake ? 'var(--dsw-alias-button-primary-fill)' : 'var(--dsw-alias-bg-module-platform)',
          cursor: 'pointer',
          transition: 'background 120ms ease',
        }}
      >
        <span
          aria-hidden
          style={{
            position: 'absolute',
            top: 2,
            left: 2,
            width: 16,
            height: 16,
            borderRadius: '50%',
            background: keepAwake ? 'var(--dsw-alias-brand-primary-invert)' : 'var(--dsw-alias-label-secondary)',
            transform: keepAwake ? 'translateX(16px)' : 'none',
            transition: 'transform 120ms ease, background 120ms ease',
          }}
        />
      </button>
    </div>
  )
}

/**
 * Register the stay-awake row in General Settings.
 * @param ctx - browser context carrying `slots`, `locale` and `settingsScope`.
 * @param platform - Electron Host platform, which picks the copy.
 */
export function registerStayAwakeSetting(ctx: ClientContext, platform: DesktopClientPlatform): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-plugin-desktop: settings dictionaries')
  const scope = ctx.settingsScope.bind<KeepAwakeSection>({ namespace: DESKTOP_SETTINGS_SECTION })

  // The switch shows the person's choice at once; the settings scope publishes
  // a write only when the Host has answered, and then has the last word.
  let shown = scope.getSnapshot().value?.keepAwake ?? KEEP_AWAKE_DEFAULT
  const listeners = new Set<() => void>()
  const show = (next: boolean): void => {
    if (next === shown) return
    shown = next
    for (const listener of [...listeners]) listener()
  }
  const keepAwake: Observable<boolean> = {
    getSnapshot: () => shown,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  ctx.effect(
    () => scope.subscribe(() => { show(scope.getSnapshot().value?.keepAwake ?? KEEP_AWAKE_DEFAULT) }),
    'dsh-plugin-desktop: stay-awake setting follows the Host',
  )

  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'desktop-stay-awake',
    order: 45,
    locale: NS,
    inject: (): StayAwakeRowInjected => ({
      hooks: { keepAwake },
      machine: platform === 'darwin' ? 'mac' : 'other',
      setKeepAwake: (next) => {
        show(next)
        // A refused write changes nothing on the Host, so the switch returns to what is stored.
        void scope.set('keepAwake', next).then(() => {
          show(scope.getSnapshot().value?.keepAwake ?? KEEP_AWAKE_DEFAULT)
        })
      },
    }),
  }, StayAwakeRow))
}
