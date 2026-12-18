/**
 * The terminal face of a chat: an xterm.js grid attached to the desktop
 * shell's PTY for this chat (keyed by session id, opened in the chat's
 * working directory). Output arrives over SSE, keystrokes and resizes go back
 * as POSTs. The xterm instance is cached per session, so flipping to chat and
 * back keeps the scrollback without a redraw. The appearance panel's terminal
 * paint (theme, font, line height, margins) arrives through
 * {@link applyTerminalPaint} and restyles every cached and future grid;
 * without it the grid sits on the page's alias tokens.
 *
 * Grid size has one route in and one route out. In: every cause that changes
 * the host's box or the cell (the window, a column drag, the paint's font,
 * line height or margin, a surface zoom, a late web font, a hidden view coming
 * back) ends in {@link scheduleRefit}, one fit per frame. Out: the PTY hears
 * every change of cols/rows from xterm's own `onResize`, so no caller can
 * resize the grid and forget the shell. The host's height comes from its
 * column alone (`contain: size` in the stylesheet), so the rows xterm has
 * already drawn never hold the box open against a shrinking window.
 */
import { PromptLines } from './prompt-line.ts'
import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import type { ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
// Type-only: the paint object the appearance service resolves (the client
// bundle purity gate forbids cross-plugin value imports).
import type { TerminalPaint, TerminalPaperPaint } from '@idealize/appearance/client'
import { XTERM_CSS } from './xterm-css.ts'
import { fileLinks, type TerminalFileViewer } from './file-links.ts'
import { linkRefresh, type LinkRefresh } from './link-refresh.ts'
import { plainWebLinks, webLinks } from './web-links.ts'
import css from './TerminalView.module.css'

const STYLE_ID = 'idealize-xterm-css'

function ensureXtermStyles(): void {
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = XTERM_CSS
  document.head.append(style)
}

/** The transport the view talks to (the host routes; swapped in tests). */
export interface TerminalTransport {
  open(input: {
    key: string
    cwd: string | undefined
    cols: number
    rows: number
    /** The chat's activity preset id; the host types that activity's launch command into a fresh shell. */
    activity: string | undefined
    /** A bare shell (the tool rail's Terminal pane): no launch command, and no chat recorded for the key. */
    plain?: boolean
  }): Promise<{ id: string; noPrompts?: boolean }>
  stream(id: string, onEvent: (event: StreamEvent) => void, onError: () => void): () => void
  input(id: string, data: string): void
  resize(id: string, cols: number, rows: number): void
  /**
   * End the shell so the next open starts a fresh one. Awaited, because the
   * host reattaches an open shell by key: reopening before the close lands
   * would hand back the very process the caller asked to replace.
   * @param id - the terminal id the open reported.
   * @returns once the host has ended the shell.
   */
  close(id: string): Promise<void>
}

/** Events the stream carries. */
export type StreamEvent =
  | { kind: 'replay'; data: string }
  | { kind: 'data'; data: string }
  | { kind: 'exit'; exitCode: number }
  | { kind: 'limit'; limit: LimitNotice }

/**
 * What a chat stopped at the usage limit shows above its terminal: which
 * window and when it resets, each absent when no reading says. `null` clears it.
 */
export type LimitNotice = { window?: 'session' | 'week'; resetsAt?: number } | null

/** The copy the view shows. */
export type TerminalViewKey =
  | 'terminal.connecting' | 'terminal.exited' | 'terminal.restart' | 'terminal.error' | 'terminal.noPrompts' | 'terminal.noPrompts.detail'
  | 'terminal.limit.session' | 'terminal.limit.week' | 'terminal.limit.any' | 'terminal.limit.at' | 'terminal.limit.later' | 'terminal.limit.reset'

/**
 * When a limit resets, in the meter's words: the time today, else the day and time.
 * @param resetsAt - epoch milliseconds.
 * @param now - the time now.
 * @returns "at 15:10", or "Monday at 09:00".
 */
export function resetWhen(resetsAt: number, now = Date.now()): string {
  const at = new Date(resetsAt)
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (at.toDateString() === new Date(now).toDateString()) return `at ${time}`
  return `${at.toLocaleDateString('en-GB', { weekday: 'long' })} at ${time}`
}

const AUTH_HEADERS = { 'x-idealize-auth': '1', 'content-type': 'application/json' }

/** The production transport over `/idealize/terminal/*`. */
export const httpTransport: TerminalTransport = {
  async open(input) {
    const response = await fetch('/idealize/terminal/open', {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify(input),
    })
    if (!response.ok) throw new Error(`open failed (${response.status})`)
    return await response.json() as { id: string; noPrompts?: boolean }
  },
  stream(id, onEvent, onError) {
    const source = new EventSource(`/idealize/terminal/stream?id=${encodeURIComponent(id)}`)
    source.onmessage = (message) => { onEvent(JSON.parse(message.data as string) as StreamEvent) }
    source.onerror = () => { onError() }
    return () => { source.close() }
  },
  input(id, data) {
    void fetch('/idealize/terminal/input', { method: 'POST', headers: AUTH_HEADERS, body: JSON.stringify({ id, data }) })
      .catch(() => {})
  },
  resize(id, cols, rows) {
    void fetch('/idealize/terminal/resize', { method: 'POST', headers: AUTH_HEADERS, body: JSON.stringify({ id, cols, rows }) })
      .catch(() => {})
  },
  async close(id) {
    await fetch('/idealize/terminal/close', { method: 'POST', headers: AUTH_HEADERS, body: JSON.stringify({ id }) })
      .catch(() => undefined)
  },
}

/** The drag type a Files pane row carries (`@idealize/ui-bar`'s FILE_DRAG_TYPE). */
const FILES_ROW_DRAG_TYPE = 'application/x-idealize-path'

/** The desktop shell's preload bridge: a dropped Web File to its path on disk. */
const FILE_PATH_BRIDGE = '__DSH_DESKTOP_FILE_PATH__'

/**
 * What a drop types into the shell: each path backslash-escaped, joined by
 * spaces, with a trailing space so the next word starts clear of it. This is
 * what Terminal.app types for a dragged file, and what a terminal agent reads
 * as an attached image.
 * @param paths - absolute paths, in drop order.
 */
export function dropText(paths: readonly string[]): string {
  const escaped = paths
    .map(path => path.trim())
    .filter(path => path !== '')
    .map(path => path.replace(/[^\w@%+=:,./-]/gu, character => `\\${character}`))
  return escaped.length === 0 ? '' : `${escaped.join(' ')} `
}

/**
 * The disk paths one drop carries: files from Finder, the desktop or a
 * screenshot thumbnail (through the desktop shell's bridge), or a Files pane row.
 * @param transfer - the drop's payload.
 */
export function droppedPaths(transfer: DataTransfer): string[] {
  const row = transfer.getData(FILES_ROW_DRAG_TYPE)
  if (row !== '') return [row]
  const bridge = (window as unknown as Record<string, { getPathForFile?: (file: File) => string } | undefined>)[FILE_PATH_BRIDGE]
  if (typeof bridge?.getPathForFile !== 'function') return []
  const resolve = bridge.getPathForFile.bind(bridge)
  return Array.from(transfer.files).map((file) => {
    try { return resolve(file) } catch { return '' }
  }).filter(path => path !== '')
}

function carriesFiles(transfer: DataTransfer | null): transfer is DataTransfer {
  if (transfer === null) return false
  const types = Array.from(transfer.types)
  return types.includes('Files') || types.includes(FILES_ROW_DRAG_TYPE)
}

/** One chat's live grid + connection, kept across view switches. */
interface Attachment {
  terminal: Terminal
  fit: FitAddon
  id: string | undefined
  detach: (() => void) | undefined
  exited: number | undefined
  /** Bytes the server already replayed; a reconnect skips that prefix. */
  replayed: number
  listeners: Set<() => void>
  /** The transport that opened the PTY (a restart or an archive closes through it). */
  transport: TerminalTransport | undefined
  /** True when the chat's agent runs without permission prompts. */
  noPrompts?: boolean
  /** The pending refit's animation frame; undefined when none is queued. */
  frame: number | undefined
  /** Keeps the link under a resting pointer current. */
  links: LinkRefresh
  /** The folder the shell opened in; relative paths in its output resolve here. */
  cwd: string | undefined
  /** Set while the chat's agent waits at the usage limit for the reset. */
  limit?: Exclude<LimitNotice, null> | undefined
}

const attachments = new Map<string, Attachment>()

/** Reads the app's file viewer when a file name is hovered; unset links nothing. */
let fileViewer: () => TerminalFileViewer | undefined = () => undefined

/**
 * Point every grid's file links at the app's file viewer.
 * @param read - reads the viewer at the time of a hover (it may come and go).
 */
export function setTerminalFileViewer(read: () => TerminalFileViewer | undefined): void {
  fileViewer = read
}

/**
 * The brain a restarted shell reopens on, keyed by session.
 *
 * The switch is logged before the restart, but the logged brain reaches the
 * session summary's projection a beat after the reopen asks for a shell. This
 * map carries the chosen brain from {@link restartTerminal} to the reopen that
 * follows it, so the fresh shell types the new brain's launch command rather
 * than the one the summary still names.
 */
const restartBrains = new Map<string, string>()

/** Views waiting to be told their shell was replaced under them. */
const restartListeners = new Set<(sessionId: string) => void>()

/** Forget every cached grid (plugin unload). */
export function disposeTerminals(): void {
  for (const attachment of attachments.values()) discard(attachment)
  attachments.clear()
  restartBrains.clear()
}

/**
 * Restart one chat's shell on another brain: end the running shell, drop its
 * cached grid, and let the mounted view reopen on the new brain's launch
 * command. The scrollback and whatever the running agent held in context do
 * not survive, which is why every caller confirms with the user first.
 *
 * The close is awaited before the view is told: the host reattaches an open
 * shell by session key, so reopening any sooner would hand back the same
 * process.
 * @param sessionId - the chat whose shell restarts.
 * @param brainId - the agent preset id whose launch command the fresh shell gets.
 * @returns once the old shell is gone and the reopen has been asked for.
 */
export async function restartTerminal(sessionId: string, brainId: string): Promise<void> {
  restartBrains.set(sessionId, brainId)
  const attachment = attachments.get(sessionId)
  if (attachment !== undefined) {
    attachments.delete(sessionId)
    discard(attachment)
    const { id, transport } = attachment
    if (id !== undefined) await (transport ?? httpTransport).close(id)
  }
  for (const listener of [...restartListeners]) listener(sessionId)
}

/**
 * End one chat's shell for good: the chat was archived, so its process has no
 * row to come back to (JJ, 2 Sep 2026: archiving a Terminal chat is how it
 * closes). Nothing to do when the chat never opened a shell here.
 * @param sessionId - the archived chat.
 * @returns once the host has been asked to close the shell.
 */
export async function closeTerminal(sessionId: string): Promise<void> {
  const attachment = attachments.get(sessionId)
  if (attachment === undefined) return
  attachments.delete(sessionId)
  restartBrains.delete(sessionId)
  discard(attachment)
  const { id, transport } = attachment
  if (id !== undefined) await (transport ?? httpTransport).close(id)
}

/**
 * Type paths at one chat's live prompt, the way a drop on the grid does, and
 * leave them unsent (feedback 877df87f: the Files pane's Add to chat did
 * nothing in a Terminal chat, because it only wrote the hidden composer).
 * @param sessionId - the chat whose shell receives the paths.
 * @param paths - absolute paths, in order.
 * @returns false when the chat has no connected, running shell here.
 */
export function typePaths(sessionId: string, paths: readonly string[]): boolean {
  const attachment = attachments.get(sessionId)
  if (attachment?.id === undefined || attachment.exited !== undefined) return false
  const text = dropText(paths)
  if (text === '') return false
  attachment.terminal.paste(text)
  attachment.terminal.focus()
  return true
}

/** End one grid: its queued refit, its stream and keys, and the xterm instance. */
function discard(attachment: Attachment): void {
  if (attachment.frame !== undefined) cancelAnimationFrame(attachment.frame)
  attachment.frame = undefined
  attachment.detach?.()
  attachment.terminal.dispose()
}

/**
 * Fit one grid to its host now. A host without a box (a hidden view, a column
 * dragged shut) is left alone: the fit addon would count one row for it, and
 * the agent in the shell would redraw its whole screen for a one-row terminal.
 * The grid keeps its size and is fitted when the box returns.
 * @param attachment - the grid to fit.
 */
function refit(attachment: Attachment): void {
  const host = attachment.terminal.element?.parentElement
  if (host === null || host === undefined) return
  if (host.clientWidth === 0 || host.clientHeight === 0) return
  attachment.fit.fit()
}

/**
 * Queue one fit for the next frame. A window drag reports a size per frame and
 * a paint change lands as several writes (options now, the margin's padding on
 * the render after), so callers ask as often as they like and the grid is
 * fitted once, against the layout the frame settles on.
 * @param attachment - the grid to fit.
 */
function scheduleRefit(attachment: Attachment): void {
  if (attachment.frame !== undefined) return
  attachment.frame = requestAnimationFrame(() => {
    attachment.frame = undefined
    refit(attachment)
  })
}

/**
 * Measure every grid's cell again and refit. xterm measures its cell when the
 * font options change and never when the face behind them arrives: a web font
 * that finishes loading after the grid opened leaves the cell sized for the
 * fallback face. xterm has no public call for it, so the family is set to an
 * equivalent stack and back, which runs the measurement on the loaded face.
 */
function remeasureTerminals(): void {
  for (const attachment of attachments.values()) {
    const { terminal } = attachment
    if (terminal.element === undefined) continue
    const family = terminal.options.fontFamily ?? 'monospace'
    terminal.options.fontFamily = `${family}, monospace`
    terminal.options.fontFamily = family
    scheduleRefit(attachment)
  }
}

function notify(attachment: Attachment): void {
  for (const listener of attachment.listeners) listener()
}

function createAttachment(): Attachment {
  const terminal: Terminal = new Terminal({
    cursorBlink: true,
    // V0's bar cursor, in the theme's cursor colour; not a setting.
    cursorStyle: 'bar',
    allowProposedApi: true,
    fontFamily: paint?.fontFamily ?? 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: paint?.fontSize ?? 13,
    lineHeight: paint?.lineHeight ?? 1.2,
    letterSpacing: deviceLetterSpacing(paint?.letterSpacing ?? 0),
    scrollback: 5000,
    theme: paint === undefined ? themeFromPage() : xtermTheme(paint),
    linkHandler: webLinks(() => terminal),
  })
  const fit = new FitAddon()
  terminal.loadAddon(fit)
  const links = linkRefresh(() => terminal)
  const attachment: Attachment = {
    terminal,
    fit,
    id: undefined,
    detach: undefined,
    exited: undefined,
    replayed: 0,
    listeners: new Set(),
    transport: undefined,
    frame: undefined,
    cwd: undefined,
    links,
  }
  // Files first: a name the viewer knows (`logo.ai`) is never taken for a domain.
  terminal.registerLinkProvider(fileLinks(terminal, () => attachment.cwd, () => fileViewer(), links))
  terminal.registerLinkProvider(plainWebLinks(terminal))
  return attachment
}

// ── appearance paint ─────────────────────────────────────────────────────

/**
 * xterm's fixed scrollbar width (`ViewportConstants.DEFAULT_SCROLL_BAR_WIDTH`),
 * which the fit addon subtracts from the host's width before counting columns.
 */
const XTERM_SCROLLBAR_WIDTH = 14

/**
 * The grid host's padding for one paint margin. The right side gives back the
 * scrollbar width the fit addon takes, so the columns reach the same distance
 * from both edges and xterm's overlay scrollbar rides inside the margin.
 * @param margin - the paint's margin in CSS px.
 * @returns the CSS padding shorthand.
 */
export function gridPadding(margin: number): string {
  return `${margin}px ${Math.max(0, margin - XTERM_SCROLLBAR_WIDTH)}px ${margin}px ${margin}px`
}

/**
 * The scrollbar gutter the nearest scrolling ancestor holds back, so the
 * terminal's ground can carry across it (`.root::after`).
 * @param from - the terminal root, the element whose ancestors are searched.
 * @returns the reserved width in CSS px; 0 when no ancestor scrolls.
 */
export function reservedGutter(from: HTMLElement): number {
  for (let el = from.parentElement; el !== null; el = el.parentElement) {
    const overflow = getComputedStyle(el).overflowY
    if (overflow !== 'auto' && overflow !== 'scroll') continue
    return Math.max(0, el.offsetWidth - el.clientWidth)
  }
  return 0
}

/**
 * The zoom that returns the terminal to 1 under whatever its ancestors apply.
 *
 * The appearance panel sizes a surface with CSS `zoom` (the chat surface at 20pt
 * is `zoom: 1.25`, the interface size zooms `#root`). xterm maps a pointer to a
 * cell by dividing a zoomed distance by an unzoomed cell height, so under 1.25
 * a press 800px down the grid selects the row 200px below it, and the fit
 * addon's row count overruns the host, which shows as a black strip along the
 * bottom (JJ, 17 Sep 2026). Nested zoom multiplies, so the reciprocal undoes it.
 *
 * An ancestor with no box (`display: contents`) reports a zoom of 1 whatever it
 * inherits. The chat view wraps the root in one, which left the packaged app
 * uncorrected, so the nearest ancestor that renders a box is the one measured.
 * @param start - the terminal root's parent, whose effective zoom is undone.
 * @returns the CSS zoom for the terminal root, '' when no ancestor zooms.
 */
export function counterZoom(start: Element | null): string {
  let parent = start
  while (parent !== null && getComputedStyle(parent).display === 'contents') parent = parent.parentElement
  if (parent === null) return ''
  const measured = (parent as Element & { currentCSSZoom?: number }).currentCSSZoom
  const zoom = typeof measured === 'number' && measured > 0
    ? measured
    : parent instanceof HTMLElement && parent.offsetWidth > 0
      ? parent.getBoundingClientRect().width / parent.offsetWidth
      : 1
  return Math.abs(zoom - 1) < 0.001 ? '' : String(Math.round((1 / zoom) * 10000) / 10000)
}

/**
 * The appearance package's `SURFACE_EXEMPT_ATTRIBUTE`, spelled here because the
 * client bundle imports that package for types only. A surface's font rule
 * (`[surface] :not(…) { font-family: inherit }`) ties xterm's own rule on
 * `.xterm-rows` and comes later, so the chat surface's face, weight and tracking
 * reached the rows while xterm kept mapping the pointer on the monospace grid
 * it measured: the glyphs drifted left of their cells, about 100px by the end
 * of a long line (JJ, 17 Sep 2026). The attribute takes the subtree out of
 * those rules.
 */
export const SURFACE_EXEMPT = 'data-idealize-surface-exempt'

let paint: TerminalPaint | undefined
const paintListeners = new Set<() => void>()

/**
 * The paint currently applied, or undefined while the grid sits on the
 * page's alias tokens.
 * @returns the active paint.
 */
export function currentTerminalPaint(): TerminalPaint | undefined {
  return paint
}

/**
 * xterm's theme object for one paint: the four surface colours plus the 16
 * ANSI slots by name.
 * @param next - the resolved paint.
 * @returns the xterm theme.
 */
export function xtermTheme(next: TerminalPaint): ITheme {
  // The themes carry all 16 slots; a shorter custom array falls back to ink.
  const slot = (index: number): string => next.ansi[index] ?? next.foreground
  return {
    background: next.background,
    foreground: next.foreground,
    cursor: next.cursor,
    selectionBackground: next.selection,
    selectionForeground: next.selectionForeground,
    black: slot(0),
    red: slot(1),
    green: slot(2),
    yellow: slot(3),
    blue: slot(4),
    magenta: slot(5),
    cyan: slot(6),
    white: slot(7),
    brightBlack: slot(8),
    brightRed: slot(9),
    brightGreen: slot(10),
    brightYellow: slot(11),
    brightBlue: slot(12),
    brightMagenta: slot(13),
    brightCyan: slot(14),
    brightWhite: slot(15),
  }
}

/**
 * The root's custom properties for a blueprint paper: the text rows' opacity
 * and the glow and shadow every run of text carries. The sheet reads them
 * under `[data-paper]`.
 * @param paper - the resolved paper.
 * @returns the properties to set inline on the root.
 */
export function paperVariables(paper: TerminalPaperPaint): Record<string, string> {
  return {
    '--idealize-paper-ink-opacity': String(paper.inkOpacity),
    '--idealize-paper-text-shadow': paper.textShadow,
    ...(paper.blockCover === undefined ? {} : { '--idealize-paper-block-cover': paper.blockCover }),
  }
}

/**
 * The paper under the grid on a blueprint theme: the lit ground, then the
 * drafting grid, the grain and the fold, each only when the paper has it.
 * It takes no pointer events and sits behind the grid host.
 * @param props - the resolved paper.
 * @returns the layers.
 */
export function TerminalPaper({ paper }: { paper: TerminalPaperPaint }) {
  return (
    <div className={css.paper} aria-hidden="true" data-testid="idealize-terminal-paper" style={{ backgroundImage: paper.ground }}>
      {paper.grid !== undefined && (
        <div className={css.paperGrid} data-layer="grid" style={{ backgroundImage: paper.grid.image, backgroundSize: paper.grid.size, filter: `blur(${paper.grid.blur}px)` }} />
      )}
      {paper.grain !== undefined && (
        <div className={css.paperGrain} data-layer="grain" style={{ opacity: paper.grain.opacity, backgroundSize: `${paper.grain.size}px ${paper.grain.size}px` }} />
      )}
      {paper.crease && <div className={css.paperCrease} data-layer="crease" />}
    </div>
  )
}

/** Restyle one grid from the active paint (page tokens when none). */
function styleTerminal(terminal: Terminal): void {
  if (paint === undefined) {
    terminal.options.theme = themeFromPage()
    return
  }
  terminal.options.theme = xtermTheme(paint)
  terminal.options.fontFamily = paint.fontFamily
  terminal.options.fontSize = paint.fontSize
  terminal.options.lineHeight = paint.lineHeight
  terminal.options.letterSpacing = deviceLetterSpacing(paint.letterSpacing)
}

/**
 * xterm adds `letterSpacing` to the cell in device pixels, so on a 2x screen
 * the setting's 1px would add half a CSS pixel. The paint's value is CSS px;
 * this scales it to the screen the page is on.
 * @param css - letter spacing in CSS px.
 * @returns whole device pixels for xterm.
 */
export function deviceLetterSpacing(css: number): number {
  const ratio = typeof window === 'undefined' || !(window.devicePixelRatio > 0) ? 1 : window.devicePixelRatio
  return Math.round(css * ratio)
}

/** Rescale every grid's letter spacing when the window moves to a screen of another pixel density. */
function restyleForDensity(): void {
  for (const attachment of attachments.values()) {
    styleTerminal(attachment.terminal)
    if (attachment.terminal.element !== undefined) scheduleRefit(attachment)
  }
}

/**
 * Publish the terminal's ground and ink as `--dsh-terminal-bg` /
 * `--dsh-terminal-fg` on the document, so the chat title strip above a
 * terminal chat wears the terminal's colours (JJ, 7 Oct 2026), and
 * `--dsh-terminal-header` on a blueprint paper, the strip's whole background:
 * its own colour under the paper's grid (JJ, 24 Nov 2026). Cleared with
 * the paint, when the strip falls back to the page's own tokens.
 * @param next - the resolved paint, or undefined to clear.
 */
function publishTerminalColours(next: TerminalPaint | undefined): void {
  // The host-side apply test runs without a DOM.
  if (typeof document === 'undefined') return
  const style = document.documentElement.style
  if (next === undefined) {
    style.removeProperty('--dsh-terminal-bg')
    style.removeProperty('--dsh-terminal-fg')
    style.removeProperty('--dsh-terminal-header')
    return
  }
  style.setProperty('--dsh-terminal-bg', next.background)
  style.setProperty('--dsh-terminal-fg', next.foreground)
  // A blueprint paper gives the strip its own colour and carries the grid behind the title.
  if (next.paper === undefined) style.removeProperty('--dsh-terminal-header')
  else style.setProperty('--dsh-terminal-header', next.paper.header)
}

/**
 * Apply the appearance panel's terminal paint to every cached grid and every
 * grid created after. A mounted grid is refitted on the next frame, after the
 * view has rendered the paint's margin, and the PTY hears the new cols/rows
 * through the grid's `onResize`. Undefined returns to the page-token fallback.
 * @param next - the resolved paint, or undefined to clear.
 */
export function applyTerminalPaint(next: TerminalPaint | undefined): void {
  paint = next
  publishTerminalColours(next)
  for (const attachment of attachments.values()) {
    styleTerminal(attachment.terminal)
    if (attachment.terminal.element !== undefined) scheduleRefit(attachment)
    notify(attachment)
  }
  for (const listener of paintListeners) listener()
}

/**
 * A colour at an opacity, in the forms xterm's theme parser accepts:
 * `#RRGGBB` gains an alpha byte, `rgb(...)` becomes `rgba(...)`; any other
 * form (a `var()` the page has not resolved, an empty token) is returned as
 * given.
 * @param colour - a computed `#RRGGBB` or `rgb(r, g, b)` string.
 * @param alpha - opacity 0–1.
 * @returns the translucent colour.
 */
export function withAlpha(colour: string, alpha: number): string {
  const trimmed = colour.trim()
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return `${trimmed}${Math.round(alpha * 255).toString(16).padStart(2, '0')}`
  const rgb = /^rgb\(\s*([^)]*?)\s*\)$/i.exec(trimmed)
  if (rgb !== null) return `rgba(${rgb[1]}, ${alpha})`
  return trimmed
}

/**
 * Read the page's alias tokens so the grid sits on the shell's own paper; the
 * selection is the accent at 35%, so it follows the theme like the cursor.
 * The literal fallbacks only cover a page without the token sheets (tests).
 */
function themeFromPage(): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  const style = getComputedStyle(document.documentElement)
  const read = (name: string, fallback: string): string => style.getPropertyValue(name).trim() || fallback
  const cursor = read('--dsw-alias-brand-primary', '#5b8def')
  return {
    background: read('--dsw-alias-bg-layer-1', '#1c1c1e'),
    foreground: read('--dsw-alias-label-primary', '#e6e6e6'),
    cursor,
    selectionBackground: withAlpha(cursor, 0.35),
  }
}

async function connect(
  attachment: Attachment,
  transport: TerminalTransport,
  input: {
    key: string
    cwd: string | undefined
    activity: string | undefined
    plain: boolean
    onPrompt?: ((line: string) => void) | undefined
  },
  onError: (message: string) => void,
): Promise<void> {
  const { terminal } = attachment
  attachment.transport = transport
  let id: string
  try {
    const opened = await transport.open({
      key: input.key, cwd: input.cwd, activity: input.activity, cols: terminal.cols, rows: terminal.rows,
      ...(input.plain ? { plain: true } : {}),
    })
    id = opened.id
    attachment.noPrompts = opened.noPrompts === true
  } catch (error) {
    onError(error instanceof Error ? error.message : String(error))
    return
  }
  attachment.id = id
  attachment.exited = undefined
  transport.resize(id, terminal.cols, terminal.rows)
  const lines = new PromptLines()
  const keys = terminal.onData((data) => {
    transport.input(id, data)
    if (input.onPrompt !== undefined) for (const line of lines.push(data)) input.onPrompt(line)
  })
  // The one route a grid size takes to the shell: whatever refitted the grid,
  // the PTY is told, and an agent's full-screen UI redraws for the new size.
  const sizes = terminal.onResize(({ cols, rows }) => {
    if (attachment.exited === undefined) transport.resize(id, cols, rows)
  })
  const detachStream = transport.stream(id, (event) => {
    if (event.kind === 'replay') {
      // A reconnect replays what this grid already holds; write only the tail.
      const fresh = event.data.slice(attachment.replayed)
      attachment.replayed = event.data.length
      if (fresh !== '') terminal.write(fresh)
      return
    }
    if (event.kind === 'data') {
      attachment.replayed = Math.min(attachment.replayed + event.data.length, 256 * 1024)
      terminal.write(event.data)
      return
    }
    if (event.kind === 'limit') {
      attachment.limit = event.limit ?? undefined
      notify(attachment)
      return
    }
    attachment.exited = event.exitCode
    notify(attachment)
  }, () => {
    // EventSource retries on its own; nothing to do until the shell exits.
  })
  attachment.detach = () => {
    keys.dispose()
    sizes.dispose()
    detachStream()
    attachment.detach = undefined
  }
  notify(attachment)
}

/** Props the view ring gives the terminal entry. */
export interface TerminalViewProps {
  sessionId: string
  /** The chat's working directory (undefined falls back to home on the host). */
  cwd: string | undefined
  /** The chat's brain: its logged brain, else its activity preset (selects the fresh shell's launch command; undefined = the default). */
  activity?: string | undefined
  /**
   * A bare shell: the host types no launch command and records no chat for
   * the key. The tool rail's Terminal pane opens this way, so its key names
   * no chat and its output is nobody's run.
   */
  plain?: boolean
  transport?: TerminalTransport
  /** Each line typed into the chat's shell, after Enter: the chat's name is read from the first real prompt. */
  onPrompt?: (line: string) => void
  t: (key: TerminalViewKey) => string
}

/**
 * The terminal view.
 * @param props - session identity, directory, and copy.
 * @returns the grid.
 */
export function TerminalView({ sessionId, cwd, activity, plain = false, transport = httpTransport, onPrompt, t }: TerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | undefined>(undefined)
  const [, bump] = useState(0)
  // A brain switch replaces the shell out from under a mounted view; the
  // counter is what re-runs the attach effect, which reopens on the new brain.
  const [generation, setGeneration] = useState(0)

  // Margin and ground re-render when the appearance paint changes.
  useEffect(() => {
    const rerender = (): void => { bump(n => n + 1) }
    paintListeners.add(rerender)
    return () => { paintListeners.delete(rerender) }
  }, [])

  // A web font that lands after the grid opened changes the cell under it.
  useEffect(() => {
    const fonts = document.fonts as FontFaceSet | undefined
    if (fonts === undefined) return
    fonts.addEventListener('loadingdone', remeasureTerminals)
    return () => { fonts.removeEventListener('loadingdone', remeasureTerminals) }
  }, [])

  // Letter spacing is held in device pixels, so a move to a screen of another
  // density rescales it. The query matches the current ratio only; it is
  // renewed each time it stops matching.
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    let query: MediaQueryList | undefined
    const watch = (): void => {
      query?.removeEventListener('change', changed)
      query = window.matchMedia(`(resolution: ${String(window.devicePixelRatio)}dppx)`)
      query.addEventListener('change', changed)
    }
    const changed = (): void => { restyleForDensity(); watch() }
    watch()
    return () => { query?.removeEventListener('change', changed) }
  }, [])

  // The ground's reach across the scroller's reserved gutter. Measured rather
  // than assumed: the width is the platform's, and the gutter disappears
  // entirely in a shell whose view area does not scroll.
  useEffect(() => {
    const root = rootRef.current
    if (root === null) return
    const measure = (): void => {
      // A surface resize is also how a changed appearance zoom reaches us.
      const zoom = counterZoom(root.parentElement)
      if (root.style.zoom !== zoom) root.style.zoom = zoom
      // The gutter is measured outside the root and drawn inside it, so the
      // root's counter-zoom would shrink it: at 0.8 the ground stopped a few
      // pixels short of the title strip, which spans the whole column (JJ,
      // 8 Oct 2026: "slight misalignment of the header").
      const bleed = reservedGutter(root) / (zoom === '' ? 1 : Number(zoom))
      root.style.setProperty('--idealize-terminal-bleed', `${String(bleed)}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => { observer.disconnect() }
  }, [])

  useEffect(() => {
    const onRestart = (restarted: string): void => {
      if (restarted === sessionId) setGeneration(n => n + 1)
    }
    restartListeners.add(onRestart)
    return () => { restartListeners.delete(onRestart) }
  }, [sessionId])

  useEffect(() => {
    ensureXtermStyles()
    const host = hostRef.current
    if (host === null) return
    let attachment = attachments.get(sessionId)
    if (attachment === undefined) {
      attachment = createAttachment()
      attachments.set(sessionId, attachment)
    }
    const current = attachment
    current.cwd = cwd
    const rerender = (): void => { bump(n => n + 1) }
    current.listeners.add(rerender)
    // xterm ignores a second open(); a cached grid moves its element by hand.
    if (current.terminal.element !== undefined) host.append(current.terminal.element)
    else {
      current.terminal.open(host)
      current.links.follow()
    }
    // Now, not next frame: the open below reports this size to the host.
    refit(current)
    current.terminal.focus()
    if (current.id === undefined) {
      // The switched-to brain wins over the summary's: the logged switch may
      // not have reached the summary's projection yet.
      const launchAs = restartBrains.get(sessionId) ?? activity
      void connect(current, transport, { key: sessionId, cwd, activity: launchAs, plain, onPrompt }, setError)
    }
    // The host's content box moves with the window, a column drag, the paint's
    // margin, a surface zoom, and the view coming back from `display: none`.
    const observer = new ResizeObserver(() => { scheduleRefit(current) })
    observer.observe(host)
    // A file dropped on the grid types its path at the prompt (JJ, 18 Sep 2026:
    // "drag and drop images into terminal is not working"). paste() wraps the
    // text in bracketed-paste marks when the program asked for them, which is
    // how a terminal agent tells a dropped screengrab from typed text.
    const onDragOver = (event: DragEvent): void => {
      if (!carriesFiles(event.dataTransfer)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }
    const onDrop = (event: DragEvent): void => {
      if (!carriesFiles(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      const text = dropText(droppedPaths(event.dataTransfer))
      if (text === '') return
      current.terminal.paste(text)
      current.terminal.focus()
    }
    host.addEventListener('dragover', onDragOver)
    host.addEventListener('drop', onDrop)
    return () => {
      host.removeEventListener('dragover', onDragOver)
      host.removeEventListener('drop', onDrop)
      observer.disconnect()
      current.listeners.delete(rerender)
      // The grid stays alive in the cache; only its DOM moves out with us.
      current.terminal.element?.remove()
    }
  }, [sessionId, cwd, plain, transport, generation])

  const attachment = attachments.get(sessionId)
  const exited = attachment?.exited

  const restart = (): void => {
    const stale = attachments.get(sessionId)
    if (stale !== undefined) discard(stale)
    attachments.delete(sessionId)
    setError(undefined)
    bump(n => n + 1)
  }

  return (
    <div
      ref={rootRef}
      className={css.root}
      data-testid="idealize-terminal"
      data-paper={paint?.paper === undefined ? undefined : ''}
      {...{ [SURFACE_EXEMPT]: '' }}
      style={paint === undefined
        ? undefined
        : { background: paint.background, ...(paint.paper === undefined ? {} : paperVariables(paint.paper)) }}
    >
      {paint?.paper !== undefined && <TerminalPaper paper={paint.paper} />}
      {attachment?.limit !== undefined && exited === undefined && <LimitBanner limit={attachment.limit} t={t} />}
      <div ref={hostRef} className={css.grid} style={paint === undefined ? undefined : { padding: gridPadding(paint.margin) }} />
      {error !== undefined && (
        <div className={css.notice} role="alert">
          <span>{t('terminal.error')}: {error}</span>
          <button type="button" className={css.button} onClick={restart}>{t('terminal.restart')}</button>
        </div>
      )}
      {attachment?.noPrompts === true && (
        <div className={css.mode} title={t('terminal.noPrompts.detail')}>{t('terminal.noPrompts')}</div>
      )}
      {error === undefined && attachment?.id === undefined && (
        <div className={css.notice}>{t('terminal.connecting')}</div>
      )}
      {exited !== undefined && (
        <div className={css.notice} role="status">
          <span>{t('terminal.exited')} ({exited})</span>
          <button type="button" className={css.button} onClick={restart}>{t('terminal.restart')}</button>
        </div>
      )}
    </div>
  )
}

/**
 * The notice above a terminal whose agent stopped at the usage limit (board
 * 03). Claude Code waits for the reset and carries on by itself, so the
 * notice offers no choice: it says which limit and when the chat goes on.
 * @param props - the limit and the copy.
 * @returns the notice.
 */
function LimitBanner({ limit, t }: { limit: Exclude<LimitNotice, null>; t: (key: TerminalViewKey) => string }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => { setNow(Date.now()) }, 30_000)
    return () => { clearInterval(timer) }
  }, [])
  const title = t(limit.window === 'session' ? 'terminal.limit.session' : limit.window === 'week' ? 'terminal.limit.week' : 'terminal.limit.any')
  const detail = limit.resetsAt === undefined
    ? t('terminal.limit.later')
    : limit.resetsAt <= now
      ? t('terminal.limit.reset')
      : t('terminal.limit.at').replace('{time}', resetWhen(limit.resetsAt, now))
  return (
    <div className={css.limit} role="status" data-terminal-limit={limit.window ?? 'any'}>
      <strong className={css.limitTitle}>{title}</strong>
      <span className={css.limitDetail}>{detail}</span>
    </div>
  )
}
