import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopShellSpec } from '../src/runtime.ts'
import { desktopProductVersion } from '../src/electron-runtime.ts'

const terminal = vi.hoisted(() => ({ open: vi.fn() }))
const diagnostics = vi.hoisted(() => ({ export: vi.fn() }))
const updater = vi.hoisted(() => ({
  download: vi.fn(),
  filename: vi.fn(),
  pending: vi.fn(),
  record: vi.fn(),
  resolve: vi.fn(),
}))
const childProcess = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  const listeners = new Map<string, Listener[]>()
  const child = {
    once: vi.fn((event: string, listener: Listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return child
    }),
    off: vi.fn((event: string, listener: Listener) => {
      listeners.set(event, (listeners.get(event) ?? []).filter(candidate => candidate !== listener))
      return child
    }),
    unref: vi.fn(),
  }
  return {
    child,
    emit(event: string, ...args: unknown[]) {
      const current = [...(listeners.get(event) ?? [])]
      listeners.delete(event)
      for (const listener of current) listener(...args)
    },
    reset() { listeners.clear() },
    spawn: vi.fn(() => child),
  }
})

vi.mock('../src/desktop-terminal.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/desktop-terminal.ts')>(),
  openDesktopTerminal: terminal.open,
}))

vi.mock('../src/diagnostic-export.ts', () => ({
  exportDesktopDiagnostics: diagnostics.export,
}))

vi.mock('../src/update-download.ts', async (importOriginal) => ({
  UpdateDownloadError: (await importOriginal<typeof import('../src/update-download.ts')>()).UpdateDownloadError,
  desktopUpdateFilename: updater.filename,
  downloadDesktopUpdate: updater.download,
  pendingDesktopUpdateArtifact: updater.pending,
  recordDesktopUpdateArtifact: updater.record,
  resolveDesktopUpdateArtifact: updater.resolve,
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: childProcess.spawn,
}))

const electron = vi.hoisted(() => {
  const browserWindowOptions: unknown[] = []
  // The frameless Askbar window is tracked apart from the app windows so the
  // app-window assertions keep their indices.
  const askbarWindowOptions: unknown[] = []
  const askbarWindows: BrowserWindow[] = []
  const browserWindowThemeSources: string[] = []
  const browserWindows: BrowserWindow[] = []
  const browserWindowOn = vi.fn()
  const browserWindowOff = vi.fn()
  const loadURL = vi.fn(async (_url: string) => {})
  const menuTemplates: unknown[][] = []
  // The macOS menu bar is tracked apart from the tray menus so the tray
  // assertions keep their indices.
  const applicationMenuTemplates: unknown[][] = []
  const notifications: Notification[] = []
  let zoomLevel = 0
  const dialog = {
    showErrorBox: vi.fn(),
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined as string | undefined })),
    showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
  }
  const appIcon = {
    isEmpty: vi.fn(() => false),
    setTemplateImage: vi.fn(),
  }
  const templateIcon = {
    isEmpty: vi.fn(() => false),
    setTemplateImage: vi.fn(),
  }
  const blueIcon = {
    isEmpty: vi.fn(() => false),
    setTemplateImage: vi.fn(),
  }
  const webContents = {
    getZoomLevel: vi.fn(() => zoomLevel),
    on: vi.fn(),
    off: vi.fn(),
    setZoomLevel: vi.fn((level: number) => { zoomLevel = level }),
    setWindowOpenHandler: vi.fn(),
    send: vi.fn(),
  }
  const ipcMain = { on: vi.fn(), off: vi.fn() }
  const nativeTheme = { themeSource: 'system' }

  class BrowserWindow {
    static readonly getFocusedWindow = vi.fn((): BrowserWindow | null => null)
    readonly webContents = webContents
    accessibleTitle = ''

    constructor(options: unknown) {
      if ((options as { frame?: boolean }).frame === false) {
        askbarWindowOptions.push(options)
        askbarWindows.push(this)
      } else {
        browserWindowOptions.push(options)
        browserWindowThemeSources.push(nativeTheme.themeSource)
        browserWindows.push(this)
      }
    }

    readonly isDestroyed = vi.fn(() => false)
    readonly isMinimized = vi.fn(() => false)
    readonly restore = vi.fn()
    readonly show = vi.fn(() => { this.visible = true })
    readonly showInactive = vi.fn(() => { this.visible = true })
    readonly focus = vi.fn()
    readonly on = browserWindowOn
    readonly off = browserWindowOff
    readonly once = vi.fn()
    readonly destroy = vi.fn()
    readonly loadURL = loadURL
    readonly removeMenu = vi.fn()
    readonly setBackgroundMaterial = vi.fn()

    // Geometry state exercised by the collapse/expand transform.
    bounds = { x: 100, y: 80, width: 1280, height: 840 }
    normalBounds = { x: 100, y: 80, width: 1280, height: 840 }
    maximized = false
    fullScreen = false
    minimumSize = { width: 0, height: 0 }
    alwaysOnTop = false
    readonly getBounds = vi.fn(() => ({ ...this.bounds }))
    readonly getNormalBounds = vi.fn(() => ({ ...this.normalBounds }))
    readonly setBounds = vi.fn((bounds: { x: number, y: number, width: number, height: number }) => {
      this.bounds = { ...bounds }
      this.normalBounds = { ...bounds }
    })
    readonly isMaximized = vi.fn(() => this.maximized)
    readonly maximize = vi.fn(() => { this.maximized = true })
    readonly unmaximize = vi.fn(() => { this.maximized = false })
    readonly isFullScreen = vi.fn(() => this.fullScreen)
    readonly setFullScreen = vi.fn((flag: boolean) => { this.fullScreen = flag })
    readonly setMinimumSize = vi.fn((width: number, height: number) => { this.minimumSize = { width, height } })
    readonly setAlwaysOnTop = vi.fn((flag: boolean) => { this.alwaysOnTop = flag })
    visible = false
    readonly isVisible = vi.fn(() => this.visible)
    readonly hide = vi.fn(() => { this.visible = false })
    readonly setVisibleOnAllWorkspaces = vi.fn()
    readonly setIgnoreMouseEvents = vi.fn()
    readonly getPosition = vi.fn(() => [this.bounds.x, this.bounds.y])
    readonly setPosition = vi.fn((x: number, y: number) => { this.bounds = { ...this.bounds, x, y } })
  }

  const display = { workArea: { x: 0, y: 25, width: 1728, height: 1055 } }
  const screen = {
    getPrimaryDisplay: vi.fn(() => display),
    getDisplayMatching: vi.fn(() => display),
    getDisplayNearestPoint: vi.fn(() => display),
    getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
    on: vi.fn(),
    off: vi.fn(),
  }

  class Tray {
    readonly image: unknown
    readonly setToolTip = vi.fn()
    readonly setContextMenu = vi.fn()
    readonly on = vi.fn()
    readonly off = vi.fn()
    readonly destroy = vi.fn()

    constructor(image: unknown) {
      this.image = image
      trays.push(this)
    }
  }

  class Notification {
    static readonly isSupported = vi.fn(() => true)
    readonly once = vi.fn()
    readonly show = vi.fn()

    constructor(readonly options: unknown) {
      notifications.push(this)
    }
  }

  const trays: Tray[] = []
  const createFromPath = vi.fn((path: string) => {
    if (path.endsWith('app-icon.png')) return appIcon
    if (path.endsWith('tray-iconTemplate.png')) return templateIcon
    if (path.endsWith('tray-icon-blue.png')) return blueIcon
    throw new Error(`unexpected image path ${path}`)
  })

  return {
    app: {
      dock: { setIcon: vi.fn(), setBadge: vi.fn() },
      focus: vi.fn(),
      hide: vi.fn(),
      quit: vi.fn(),
      show: vi.fn(),
      getLocale: vi.fn(() => 'en-US'),
      getPath: vi.fn((name: string): string => {
        if (name === 'crashDumps') return '/tmp/dsh-desktop-user-data/Crashpad'
        if (name === 'downloads') return '/tmp/Downloads'
        return '/tmp/dsh-desktop-user-data'
      }),
      getVersion: vi.fn(() => '43.8.7'),
      isPackaged: false,
      on: vi.fn(),
      off: vi.fn(),
    },
    appIcon,
    blueIcon,
    BrowserWindow,
    browserWindowOptions,
    ipcMain,
    askbarWindowOptions,
    askbarWindows,
    browserWindowThemeSources,
    browserWindows,
    browserWindowOff,
    browserWindowOn,
    loadURL,
    dialog,
    Menu: {
      buildFromTemplate: vi.fn((template: unknown[]) => {
        if ((template[0] as { role?: string } | undefined)?.role === 'appMenu') applicationMenuTemplates.push(template)
        else menuTemplates.push(template)
        return {}
      }),
      setApplicationMenu: vi.fn(),
    },
    menuTemplates,
    applicationMenuTemplates,
    nativeImage: { createFromPath },
    nativeTheme,
    net: { fetch: vi.fn() },
    Notification,
    notifications,
    powerSaveBlocker: {
      start: vi.fn((_type: string) => 7),
      stop: vi.fn((_id: number) => true),
    },
    resetZoomLevel: () => { zoomLevel = 0 },
    screen,
    display,
    shell: {
      openExternal: vi.fn(async () => {}),
      openPath: vi.fn(async () => ''),
      showItemInFolder: vi.fn(),
    },
    templateIcon,
    Tray,
    trays,
    webContents,
  }
})

vi.mock('electron', () => ({
  app: electron.app,
  BrowserWindow: electron.BrowserWindow,
  dialog: electron.dialog,
  ipcMain: electron.ipcMain,
  Menu: electron.Menu,
  nativeImage: electron.nativeImage,
  nativeTheme: electron.nativeTheme,
  net: electron.net,
  Notification: electron.Notification,
  powerSaveBlocker: electron.powerSaveBlocker,
  screen: electron.screen,
  shell: electron.shell,
  Tray: electron.Tray,
}))

const spec: DesktopShellSpec = {
  mode: 'compatibility',
  width: 1280,
  height: 840,
  minWidth: 900,
  minHeight: 640,
  url: 'http://127.0.0.1:43120/',
  askbarUrl: 'http://127.0.0.1:43120/?dsh-desktop-mode=askbar',
  productName: 'DSH Desktop',
  windowTitle: 'DeepSeek Harness Desktop',
  iconPath: '/tmp/app-icon.png',
  trayIcons: {
    templatePath: '/tmp/tray-iconTemplate.png',
    bluePath: '/tmp/tray-icon-blue.png',
  },
  readLocalePreference: vi.fn(() => undefined),
  readThemeSource: vi.fn(() => 'system' as const),
  requestQuit: () => {},
  requestModeChange: vi.fn(async () => {}),
  readShellMode: () => 'compatibility',
  readAskbarSide: () => 'right' as const,
  requestAskbarSide: vi.fn(async () => {}),
  readAskbarPosition: () => undefined,
  requestAskbarPosition: vi.fn(async () => {}),
}

describe('Electron compatibility runtime', () => {
  beforeEach(() => {
    electron.app.isPackaged = false
    electron.browserWindowOptions.length = 0
    electron.askbarWindowOptions.length = 0
    electron.askbarWindows.length = 0
    electron.browserWindowThemeSources.length = 0
    electron.browserWindows.length = 0
    electron.trays.length = 0
    electron.menuTemplates.length = 0
    electron.applicationMenuTemplates.length = 0
    electron.notifications.length = 0
    childProcess.reset()
    vi.clearAllMocks()
    updater.download.mockReset()
    updater.filename.mockReset()
    updater.filename.mockImplementation((platform: string, version: string) => (
      `DSH-Desktop-${version}-${platform === 'darwin' ? 'mac.dmg' : 'windows.exe'}`
    ))
    updater.pending.mockReset()
    updater.pending.mockResolvedValue(undefined)
    updater.record.mockReset()
    updater.record.mockResolvedValue(undefined)
    updater.resolve.mockReset()
    updater.resolve.mockResolvedValue(undefined)
    diagnostics.export.mockReset()
    electron.loadURL.mockReset()
    electron.loadURL.mockResolvedValue(undefined)
    electron.dialog.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false })
    electron.dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
    electron.dialog.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined })
    electron.shell.openPath.mockResolvedValue('')
    electron.nativeTheme.themeSource = 'system'
    electron.resetZoomLevel()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('mounts Powell hidden at the bottom of the screen and runs the collapse/expand transform', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    vi.useFakeTimers()
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const { ASKBAR_TRANSFORM_MS } = await import('../src/dock-geometry.ts')
    const { POWELL_HEIGHT, POWELL_WIDTH } = await import('../src/powell-window.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)
    await runtime.mountScheduled()

    // Powell mounts beside the main window: a frameless, transparent,
    // floating box at the bottom centre of the screen, loading the floating
    // window's renderer URL, and letting clicks through until the owl is hit.
    expect(electron.askbarWindows).toHaveLength(1)
    const owl = electron.askbarWindows[0]!
    expect(electron.askbarWindowOptions[0]).toEqual(expect.objectContaining({
      frame: false, transparent: true, alwaysOnTop: true, width: POWELL_WIDTH, height: POWELL_HEIGHT, show: false,
    }))
    expect(owl.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating')
    expect(owl.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    expect(owl.setIgnoreMouseEvents).toHaveBeenCalledWith(true, { forward: true })
    const workArea = electron.screen.getPrimaryDisplay().workArea
    expect(owl.getBounds()).toEqual({
      x: Math.round(workArea.x + (workArea.width - POWELL_WIDTH) / 2),
      y: workArea.y + workArea.height - POWELL_HEIGHT - 8,
      width: POWELL_WIDTH,
      height: POWELL_HEIGHT,
    })
    expect(owl.loadURL).toHaveBeenCalledWith(spec.askbarUrl)

    // The page loading does not show Powell: it stays hidden until a collapse.
    const readyToShow = owl.once.mock.calls.find(([event]) => event === 'ready-to-show')?.[1] as (() => void) | undefined
    expect(readyToShow).toBeDefined()
    readyToShow!()
    expect(owl.showInactive).not.toHaveBeenCalled()
    const trayLabels = (): string[] => (electron.menuTemplates.at(-1) as Array<{ label?: string }>).map(item => item.label ?? '')
    expect(trayLabels()).toContain('Show Powell')
    expect(trayLabels()).not.toContain('Open IDEalize')

    // Collapse: Powell shows without taking activation, the main window glides
    // to the owl and hides on the transform timer with its frame remembered.
    const main = electron.browserWindows[0]!
    main.visible = true
    const frame = main.getBounds()
    runtime.collapseToBar()
    expect(owl.showInactive).toHaveBeenCalledOnce()
    expect(trayLabels()).toContain('Open IDEalize')
    vi.advanceTimersByTime(ASKBAR_TRANSFORM_MS)
    expect(main.hide).toHaveBeenCalled()
    expect(main.getBounds()).toEqual(frame)
    expect(electron.app.hide).toHaveBeenCalledOnce()
    // The app hides to hand activation on, then unhides at once: only Powell
    // comes back, because the main window is already hidden.
    vi.runOnlyPendingTimers()
    expect(electron.app.show).toHaveBeenCalledOnce()
    expect(owl.showInactive).toHaveBeenCalledTimes(2)

    // Toggle takes activation back, expands onto the remembered frame and hides Powell.
    runtime.toggleAskbarTransform()
    expect(electron.app.focus).toHaveBeenCalledWith({ steal: true })
    expect(main.show).toHaveBeenCalled()
    expect(owl.hide).toHaveBeenCalledOnce()
    expect(trayLabels()).toContain('Show Powell')
    expect(spec.requestModeChange).not.toHaveBeenCalled()

    await release()
    expect(owl.destroy).toHaveBeenCalled()
  })

  it('defers a collapse-time show until Powell\'s page is ready', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)
    await runtime.mountScheduled()
    const owl = electron.askbarWindows[0]!
    const main = electron.browserWindows[0]!
    main.visible = true

    runtime.collapseToBar()
    expect(owl.showInactive).not.toHaveBeenCalled()
    const readyToShow = owl.once.mock.calls.find(([event]) => event === 'ready-to-show')?.[1] as () => void
    readyToShow()
    // Shown once its frame is applied (a microtask later).
    await Promise.resolve()
    await Promise.resolve()
    expect(owl.showInactive).toHaveBeenCalledOnce()

    await release()
  })

  it('brings Powell up while the main window is minimised and puts it away on restore', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)
    await runtime.mountScheduled()
    const owl = electron.askbarWindows[0]!
    const main = electron.browserWindows[0]!
    const readyToShow = owl.once.mock.calls.find(([event]) => event === 'ready-to-show')?.[1] as () => void
    readyToShow()
    const handler = (event: string) => main.on.mock.calls.find(([name]) => name === event)?.[1] as () => void
    handler('minimize')()
    expect(owl.showInactive).toHaveBeenCalledOnce()
    handler('restore')()
    expect(owl.hide).toHaveBeenCalledOnce()

    await release()
  })

  it('brings Powell up for a global key and hands it the command', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)
    await runtime.mountScheduled()
    const owl = electron.askbarWindows[0]!
    const readyToShow = owl.once.mock.calls.find(([event]) => event === 'ready-to-show')?.[1] as () => void
    readyToShow()
    const main = electron.browserWindows[0]!
    main.visible = true

    runtime.powellCommand('listen')
    expect(owl.showInactive).toHaveBeenCalled()
    expect(electron.webContents.send).toHaveBeenCalledWith('powell:command', 'listen')
    // Powell's renderer messages are wired, and unwired on release.
    expect(electron.ipcMain.on).toHaveBeenCalledWith('powell:hit', expect.any(Function))
    await release()
    expect(electron.ipcMain.off).toHaveBeenCalledWith('powell:hit', expect.any(Function))
  })

  it('opens a second window from File > New Window and the tray, and carries it through a collapse', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)
    await runtime.mountScheduled()

    type Item = { label?: string, role?: string, accelerator?: string, click?: () => void, submenu?: Item[] }
    expect(electron.Menu.setApplicationMenu).toHaveBeenCalledOnce()
    const fileMenu = (electron.applicationMenuTemplates[0] as Item[]).find(candidate => candidate.label === 'File')
    expect(fileMenu?.submenu).toEqual([
      expect.objectContaining({ label: 'New Window', accelerator: 'CmdOrCtrl+N' }),
      { type: 'separator' },
      { role: 'close' },
    ])
    expect((electron.menuTemplates[0] as Item[]).map(candidate => candidate.label)).toContain('New Window')

    const first = electron.browserWindows[0]!
    first.visible = true
    fileMenu?.submenu?.[0]?.click?.()
    expect(electron.browserWindows).toHaveLength(2)
    const second = electron.browserWindows[1]!
    // Stepped off the window in front, on the same harness page.
    expect(second.setBounds).toHaveBeenCalledWith({ x: 128, y: 108, width: 1280, height: 840 })
    expect(electron.loadURL).toHaveBeenLastCalledWith(spec.url)
    const secondOnce = second.once.mock.calls as Array<[string, () => void]>
    secondOnce.find(([event]) => event === 'ready-to-show')?.[1]()
    expect(second.isVisible()).toBe(true)

    // A collapse takes the second window with the first; the expand returns it.
    runtime.collapseToBar()
    expect(second.hide).toHaveBeenCalledOnce()
    runtime.expandFromBar()
    expect(second.showInactive).toHaveBeenCalledOnce()

    // A closed window is forgotten: the next collapse leaves it alone. Its
    // webContents is destroyed by then, so the handler must not reach for it.
    const released = electron.webContents.off.mock.calls.length
    secondOnce.find(([event]) => event === 'closed')?.[1]()
    expect(electron.webContents.off.mock.calls).toHaveLength(released)
    runtime.collapseToBar()
    expect(second.hide).toHaveBeenCalledOnce()
    await release()
  })

  it('cycles the tray mode between compatibility and advanced only', async () => {
    const { nextDesktopShellMode } = await import('../src/electron-runtime.ts')
    expect(nextDesktopShellMode('compatibility')).toBe('advanced')
    expect(nextDesktopShellMode('advanced')).toBe('compatibility')
  })

  it('uses the native macOS frame, Dock icon, and template tray image', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)

    expect(electron.browserWindowOptions).toHaveLength(0)
    await runtime.mountScheduled()

    expect(electron.browserWindowOptions).toHaveLength(1)
    const options = electron.browserWindowOptions[0]
    expect(options).toEqual(expect.objectContaining({
      title: '',
      width: 1280,
      height: 840,
      show: false,
      webPreferences: {
        preload: expect.stringMatching(/preload\.cjs$/),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        plugins: true,
      },
    }))
    expect(options).not.toHaveProperty('autoHideMenuBar')
    for (const option of [
      'frame',
      'titleBarStyle',
      'titleBarOverlay',
      'trafficLightPosition',
      'transparent',
      'vibrancy',
      'visualEffectState',
      'backgroundMaterial',
      'roundedCorners',
      'thickFrame',
    ]) {
      expect(options).not.toHaveProperty(option)
    }
    expect(electron.browserWindows[0]?.accessibleTitle).toBe('DeepSeek Harness Desktop')
    expect(spec.readThemeSource).not.toHaveBeenCalled()
    expect(electron.nativeTheme.themeSource).toBe('system')
    expect(electron.browserWindows[0]?.removeMenu).not.toHaveBeenCalled()
    expect(electron.app.dock.setIcon).toHaveBeenCalledWith(electron.appIcon)
    expect(electron.templateIcon.setTemplateImage).toHaveBeenCalledWith(true)
    expect(electron.trays[0]?.image).toBe(electron.templateIcon)
    expect(electron.menuTemplates[0]).toEqual(expect.arrayContaining([
      expect.objectContaining({
        label: 'Window Mode',
        submenu: expect.arrayContaining([
          expect.objectContaining({ label: 'Advanced', type: 'radio', enabled: true }),
        ]),
      }),
    ]))

    const titleListener = electron.browserWindowOn.mock.calls.find(([event]) => event === 'page-title-updated')?.[1]
    expect(titleListener).toEqual(expect.any(Function))
    const titleEvent = { preventDefault: vi.fn() }
    titleListener(titleEvent)
    expect(titleEvent.preventDefault).toHaveBeenCalledOnce()

    await release()
    expect(electron.browserWindowOff).toHaveBeenCalledWith('page-title-updated', titleListener)
    expect(electron.trays[0]?.off).toHaveBeenCalledWith('click', expect.any(Function))
  })

  it('shows the count of chats needing the person on the Dock icon, on a Mac only', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const mac = new ElectronDesktopRuntime(async () => {})
    mac.setDockBadge(4)
    mac.setDockBadge(0)
    expect(electron.app.dock.setBadge.mock.calls).toEqual([['4'], ['']])

    electron.app.dock.setBadge.mockClear()
    for (const platform of ['win32', 'linux'] as const) {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
      new ElectronDesktopRuntime(async () => {}).setDockBadge(4)
    }
    expect(electron.app.dock.setBadge).not.toHaveBeenCalled()
  })

  it('holds one power-save blocker for stay awake and releases it on request or at quit', async () => {
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})

    runtime.setStayAwake(false)
    expect(electron.powerSaveBlocker.stop).not.toHaveBeenCalled()

    runtime.setStayAwake(true)
    runtime.setStayAwake(true)
    expect(electron.powerSaveBlocker.start).toHaveBeenCalledOnce()
    expect(electron.powerSaveBlocker.start).toHaveBeenCalledWith('prevent-app-suspension')

    runtime.setStayAwake(false)
    runtime.setStayAwake(false)
    expect(electron.powerSaveBlocker.stop).toHaveBeenCalledOnce()
    expect(electron.powerSaveBlocker.stop).toHaveBeenCalledWith(7)

    runtime.setStayAwake(true)
    runtime.prepareToQuit()
    expect(electron.powerSaveBlocker.start).toHaveBeenCalledTimes(2)
    expect(electron.powerSaveBlocker.stop).toHaveBeenCalledTimes(2)
  })

  it('uses the Windows caption, hidden menu bar, removed menu, and fixed blue tray image', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)

    await runtime.mountScheduled()

    expect(electron.browserWindowOptions[0]).toEqual(expect.objectContaining({
      title: 'DeepSeek Harness Desktop',
      autoHideMenuBar: true,
    }))
    expect(electron.browserWindows[0]?.accessibleTitle).toBe('DeepSeek Harness Desktop')
    expect(electron.browserWindows[0]?.removeMenu).toHaveBeenCalledOnce()
    expect(electron.app.dock.setIcon).not.toHaveBeenCalled()
    expect(electron.trays[0]?.image).toBe(electron.blueIcon)
    expect(electron.templateIcon.setTemplateImage).not.toHaveBeenCalled()

    await release()
    expect(electron.trays[0]?.off).toHaveBeenCalledWith('click', expect.any(Function))
  })

  it('selects the restricted Linux platform adapter once for native capabilities', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    electron.app.isPackaged = true
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)

    await runtime.mountScheduled()

    expect(runtime.platform).toBe('linux')
    expect(runtime.updates.canDownload).toBe(false)
    await expect(runtime.pickDirectory()).rejects.toThrow('native workspace picker is unavailable on linux')
    expect(electron.app.dock.setIcon).not.toHaveBeenCalled()
    expect(electron.browserWindows[0]?.removeMenu).not.toHaveBeenCalled()
    expect(electron.menuTemplates[0]).toEqual(expect.arrayContaining([
      expect.objectContaining({
        label: 'Window Mode',
        submenu: expect.arrayContaining([
          expect.objectContaining({ label: 'Advanced', type: 'radio', enabled: false }),
        ]),
      }),
    ]))

    await release()
  })

  it('opens one parented Windows folder chooser and returns its selected path', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    electron.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['C:\\Work'] })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)
    await runtime.mountScheduled()

    await expect(runtime.pickDirectory()).resolves.toBe('C:\\Work')
    expect(electron.dialog.showOpenDialog).toHaveBeenCalledWith(
      electron.browserWindows[0],
      {
        title: 'Select Workspace Directory',
        properties: ['openDirectory', 'dontAddToRecent'],
      },
    )

    await release()
  })

  it('blocks unsupported workspace volumes without returning a risky path', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const query = vi.fn(() => ({ root: 'E:\\', fileSystem: 'EXFAT', driveType: 2 }))
    const logger = { error: vi.fn(), errorCause: vi.fn() }
    const runtime = new ElectronDesktopRuntime(async () => {}, undefined, logger, query)

    await expect(runtime.validateDirectory('E:\\repo')).resolves.toBe(false)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      defaultId: 0,
      cancelId: 0,
      message: expect.stringContaining('EXFAT'),
    }))
    expect(logger.error).toHaveBeenCalledWith('dsh-plugin-desktop: workspace volume decision=blocked path=E:\\repo')
  })

  it('requires explicit confirmation for a removable NTFS workspace', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    electron.dialog.showMessageBox.mockResolvedValue({ response: 1, checkboxChecked: false })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const query = vi.fn(() => ({ root: 'E:\\', fileSystem: 'NTFS', driveType: 2 }))
    const logger = { error: vi.fn(), errorCause: vi.fn() }
    const runtime = new ElectronDesktopRuntime(async () => {}, undefined, logger, query)

    await expect(runtime.validateDirectory('E:\\repo')).resolves.toBe(false)
    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      defaultId: 1,
      cancelId: 1,
      buttons: ['Use This Folder', 'Choose Another Folder'],
    }))
    expect(logger.error).toHaveBeenCalledWith('dsh-plugin-desktop: workspace volume decision=cancelled path=E:\\repo')

    electron.dialog.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false })
    await expect(runtime.validateDirectory('E:\\repo')).resolves.toBe(true)
    expect(logger.error).toHaveBeenCalledWith('dsh-plugin-desktop: workspace volume decision=confirmed path=E:\\repo')
  })

  it('logs renderer crashes with the Windows exception code', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const logger = { error: vi.fn(), errorCause: vi.fn() }
    const runtime = new ElectronDesktopRuntime(async () => {}, undefined, logger)
    const release = runtime.schedule(spec)
    await runtime.mountScheduled()

    const gone = electron.browserWindows[0]?.webContents.on.mock.calls
      .find(([event]) => event === 'render-process-gone')?.[1]
    expect(gone).toEqual(expect.any(Function))
    gone({}, { reason: 'crashed', exitCode: -1073741819 })

    expect(logger.error).toHaveBeenCalledWith(
      'dsh-plugin-desktop: renderer process gone (reason: crashed, exitCode: -1073741819 / 0xc0000005)',
    )
    await release()
  })

  it('turns a pre-health renderer crash into one handled startup failure', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const onRendererBoot = vi.fn(() => true)
    const logger = { error: vi.fn(), errorCause: vi.fn() }
    const runtime = new ElectronDesktopRuntime(async () => {}, onRendererBoot, logger)
    const release = runtime.schedule(spec)
    runtime.beginRendererBootMonitoring()
    await runtime.mountScheduled()

    const gone = electron.browserWindows[0]?.webContents.on.mock.calls
      .find(([event]) => event === 'render-process-gone')?.[1]
    expect(gone).toEqual(expect.any(Function))
    gone({}, { reason: 'crashed', exitCode: -1073741819 })
    runtime.reportRendererBoot({ status: 'healthy' })

    expect(runtime.rendererBootFailureReason).toBe('renderer-failed')
    expect(onRendererBoot).toHaveBeenCalledOnce()
    expect(onRendererBoot).toHaveBeenCalledWith({
      status: 'failed',
      plugins: [],
      error: 'renderer process gone (reason: crashed, exitCode: -1073741819 / 0xc0000005)',
    })
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
    await release()
  })

  it('reports only a main-frame load failure while boot health is pending', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const onRendererBoot = vi.fn(() => true)
    const runtime = new ElectronDesktopRuntime(async () => {}, onRendererBoot)
    const release = runtime.schedule(spec)
    runtime.beginRendererBootMonitoring()
    await runtime.mountScheduled()

    const failed = electron.browserWindows[0]?.webContents.on.mock.calls
      .find(([event]) => event === 'did-fail-load')?.[1]
    expect(failed).toEqual(expect.any(Function))
    failed({}, -105, 'NAME_NOT_RESOLVED', 'http://127.0.0.1/subresource', false)
    expect(onRendererBoot).not.toHaveBeenCalled()
    failed({}, -102, 'CONNECTION_REFUSED', spec.url, true)

    expect(runtime.rendererBootFailureReason).toBe('renderer-failed')
    expect(onRendererBoot).toHaveBeenCalledWith({
      status: 'failed',
      plugins: [],
      error: 'renderer main frame failed to load (-102: CONNECTION_REFUSED)',
    })
    await release()
  })

  it('enforces the renderer boot deadline in the main process', async () => {
    vi.useFakeTimers()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime, RENDERER_BOOT_TIMEOUT_MS } = await import('../src/electron-runtime.ts')
    const onRendererBoot = vi.fn(() => true)
    const runtime = new ElectronDesktopRuntime(async () => {}, onRendererBoot)
    const release = runtime.schedule(spec)
    runtime.beginRendererBootMonitoring()
    await runtime.mountScheduled()

    await vi.advanceTimersByTimeAsync(RENDERER_BOOT_TIMEOUT_MS)

    expect(runtime.rendererBootFailureReason).toBe('renderer-timeout')
    expect(onRendererBoot).toHaveBeenCalledWith({
      status: 'failed',
      plugins: [],
      error: `The Renderer did not report boot health within ${String(RENDERER_BOOT_TIMEOUT_MS)}ms.`,
    })
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
    await release()
  })

  it('does not reinterpret a renderer crash after healthy boot as install failure', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const onRendererBoot = vi.fn()
    const runtime = new ElectronDesktopRuntime(async () => {}, onRendererBoot)
    const release = runtime.schedule(spec)
    runtime.beginRendererBootMonitoring()
    await runtime.mountScheduled()
    runtime.reportRendererBoot({ status: 'healthy' })

    const gone = electron.browserWindows[0]?.webContents.on.mock.calls
      .find(([event]) => event === 'render-process-gone')?.[1]
    gone({}, { reason: 'crashed', exitCode: 9 })

    expect(onRendererBoot).toHaveBeenCalledOnce()
    expect(onRendererBoot).toHaveBeenCalledWith({ status: 'healthy' })
    expect(runtime.rendererBootFailureReason).toBeUndefined()
    await release()
  })

  it('starts from the saved locale and rebuilds native tray commands when it changes', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const readLocalePreference = vi.fn(() => 'zh' as const)
    const release = runtime.schedule({ ...spec, readLocalePreference })

    await runtime.mountScheduled()
    expect(readLocalePreference).toHaveBeenCalledOnce()
    expect(runtime.locale).toBe('zh')
    expect((electron.menuTemplates.at(-1) as Array<{ label?: string }>).map(item => item.label))
      .toEqual(expect.arrayContaining([
        '打开 DSH Desktop',
        '窗口模式',
        '退出',
      ]))

    runtime.setLocalePreference('en')
    expect(runtime.locale).toBe('en')
    expect((electron.menuTemplates.at(-1) as Array<{ label?: string }>).map(item => item.label))
      .toEqual(expect.arrayContaining([
        'Open DSH Desktop',
        'Window Mode',
        'Quit',
      ]))

    electron.app.getLocale.mockReturnValueOnce('zh-CN')
    runtime.setLocalePreference(undefined)
    expect(runtime.locale).toBe('zh')
    expect((electron.menuTemplates.at(-1) as Array<{ label?: string }>).map(item => item.label))
      .toEqual(expect.arrayContaining([
        '打开 DSH Desktop',
        '窗口模式',
        '退出',
      ]))

    await release()
  })

  it('handles desktop zoom shortcuts without relying on the native menu', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)

    await runtime.mountScheduled()

    const zoomListener = electron.webContents.on.mock.calls
      .find(([event]) => event === 'before-input-event')?.[1]
    expect(zoomListener).toEqual(expect.any(Function))

    const zoomIn = { preventDefault: vi.fn() }
    zoomListener(zoomIn, { type: 'keyDown', control: true, key: '=' })
    expect(zoomIn.preventDefault).toHaveBeenCalledOnce()
    expect(electron.webContents.setZoomLevel).toHaveBeenLastCalledWith(1)

    const zoomInRelease = { preventDefault: vi.fn() }
    zoomListener(zoomInRelease, { type: 'keyUp', control: true, key: '=' })
    expect(zoomInRelease.preventDefault).not.toHaveBeenCalled()
    expect(electron.webContents.setZoomLevel).toHaveBeenCalledTimes(1)

    const zoomOut = { preventDefault: vi.fn() }
    zoomListener(zoomOut, { type: 'keyDown', control: true, key: '-' })
    expect(zoomOut.preventDefault).toHaveBeenCalledOnce()
    expect(electron.webContents.setZoomLevel).toHaveBeenLastCalledWith(0)

    const zoomReset = { preventDefault: vi.fn() }
    zoomListener(zoomReset, { type: 'keyDown', control: true, key: '0' })
    expect(zoomReset.preventDefault).toHaveBeenCalledOnce()
    expect(electron.webContents.setZoomLevel).toHaveBeenLastCalledWith(0)

    const plainPlus = { preventDefault: vi.fn() }
    zoomListener(plainPlus, { type: 'keyDown', key: '=' })
    expect(plainPlus.preventDefault).not.toHaveBeenCalled()

    await release()
    expect(electron.webContents.off).toHaveBeenCalledWith('before-input-event', zoomListener)
    expect(electron.webContents.off).toHaveBeenCalledWith(
      'render-process-gone',
      electron.webContents.on.mock.calls.find(([event]) => event === 'render-process-gone')?.[1],
    )
    expect(electron.webContents.off).toHaveBeenCalledWith(
      'did-fail-load',
      electron.webContents.on.mock.calls.find(([event]) => event === 'did-fail-load')?.[1],
    )
    expect(electron.trays[0]?.destroy).toHaveBeenCalledOnce()
    expect(electron.browserWindows[0]?.destroy).toHaveBeenCalledOnce()

    await release()
    expect(electron.trays[0]?.destroy).toHaveBeenCalledOnce()
    expect(electron.browserWindows[0]?.destroy).toHaveBeenCalledOnce()
  })

  it('does not block a sandboxed iframe from navigating to an external origin', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)

    await runtime.mountScheduled()

    const navigate = electron.browserWindows[0]?.webContents.on.mock.calls
      .find(([event]) => event === 'will-frame-navigate')?.[1]
    expect(navigate).toEqual(expect.any(Function))

    const iframeEvent = {
      url: 'https://example.com/plugin',
      isMainFrame: false,
      preventDefault: vi.fn(),
    }
    navigate(iframeEvent)

    expect(iframeEvent.preventDefault).not.toHaveBeenCalled()

    const mainFrameEvent = {
      url: 'https://example.com/',
      isMainFrame: true,
      preventDefault: vi.fn(),
    }
    navigate(mainFrameEvent)

    expect(mainFrameEvent.preventDefault).toHaveBeenCalledOnce()

    await release()
  })

  it('does not mount a registration disposed before Host boot settles', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)

    await release()

    await expect(runtime.mountScheduled()).rejects.toThrow(
      'the Cordis shell plugin did not register a window',
    )
    expect(electron.browserWindowOptions).toHaveLength(0)
  })

  it('keeps tray commands unavailable until the Web surface loads and startup commits', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    let finishLoad!: () => void
    electron.loadURL.mockImplementationOnce(() => new Promise<void>((resolve) => { finishLoad = resolve }))
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule(spec)
    const beforeInteractive = vi.fn(() => {
      expect(electron.trays).toHaveLength(1)
    })

    const mounted = runtime.mountScheduled(beforeInteractive)
    await vi.waitFor(() => { expect(electron.loadURL).toHaveBeenCalledOnce() })
    expect(electron.trays).toHaveLength(0)
    expect(beforeInteractive).not.toHaveBeenCalled()

    finishLoad()
    await mounted
    expect(beforeInteractive).toHaveBeenCalledOnce()
    expect(electron.trays).toHaveLength(1)

    await release()
  })

  it('persists the opposite mode when its tray command is clicked', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const requestModeChange = vi.fn(async () => {})
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule({ ...spec, requestModeChange })

    await runtime.mountScheduled()
    const modeMenu = (electron.menuTemplates[0] as Array<{ label?: string, submenu?: Array<{ label?: string, click?: () => void }> }>)
      .find(candidate => candidate.label === 'Window Mode')
    expect(modeMenu).toBeDefined()
    const item = modeMenu?.submenu?.find(candidate => candidate.label === 'Advanced')
    expect(item).toBeDefined()
    item?.click?.()
    await vi.waitFor(() => { expect(requestModeChange).toHaveBeenCalledWith('advanced') })

    await release()
  })

  it('quits from the tray through Electron\'s quit, so working agents are asked about first', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const requestQuit = vi.fn()
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule({ ...spec, requestQuit })

    await runtime.mountScheduled()
    const quit = (electron.menuTemplates[0] as Array<{ label?: string, click?: () => void }>)
      .find(candidate => candidate.label === 'Quit')
    quit?.click?.()
    expect(electron.app.quit).toHaveBeenCalledOnce()
    expect(requestQuit).not.toHaveBeenCalled()

    await release()
  })

  it('rebuilds ordered effect-scoped tray contributions without replacing native commands', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const later = runtime.registerTrayItem({
      group: 'tools',
      order: 20,
      label: () => 'Later Tool',
      invoke: vi.fn(),
    })
    let statusLabel = 'Check for Updates…'
    const status = runtime.registerTrayItem({
      group: 'status',
      order: 10,
      label: () => statusLabel,
      enabled: () => false,
      invoke: vi.fn(),
    })
    const earlier = runtime.registerTrayItem({
      group: 'tools',
      order: 10,
      label: () => 'Earlier Tool',
      invoke: vi.fn(),
    })
    const release = runtime.schedule(spec)

    await runtime.mountScheduled()

    const labels = (electron.menuTemplates.at(-1) as Array<{ label?: string }>).map(item => item.label)
    expect(labels).toEqual([
      'Open DSH Desktop', 'New Window', undefined,
      'Earlier Tool', 'Later Tool', undefined,
      'Check for Updates…', undefined,
      'Show Powell', 'Window Mode', undefined,
      'Quit',
    ])
    expect(electron.menuTemplates.at(-1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Check for Updates…', enabled: false }),
    ]))

    statusLabel = 'Version 2.1.0 Available'
    status.refresh()
    expect(electron.menuTemplates.at(-1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Version 2.1.0 Available', enabled: false }),
    ]))

    earlier.dispose()
    later.dispose()
    status.dispose()
    expect(electron.menuTemplates.at(-1)).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Earlier Tool' }),
    ]))

    await release()
  })

  it('renders contributed radio submenus in their own profile section', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const invoke = vi.fn()
    const runtime = new ElectronDesktopRuntime(async () => {})
    runtime.registerTrayItem({
      group: 'profiles',
      order: 10,
      label: () => 'Profile: desktop',
      invoke: () => {},
      submenu: () => [{
        label: () => 'web',
        type: 'radio',
        checked: () => false,
        enabled: () => true,
        invoke,
      }],
    })
    const release = runtime.schedule(spec)

    await runtime.mountScheduled()

    const profile = (electron.menuTemplates.at(-1) as Array<{
      label?: string
      submenu?: Array<{ label?: string, type?: string, checked?: boolean, click?: () => void }>
    }>).find(item => item.label === 'Profile: desktop')
    expect(profile?.submenu).toEqual([
      expect.objectContaining({ label: 'web', type: 'radio', checked: false }),
    ])
    profile?.submenu?.[0]?.click?.()
    await vi.waitFor(() => { expect(invoke).toHaveBeenCalledOnce() })

    await release()
  })

  it('opens the active profile through the packaged terminal adapter', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    Object.defineProperty(process.versions, 'electron', {
      configurable: true,
      value: '43.8.7',
    })
    try {
      const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
      const runtime = new ElectronDesktopRuntime(async () => {})
      const userDataPath = electron.app.getPath('userData')
      runtime.configureTerminal({
        profileName: 'desktop',
        profileDir: join(userDataPath, 'profiles', 'desktop'),
        homeDir: userDataPath,
      })

      runtime.openTerminal()

      expect(terminal.open).toHaveBeenCalledWith(expect.objectContaining({
        platform: 'darwin',
        appExecutable: process.execPath,
        electronVersion: '43.8.7',
        profileName: 'desktop',
        productVersion: desktopProductVersion(),
        profileDir: expect.stringMatching(/profiles[\\/]+desktop$/u),
        homeDir: expect.stringContaining('dsh-desktop-user-data'),
        installRecoveryStatePath: expect.stringMatching(/[\\/]plugin-install-recovery[\\/]state\.json$/u),
        spawn: expect.any(Function),
        onLaunchError: expect.any(Function),
      }))
      const terminalOptions = terminal.open.mock.calls[0]?.[0]
      expect(terminalOptions.dshBootstrapPath.endsWith(join('src', 'desktop-cli.js'))).toBe(true)
      expect(terminalOptions.pnpmBinPath.endsWith(join('node_modules', 'pnpm', 'bin', 'pnpm.mjs'))).toBe(true)
      expect(dirname(terminalOptions.stateDir)).toEqual(expect.stringMatching(/[\\/]cli$/u))
      expect(basename(terminalOptions.stateDir)).toMatch(/^[a-f0-9]{64}$/u)
      expect(() => runtime.configureTerminal({
        profileName: 'desktop',
        profileDir: '/other',
        homeDir: '/other',
      })).toThrow('already configured')
    } finally {
      delete (process.versions as { electron?: string }).electron
    }
  })

  it('coalesces concurrent diagnostic exports and reveals the completed archive', async () => {
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    let finishExport: ((path: string) => void) | undefined
    diagnostics.export.mockReturnValue(new Promise(resolve => { finishExport = resolve }))

    const first = runtime.exportDiagnostics()
    const second = runtime.exportDiagnostics()
    finishExport?.('C:\\Users\\Example\\diagnostics.zip')
    await Promise.all([first, second])

    expect(diagnostics.export).toHaveBeenCalledOnce()
    expect(diagnostics.export).toHaveBeenCalledWith(
      expect.stringContaining('dsh-desktop-user-data'),
      expect.objectContaining({
        appVersion: desktopProductVersion(),
        crashDumpsDir: expect.stringMatching(/[\\/]Crashpad$/u),
      }),
    )
    expect(electron.shell.showItemInFolder).toHaveBeenCalledOnce()
    expect(electron.shell.showItemInFolder).toHaveBeenCalledWith('C:\\Users\\Example\\diagnostics.zip')
  })

  it('does not export diagnostics when the privacy confirmation is cancelled', async () => {
    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})

    await expect(runtime.exportDiagnostics()).resolves.toBeUndefined()

    expect(diagnostics.export).not.toHaveBeenCalled()
    expect(electron.shell.showItemInFolder).not.toHaveBeenCalled()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      cancelId: 1,
      defaultId: 1,
      buttons: ['Export', 'Cancel'],
      detail: expect.stringContaining('local paths, workspace IDs, and session IDs'),
    }))
    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.stringContaining('process memory'),
    }))
  })

  it('localizes the diagnostics privacy confirmation', async () => {
    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    runtime.setLocalePreference('zh')

    await runtime.exportDiagnostics()

    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      buttons: ['导出', '取消'],
      detail: expect.stringContaining('本地路径、工作区 ID 和会话 ID'),
    }))
    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.stringContaining('进程内存'),
    }))
  })

  it('shows a native error when diagnostic export fails', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    diagnostics.export
      .mockRejectedValueOnce(new Error('disk is full'))
      .mockResolvedValueOnce('C:\\Users\\Example\\diagnostics-retry.zip')

    await expect(runtime.exportDiagnostics()).resolves.toBeUndefined()
    await expect(runtime.exportDiagnostics()).resolves.toBeUndefined()

    expect(diagnostics.export).toHaveBeenCalledTimes(2)
    expect(electron.shell.showItemInFolder)
      .toHaveBeenCalledWith('C:\\Users\\Example\\diagnostics-retry.zip')
    expect(electron.dialog.showErrorBox).toHaveBeenCalledWith(
      'Unable to Export Diagnostics',
      'disk is full',
    )
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('failed to export diagnostics: disk is full'))
  })

  it('shows native errors for synchronous and asynchronous terminal launch failures', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    Object.defineProperty(process.versions, 'electron', {
      configurable: true,
      value: '43.8.7',
    })
    try {
      const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
      const runtime = new ElectronDesktopRuntime(async () => {})
      runtime.configureTerminal({
        profileName: 'desktop',
        profileDir: 'C:\\Users\\Example\\.dsh\\profiles\\desktop',
        homeDir: 'C:\\Users\\Example\\.dsh',
      })
      terminal.open.mockImplementationOnce(() => { throw new Error('cannot create launcher') })

      expect(() => { runtime.openTerminal() }).not.toThrow()
      expect(electron.dialog.showErrorBox).toHaveBeenCalledWith(
        'Unable to Open IDEalize Terminal',
        'cannot create launcher',
      )

      terminal.open.mockImplementationOnce((options: { onLaunchError: (cause: Error) => void }) => {
        options.onLaunchError(new Error('launcher exited with code 1'))
      })
      runtime.openTerminal()
      expect(electron.dialog.showErrorBox).toHaveBeenLastCalledWith(
        'Unable to Open IDEalize Terminal',
        'launcher exited with code 1',
      )
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('failed to open terminal'))
    } finally {
      delete (process.versions as { electron?: string }).electron
    }
  })

  it('shows native recovery when the renderer Loader reports a failed plugin', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 2, checkboxChecked: false })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const onRendererBoot = vi.fn()
    const runtime = new ElectronDesktopRuntime(async () => {}, onRendererBoot)
    const report = {
      status: 'failed' as const,
      plugins: ['dsh-vision-router'],
      error: 'keyed slot "tool.call.toolview" already has an entry for key "vision_crop" at priority 0',
    }

    runtime.reportRendererBoot(report)
    await vi.waitFor(() => { expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce() })
    runtime.reportRendererBoot({ status: 'healthy' })

    expect(onRendererBoot).toHaveBeenCalledWith(report)
    expect(onRendererBoot).toHaveBeenCalledOnce()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      title: 'Plugin Recovery',
      message: 'IDEalize could not load all plugins.',
      detail: expect.stringContaining('dsh-vision-router'),
      buttons: ['Open IDEalize Terminal', 'Restart IDEalize', 'Dismiss'],
    }))
    const recoveryCalls = electron.dialog.showMessageBox.mock.calls as unknown as Array<[{ detail?: string }]>
    expect(recoveryCalls[0]?.[0].detail).toContain('vision_crop')
  })

  it('logs the renderer boot failure details for diagnostics', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const logger = { error: vi.fn(), errorCause: vi.fn() }
    const runtime = new ElectronDesktopRuntime(async () => {}, () => {}, logger)

    runtime.reportRendererBoot({
      status: 'failed',
      plugins: ['dsh-vision-router'],
      error: 'failed to apply loader entry 07140b35 (dsh-vision-router): keyed slot "settings.plugin.item" requires options.key',
    })

    expect(logger.error).toHaveBeenCalledWith(
      'dsh-plugin-desktop: renderer boot failed (plugins: dsh-vision-router): '
      + 'failed to apply loader entry 07140b35 (dsh-vision-router): keyed slot "settings.plugin.item" requires options.key',
    )
  })

  it('commits a healthy renderer without showing recovery', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const onRendererBoot = vi.fn()
    const runtime = new ElectronDesktopRuntime(async () => {}, onRendererBoot)

    runtime.reportRendererBoot({ status: 'healthy' })

    expect(onRendererBoot).toHaveBeenCalledWith({ status: 'healthy' })
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('opens the active profile terminal from plugin recovery', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    Object.defineProperty(process.versions, 'electron', {
      configurable: true,
      value: '43.8.7',
    })
    try {
      const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
      const runtime = new ElectronDesktopRuntime(async () => {})
      runtime.configureTerminal({
        profileName: 'desktop',
        profileDir: 'C:\\Users\\Example\\.dsh\\profiles\\desktop',
        homeDir: 'C:\\Users\\Example\\.dsh',
      })

      runtime.reportRendererBoot({ status: 'failed', plugins: ['dsh-vision-router'] })
      await vi.waitFor(() => { expect(terminal.open).toHaveBeenCalledOnce() })

      expect(terminal.open).toHaveBeenCalledWith(expect.objectContaining({
        profileName: 'desktop',
        profileDir: 'C:\\Users\\Example\\.dsh\\profiles\\desktop',
      }))
    } finally {
      delete (process.versions as { electron?: string }).electron
    }
  })

  it('requests an orderly restart from plugin recovery', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const restart = vi.fn(async () => {})
    const runtime = new ElectronDesktopRuntime(restart)

    runtime.reportRendererBoot({ status: 'failed', plugins: ['dsh-vision-router'] })
    await vi.waitFor(() => { expect(restart).toHaveBeenCalledOnce() })
  })

  it('uses Electron networking and confirmation-gated macOS update handoff', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const response = Response.json({ version: '2.1.0' })
    electron.net.fetch.mockResolvedValueOnce(response)
    updater.download.mockResolvedValueOnce('/tmp/DSH-Desktop-2.1.0-mac.dmg')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})

    await expect(runtime.updates.request('https://www.dshdesktop.cn/api/desktop/version', { method: 'GET' }))
      .resolves.toBe(response)
    expect(runtime.updates).toMatchObject({
      isPackaged: false,
      canDownload: false,
      currentVersion: desktopProductVersion(),
      statePath: join('/tmp/dsh-desktop-user-data', 'updates', 'state.json'),
    })
    electron.app.isPackaged = true
    expect(runtime.updates).toMatchObject({ isPackaged: true, canDownload: true })

    await runtime.updates.showManualCheckResult({
      status: 'up-to-date',
      currentVersion: '2.0.0',
      latestVersion: '2.0.0',
    })
    expect(electron.dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'IDEalize Is Up to Date',
      detail: 'Installed version: 2.0.0',
      buttons: ['OK'],
    }))

    await runtime.updates.showManualCheckResult(null)
    expect(electron.dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Unable to Check for Updates',
      buttons: ['OK'],
    }))

    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    await expect(runtime.updates.confirmDownload('2.1.0')).resolves.toBe(false)
    expect(updater.download).not.toHaveBeenCalled()

    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    await expect(runtime.updates.confirmDownload('2.1.0')).resolves.toBe(true)
    const controller = new AbortController()
    electron.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: '/tmp/Downloads/DSH-Desktop-2.1.0-mac.dmg',
    })
    await runtime.updates.downloadAndOpen('2.1.0', controller.signal)
    expect(electron.dialog.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({
      defaultPath: join('/tmp/Downloads', 'DSH-Desktop-2.1.0-mac.dmg'),
      filters: [{ name: 'Disk Image', extensions: ['dmg'] }],
    }))
    expect(updater.download).toHaveBeenCalledWith({
      platform: 'darwin',
      version: '2.1.0',
      destinationPath: '/tmp/Downloads/DSH-Desktop-2.1.0-mac.dmg',
      request: expect.any(Function),
      signal: controller.signal,
      verifyArtifact: expect.any(Function),
    })
    expect(electron.shell.openPath).toHaveBeenCalledWith('/tmp/DSH-Desktop-2.1.0-mac.dmg')
    expect(updater.record).toHaveBeenCalledWith('/tmp/dsh-desktop-user-data', {
      platform: 'darwin',
      version: '2.1.0',
      path: '/tmp/DSH-Desktop-2.1.0-mac.dmg',
    })
    expect(electron.dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'IDEalize Update Downloaded',
      buttons: ['OK'],
    }))

    runtime.updates.notify({
      title: 'Profile Recovered',
      body: 'Reopened the last-known-good profile.',
    })
    const notification = electron.notifications[0]
    expect(notification?.options).toEqual({
      title: 'Profile Recovered',
      body: 'Reopened the last-known-good profile.',
    })
    expect(notification?.show).toHaveBeenCalledOnce()
    expect(notification?.once).not.toHaveBeenCalled()
  })

  it('starts the downloaded Windows installer before requesting orderly exit', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    updater.download.mockResolvedValueOnce('C:\\Updates\\DSH-Desktop-2.1.0-windows.exe')
    const requestQuit = vi.fn()
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    runtime.schedule({ ...spec, requestQuit })
    electron.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: 'C:\\Updates\\DSH-Desktop-2.1.0-windows.exe',
    })

    const pending = runtime.updates.downloadAndOpen('2.1.0', new AbortController().signal)
    await vi.waitFor(() => { expect(childProcess.spawn).toHaveBeenCalledOnce() })
    expect(childProcess.spawn).toHaveBeenCalledWith(
      'C:\\Updates\\DSH-Desktop-2.1.0-windows.exe',
      ['--updated', '--force-run'],
      {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      },
    )
    expect(requestQuit).not.toHaveBeenCalled()
    childProcess.emit('spawn')
    await pending

    expect(childProcess.child.unref).toHaveBeenCalledOnce()
    expect(updater.record).toHaveBeenCalledWith('/tmp/dsh-desktop-user-data', {
      platform: 'win32',
      version: '2.1.0',
      path: 'C:\\Updates\\DSH-Desktop-2.1.0-windows.exe',
    })
    expect(requestQuit).toHaveBeenCalledWith(0)
  })

  it('does not exit when the downloaded Windows installer fails to spawn', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    updater.download.mockResolvedValueOnce('C:\\Updates\\DSH-Desktop-2.1.0-windows.exe')
    const requestQuit = vi.fn()
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    runtime.schedule({ ...spec, requestQuit })
    electron.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: 'C:\\Updates\\DSH-Desktop-2.1.0-windows.exe',
    })

    const pending = runtime.updates.downloadAndOpen('2.1.0', new AbortController().signal)
    await vi.waitFor(() => { expect(childProcess.spawn).toHaveBeenCalledOnce() })
    childProcess.emit('error', new Error('blocked'))

    await expect(pending).rejects.toThrow('blocked')
    expect(updater.record).toHaveBeenCalledWith('/tmp/dsh-desktop-user-data', {
      platform: 'win32',
      version: '2.1.0',
      path: 'C:\\Updates\\DSH-Desktop-2.1.0-windows.exe',
    })
    expect(updater.resolve).not.toHaveBeenCalled()
    expect(childProcess.child.unref).not.toHaveBeenCalled()
    expect(requestQuit).not.toHaveBeenCalled()
  })

  it('keeps a downloaded Windows installer idle when installation is deferred', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    updater.download.mockResolvedValueOnce('C:\\Updates\\DSH-Desktop-2.1.0-windows.exe')
    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    electron.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: 'C:\\Updates\\DSH-Desktop-2.1.0-windows.exe',
    })

    await runtime.updates.downloadAndOpen('2.1.0', new AbortController().signal)

    expect(childProcess.spawn).not.toHaveBeenCalled()
    expect(updater.record).toHaveBeenCalledOnce()
  })

  it('continues the update handoff when cleanup tracking cannot be persisted', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    updater.download.mockResolvedValueOnce('C:\\Updates\\DSH-Desktop-2.1.0-windows.exe')
    updater.record.mockRejectedValueOnce(new Error('read-only user data'))
    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    electron.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: 'C:\\Updates\\DSH-Desktop-2.1.0-windows.exe',
    })
    const logger = { error: vi.fn(), errorCause: vi.fn() }
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {}, undefined, logger)

    await expect(runtime.updates.downloadAndOpen('2.1.0', new AbortController().signal))
      .resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      'dsh-plugin-desktop: failed to remember update installer for cleanup: read-only user data',
    )
    expect(childProcess.spawn).not.toHaveBeenCalled()
  })

  it.each([
    ['untrusted-artifact', 'IDEalize could not confirm this update is genuine, so it did not install it.'],
    ['not-newer', 'This update is not newer than the version you have, so IDEalize did not install it.'],
  ] as const)('a macOS update refused as %s opens nothing and says what to do', async (code, message) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const { UpdateDownloadError } = await import('../src/update-download.ts')
    updater.download.mockRejectedValueOnce(new UpdateDownloadError(code, 'refused'))
    electron.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: '/tmp/Downloads/x.dmg' })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    electron.shell.openPath.mockClear()
    updater.record.mockClear()

    await runtime.updates.downloadAndOpen('2.1.0', new AbortController().signal)

    expect(electron.shell.openPath).not.toHaveBeenCalled()
    expect(updater.record).not.toHaveBeenCalled()
    expect(electron.dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Update Not Installed',
      message,
    }))
  })

  it('leaves Windows downloads without the certificate check', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    updater.download.mockResolvedValueOnce('C:\\Updates\\DSH-Desktop-2.1.0-windows.exe')
    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    electron.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: 'C:\\Updates\\DSH-Desktop-2.1.0-windows.exe',
    })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    updater.download.mockClear()
    updater.download.mockResolvedValueOnce('C:\\Updates\\DSH-Desktop-2.1.0-windows.exe')

    await runtime.updates.downloadAndOpen('2.1.0', new AbortController().signal)

    expect(updater.download.mock.calls[0]?.[0]).not.toHaveProperty('verifyArtifact')
  })

  it('does not download when the update destination picker is cancelled', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})

    await runtime.updates.downloadAndOpen('2.1.0', new AbortController().signal)

    expect(electron.dialog.showSaveDialog).toHaveBeenCalledOnce()
    expect(updater.download).not.toHaveBeenCalled()
  })

  it.each([
    [0, true],
    [1, false],
  ])('resolves the post-install artifact choice response=%s remove=%s', async (response, remove) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const artifact = {
      platform: 'win32' as const,
      version: '2.0.1',
      path: 'C:\\Updates\\DSH-Desktop-2.0.1-windows.exe',
    }
    updater.pending.mockResolvedValueOnce(artifact)
    electron.dialog.showMessageBox.mockResolvedValueOnce({ response, checkboxChecked: false })
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    runtime.schedule(spec)

    await runtime.mountScheduled()
    await vi.waitFor(() => { expect(updater.resolve).toHaveBeenCalledOnce() })

    expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Remove Update Installer',
      detail: expect.stringContaining(artifact.path),
      buttons: ['Delete Installer', 'Keep Installer'],
    }))
    expect(updater.resolve).toHaveBeenCalledWith('/tmp/dsh-desktop-user-data', artifact, remove)
  })

  it('rejects a macOS handoff when the operating system cannot open the DMG', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    updater.download.mockResolvedValueOnce('/tmp/DSH-Desktop-2.1.0-mac.dmg')
    electron.shell.openPath.mockResolvedValueOnce('Launch Services rejected the image')
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    electron.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: '/tmp/DSH-Desktop-2.1.0-mac.dmg',
    })

    await expect(runtime.updates.downloadAndOpen('2.1.0', new AbortController().signal))
      .rejects.toThrow('Launch Services rejected the image')
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('does not show macOS completion after the update generation is cancelled', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    updater.download.mockResolvedValueOnce('/tmp/DSH-Desktop-2.1.0-mac.dmg')
    let finishOpen!: (result: string) => void
    electron.shell.openPath.mockImplementationOnce(async () => new Promise<string>(resolve => {
      finishOpen = resolve
    }))
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const controller = new AbortController()
    electron.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: '/tmp/DSH-Desktop-2.1.0-mac.dmg',
    })

    const pending = runtime.updates.downloadAndOpen('2.1.0', controller.signal)
    await vi.waitFor(() => { expect(electron.shell.openPath).toHaveBeenCalledOnce() })
    controller.abort()
    finishOpen('')

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('uses advanced macOS material options and offers compatibility mode', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    electron.nativeTheme.themeSource = 'light'
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const readThemeSource = vi.fn(() => 'dark' as const)
    const release = runtime.schedule({ ...spec, mode: 'advanced', readThemeSource })

    runtime.setThemeSource('system')
    expect(electron.nativeTheme.themeSource).toBe('light')
    await runtime.mountScheduled()

    expect(readThemeSource).toHaveBeenCalledOnce()
    expect(electron.browserWindowThemeSources).toEqual(['dark'])
    expect(electron.nativeTheme.themeSource).toBe('dark')
    expect(electron.browserWindowOptions[0]).toEqual(expect.objectContaining({
      titleBarStyle: 'hiddenInset',
      transparent: true,
      vibrancy: 'sidebar',
    }))
    expect(electron.menuTemplates[0]).toEqual(expect.arrayContaining([
      expect.objectContaining({
        label: 'Window Mode',
        submenu: expect.arrayContaining([
          expect.objectContaining({ label: 'Standard', type: 'radio', checked: false }),
          expect.objectContaining({ label: 'Advanced', type: 'radio', checked: true }),
        ]),
      }),
    ]))

    runtime.setThemeSource('system')
    expect(electron.nativeTheme.themeSource).toBe('system')
    await release()
    expect(electron.nativeTheme.themeSource).toBe('light')
    runtime.setThemeSource('dark')
    expect(electron.nativeTheme.themeSource).toBe('light')
  })

  it('refreshes the Windows Mica backdrop after a live advanced theme change', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    electron.nativeTheme.themeSource = 'light'
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule({
      ...spec,
      mode: 'advanced',
      readThemeSource: () => 'light',
    })

    runtime.setThemeSource('dark')
    expect(electron.nativeTheme.themeSource).toBe('light')
    await runtime.mountScheduled()

    const window = electron.browserWindows[0]
    runtime.setThemeSource('dark')

    expect(electron.nativeTheme.themeSource).toBe('dark')
    expect(window?.setBackgroundMaterial).toHaveBeenCalledOnce()
    expect(window?.setBackgroundMaterial).toHaveBeenCalledWith('mica')

    await release()
  })

  it('restores the preceding native appearance when advanced loading fails', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    electron.nativeTheme.themeSource = 'light'
    electron.loadURL.mockRejectedValueOnce(new Error('renderer unavailable'))
    const { ElectronDesktopRuntime } = await import('../src/electron-runtime.ts')
    const runtime = new ElectronDesktopRuntime(async () => {})
    const release = runtime.schedule({
      ...spec,
      mode: 'advanced',
      readThemeSource: () => 'dark',
    })

    await expect(runtime.mountScheduled()).rejects.toThrow('renderer unavailable')
    expect(electron.nativeTheme.themeSource).toBe('dark')
    await expect(release()).rejects.toThrow('renderer unavailable')
    expect(electron.nativeTheme.themeSource).toBe('light')
  })
})
