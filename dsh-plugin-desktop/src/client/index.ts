import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type convergence only: locale/theme declarations expose settings slot rows.
// The desktop client registers one row (stay awake) and no settings surface.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import { applyAdvancedShell } from './advanced-shell.ts'
import { startRendererBootReporter } from './boot-health.ts'
import { installDesktopDirectoryPickerBridge } from './directory-picker.ts'
import { installDockBadge } from './dock-badge.ts'
import { parseDesktopClientEnvironment } from './environment.ts'
import { installSessionRestore } from './session-restore.ts'
import { registerStayAwakeSetting } from './stay-awake-setting.tsx'
import { installWorkspaceFolderDrop } from './workspace-folder-drop.ts'

export { applyAdvancedShell } from './advanced-shell.ts'
export {
  RENDERER_BOOT_REPORT_PATH,
  rendererBootReport,
  sendRendererBootReport,
  startRendererBootReporter,
} from './boot-health.ts'
export type { RendererBootLoader, RendererBootReport } from './boot-health.ts'
export { parseDesktopClientEnvironment } from './environment.ts'
export type { DesktopClientEnvironment, DesktopClientMode, DesktopClientPlatform } from './environment.ts'

/** Services required by advanced presentation. */
export const inject = [
  'slots',
  'sessions',
  'theme',
  'workspaces',
]

/** Register desktop-owned client surfaces for the current BrowserWindow mode. @param ctx - browser Cordis context. */
export function apply(ctx: ClientContext): void {
  const environment = parseDesktopClientEnvironment(window.location.search)
  if (!environment) return
  ctx.effect(
    () => startRendererBootReporter(ctx.loader),
    'dsh-plugin-desktop: renderer boot health report',
  )
  ctx.effect(
    () => installSessionRestore(ctx),
    'dsh-plugin-desktop: session restore across mode restarts',
  )
  ctx.effect(
    () => installWorkspaceFolderDrop({
      create: input => ctx.workspaces.create(input),
      startSession: workspaceId => { ctx.workspaces.startSession(workspaceId) },
    }),
    'dsh-plugin-desktop: workspace folder drop',
  )
  // The Dock is a Mac's. The Askbar window runs this same client with its own
  // record of which finished chats were opened, so one window reports.
  if (environment.platform === 'darwin' && environment.mode !== 'askbar') {
    ctx.effect(
      () => installDockBadge(ctx),
      'dsh-plugin-desktop: Dock badge of chats needing the person',
    )
  }
  // The Settings services are optional here: a composition without them
  // simply has no row, and stay awake keeps its stored value.
  ctx.inject(['locale', 'settingsScope'], (settingsCtx) => {
    registerStayAwakeSetting(settingsCtx, environment.platform)
  })
  if (environment.platform === 'win32') {
    ctx.effect(
      () => installDesktopDirectoryPickerBridge(),
      'dsh-plugin-desktop: native directory picker bridge',
    )
  }
  if (environment.mode === 'advanced') applyAdvancedShell(ctx, environment)
}
