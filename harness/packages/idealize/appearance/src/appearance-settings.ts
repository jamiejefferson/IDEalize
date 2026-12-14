/**
 * The appearance section of the Host user-settings document — V0's
 * AppSettings appearance fields (AppearanceDefaults, PanelAppearance,
 * ActionAppearance) carried over: preset, interface font and size, the
 * action colour, the user's ground, one typography + background override per
 * surface, and the chat panel's own scalars. Light/dark/system stays in
 * ui-theme's own `ui-theme.preference` field; this section layers over it.
 */

import z from '@deepseek-ai/schemastery'
import { isDark, parseHex } from './colour.ts'
import { PAPER_COLOURS, PAPER_RANGES, type PaperColours, type PaperNumberKey, type PaperTweaks } from './blueprint-paper.ts'
import {
  BACKDROP_COLOURS, BACKDROP_RANGES, backdropPaint, STUDIO_BACKDROP_IDS, studioBackdrop, tweakedBackdrop,
  type BackdropColours, type BackdropNumberKey, type BackdropTweaks, type StudioBackdropPaint,
} from './studio-backdrop.ts'

/** Settings namespace owned by the appearance plugin. */
export const APPEARANCE_SETTINGS_NAMESPACE = 'idealize-appearance'

/** App presets offered by the panel. */
export const PRESETS = ['idealize', 'og', 'ink', 'linen'] as const

/** One of {@link PRESETS}. */
export type PresetId = typeof PRESETS[number]

/**
 * The individually themeable surfaces (V0 PanelKind minus the terminal, which
 * the web shell does not host): the projects rail, the files drawer, the
 * chat column, the document deck.
 */
export const SURFACES = ['sessions', 'files', 'chat', 'doc'] as const

/** One of {@link SURFACES}. */
export type SurfaceId = typeof SURFACES[number]

/** How a surface background is filled (V0 FillMode). */
export const FILL_MODES = ['inherit', 'solid', 'gradient'] as const

/** One of {@link FILL_MODES}. */
export type FillMode = typeof FILL_MODES[number]

/** Gradient shapes (V0 GradientType). */
export const GRADIENT_TYPES = ['linear', 'radial', 'angular'] as const

/** One of {@link GRADIENT_TYPES}. */
export type GradientType = typeof GRADIENT_TYPES[number]

/** V0 AppearanceWeights: 0 inherits, 1–9 map to CSS 100–900. */
export const FONT_WEIGHTS = ['inherit', '100', '200', '300', '400', '500', '600', '700', '800', '900'] as const

/** One colour stop of a multi-stop gradient. */
export interface GradientStop {
  /** `#RRGGBB`. */
  colorHex: string
  /** Position 0–1. */
  location: number
}

/** The scheme a surface's colours belong to; `''` on a record written before the field existed. */
export type SurfaceScheme = '' | 'light' | 'dark'

/**
 * Per-surface typography + background override; every field defaults to
 * "inherit". The colours (text and background) belong to the scheme they were
 * chosen in ({@link surfaceScheme}) and paint only there: a light ground and
 * black ink picked over the light theme would leave the dark theme's own
 * chrome unreadable (JJ, 15 Sep 2026), so the other scheme keeps its own
 * colours until the person picks some for it. Typography applies in both.
 */
export interface SurfaceAppearance {
  /** Font family; empty inherits the interface font. */
  fontName: string
  /** Font size in points; 0 keeps the surface's natural size. */
  fontSize: number
  /** 0 inherits; 1–9 are CSS weights 100–900. */
  fontWeight: number
  /** Letter-spacing in px. */
  tracking: number
  /** Extra line spacing in px. */
  lineSpacing: number
  /** Text colour; empty keeps the theme ink. */
  textColorHex: string
  /** Background fill mode. */
  bgMode: FillMode
  /** Solid fill colour; empty keeps the theme ground. */
  bgColorHex: string
  /** Linear/angular gradient angle in degrees. */
  gradientAngle: number
  /** Background opacity 0–1. */
  bgOpacity: number
  /** Gradient shape. */
  bgGradientType: GradientType
  /** Gradient stops; empty seeds from the theme's ground and surface. */
  bgGradientStops: GradientStop[]
  /** The scheme the text and background colours were chosen in; `''` reads it from the colours. */
  scheme: SurfaceScheme
}

/** The colour fields of a surface, the ones {@link surfaceScheme} binds to one scheme. */
export const SURFACE_COLOUR_FIELDS = ['textColorHex', 'bgMode', 'bgColorHex', 'bgGradientStops', 'scheme'] as const

/**
 * Whether a surface carries a text colour or a background of its own.
 * @param surface - the override.
 * @returns true when either is set.
 */
export function surfaceColoured(surface: SurfaceAppearance): boolean {
  return surface.textColorHex !== '' || surface.bgMode !== 'inherit'
}

/**
 * The scheme a surface's colours paint in: the recorded one, or, for a record
 * written before the field existed, the scheme its colours were evidently
 * chosen over — a dark background or a light ink means dark, otherwise light.
 * @param surface - the override.
 * @returns the scheme, or undefined for a surface with no colours.
 */
export function surfaceScheme(surface: SurfaceAppearance): 'light' | 'dark' | undefined {
  if (!surfaceColoured(surface)) return undefined
  if (surface.scheme !== '') return surface.scheme
  const ground = surface.bgMode === 'solid'
    ? parseHex(surface.bgColorHex)
    : surface.bgMode === 'gradient'
      ? surface.bgGradientStops.map(stop => parseHex(stop.colorHex)).find(rgb => rgb !== undefined)
      : undefined
  if (ground !== undefined) return isDark(ground) ? 'dark' : 'light'
  const ink = parseHex(surface.textColorHex)
  if (ink !== undefined) return isDark(ink) ? 'light' : 'dark'
  return 'light'
}

/**
 * The surface with its colours returned to the theme's own; typography stays.
 * @param surface - the override.
 * @returns the surface without text colour, background or scheme.
 */
export function clearSurfaceColours(surface: SurfaceAppearance): SurfaceAppearance {
  return {
    ...surface,
    textColorHex: EMPTY_SURFACE.textColorHex,
    bgMode: EMPTY_SURFACE.bgMode,
    bgColorHex: EMPTY_SURFACE.bgColorHex,
    gradientAngle: EMPTY_SURFACE.gradientAngle,
    bgOpacity: EMPTY_SURFACE.bgOpacity,
    bgGradientType: EMPTY_SURFACE.bgGradientType,
    bgGradientStops: [],
    scheme: EMPTY_SURFACE.scheme,
  }
}

/**
 * Terminal theme ids in V0's panel order (`Theme.terminalThemes`), then V1's
 * Classic pair and the three blueprint papers; the colours live in
 * `terminal-themes.ts`.
 */
export const TERMINAL_THEME_IDS = [
  'linen', 'ink', 'y2k', 'idealize-dark', 'idealize-light', 'solarized-dark', 'classic-dark', 'classic-light',
  'blueprint-cyanotype', 'blueprint-velum', 'blueprint-carbon',
] as const

/** One of {@link TERMINAL_THEME_IDS}. */
export type TerminalThemeId = typeof TERMINAL_THEME_IDS[number]

/**
 * The terminal grid's own appearance (V0 AppSettings terminal fields),
 * independent of the app theme. The cursor is V0's bar in the theme's cursor
 * colour and carries no setting.
 */
export interface TerminalAppearanceSettings {
  /** Selected terminal theme. */
  theme: TerminalThemeId
  /** Custom grid background `#RRGGBB`, or empty for the theme's own. */
  bgHex: string
  /** Grid font family (V0 `fontName`). */
  fontName: string
  /** Grid font size in px, 9–28 (V0 `fontSize`). */
  fontSize: number
  /** Line height as a multiple of the font's natural height, 1–3 (V0 `terminalLineSpacing`). */
  lineSpacing: number
  /** Extra space between letters in px, -4–8; below zero closes up a proportional face, whose cell is its widest letter. */
  letterSpacing: number
  /** Padding around the grid in px, 0–80, painted in the terminal ground (V0 `terminalMargin`). */
  margin: number
  /** The user's adjustments to the blueprint themes' paper, keyed by theme id; each holds only the dials moved. */
  paper: Record<string, PaperTweaks>
}

/** The terminal section as it ships. The theme is Carbon (JJ, 26 Nov 2026); the rest are V0's AppearanceDefaults. */
export const TERMINAL_DEFAULTS: TerminalAppearanceSettings = Object.freeze({
  theme: 'blueprint-carbon',
  bgHex: '',
  fontName: 'DM Mono',
  fontSize: 14,
  lineSpacing: 1,
  letterSpacing: 0,
  margin: 36,
  paper: Object.freeze({}),
})

/**
 * Whether the terminal section differs from its defaults. The theme *choice*
 * does not count and Reset keeps it (V0's rule: choices are never reset,
 * only the values layered over them).
 * @param terminal - the terminal section.
 * @returns true when any non-theme field is set.
 */
export function terminalCustomised(terminal: TerminalAppearanceSettings): boolean {
  return JSON.stringify({ ...terminal, theme: TERMINAL_DEFAULTS.theme }) !== JSON.stringify(TERMINAL_DEFAULTS)
}

/** What the Studio can be drawn on: the app theme (`none`) or one of the tuned backdrops. */
export const STUDIO_BACKDROP_CHOICES = ['none', ...STUDIO_BACKDROP_IDS] as const

/** One of {@link STUDIO_BACKDROP_CHOICES}. */
export type StudioBackdropChoice = typeof STUDIO_BACKDROP_CHOICES[number]

/** The Studio view's own appearance, independent of the app theme. */
export interface StudioAppearanceSettings {
  /** The chosen backdrop; `none` leaves the Studio on the app theme. */
  backdrop: StudioBackdropChoice
  /** The Studio's text face over a backdrop; empty keeps the interface font. */
  fontName: string
  /** The user's adjustments to the backdrops, keyed by backdrop id; each holds only the dials moved. */
  tweaks: Record<string, BackdropTweaks>
}

export const GRID_RANGES = {
  opacity: {min:0, max:100, step:1},
  spacing: {min:25, max:180, step:1},
  width: {min:0.25, max:3, step:0.25},
  horizon: {min:10, max:85, step:1},
  centre: {min:0, max:100, step:1},
  depth: {min:1, max:14, step:0.25},
  fade: {min:0, max:95, step:1},
} as const
export const GRID_DEFAULTS = { colour: '', opacity: 16, spacing: 78, width: 1, horizon: 48, centre: 50, depth: 5, fade: 35 }

/** The Studio section as it ships: the White backdrop (JJ, 26 Nov 2026). */
export const STUDIO_DEFAULTS: StudioAppearanceSettings = Object.freeze({
  backdrop: 'white',
  fontName: '',
  tweaks: Object.freeze({}),
})

/**
 * Whether the Studio section differs from its defaults. The backdrop *choice*
 * does not count and Reset keeps it, as the terminal's theme choice is kept.
 * @param studio - the Studio section.
 * @returns true when the font or any backdrop adjustment is set.
 */
export function studioCustomised(studio: StudioAppearanceSettings): boolean {
  return JSON.stringify({ ...studio, backdrop: STUDIO_DEFAULTS.backdrop }) !== JSON.stringify(STUDIO_DEFAULTS)
}

/**
 * The Studio's backdrop under a settings section, ready to draw.
 * @param studio - the Studio section.
 * @returns the paint, or undefined when the Studio stays on the app theme.
 */
export function resolveStudioPaint(studio: StudioAppearanceSettings = STUDIO_DEFAULTS): StudioBackdropPaint | undefined {
  if (studio.backdrop === 'none') return undefined
  const backdrop = tweakedBackdrop(studioBackdrop(studio.backdrop).backdrop, studio.tweaks[studio.backdrop])
  return backdropPaint(backdrop, studio.fontName.trim() === '' ? undefined : fontStack(studio.fontName))
}

/** The global action colour for primary buttons and selection highlights (V0 ActionAppearance). */
export interface ActionAppearance {
  /** `solid` or `gradient`. */
  mode: 'solid' | 'gradient'
  /** Solid colour; empty keeps the theme accent. */
  colorHex: string
  /** Gradient angle in degrees. */
  angle: number
  /** Opacity 0–1. */
  opacity: number
  /** Gradient shape. */
  gradientType: GradientType
  /** Gradient stops; empty seeds from the theme accent. */
  gradientStops: GradientStop[]
}

/**
 * The chat title ("Kitchen quotes in Casa Madrigal") at the top of every
 * chat and terminal chat (JJ, 7 Oct 2026: its styling comes from the
 * appearance controls). The project name and "in" scale from `fontSize`.
 */
export interface ChatTitleAppearance {
  /** Font family; empty follows the Chat tab's font, then the interface font. */
  fontName: string
  /** The chat name's size in px. */
  fontSize: number
  /** Index into {@link FONT_WEIGHTS}; 0 (inherit) reads as the default 800. */
  fontWeight: number
  /** Text colour as `#RRGGBB`; empty follows the Chat tab's text colour. Terminal chats always use the terminal's own text colour. */
  colorHex: string
}

/** The title as designed (Paper, 7 Oct 2026): 36px extra-bold in the chat's own ink. */
export const CHAT_TITLE_DEFAULTS: ChatTitleAppearance = Object.freeze({
  fontName: '',
  fontSize: 36,
  fontWeight: 8,
  colorHex: '',
})

/**
 * The CSS weight a title weight index stands for.
 * @param index - index into {@link FONT_WEIGHTS}.
 * @returns the weight; `inherit` and an index out of range read as the designed 800.
 */
export function parseTitleWeight(index: number): string {
  const weight = FONT_WEIGHTS[index]
  return weight === undefined || weight === 'inherit' ? '800' : weight
}

/** The title size slider's range. */
export const CHAT_TITLE_SIZE_MIN = 18
export const CHAT_TITLE_SIZE_MAX = 56

/** Durable appearance section. */
export interface AppearanceSettings {
  /** Selected app preset. */
  preset: PresetId
  /** Interface font family; empty is the platform UI stack. */
  uiFont: string
  /** Interface size in points; 13 is the unscaled default. */
  uiSize: number
  /** The user's own ground colour as `#RRGGBB`, or empty for the preset's. */
  groundHex: string
  /** The action colour. */
  action: ActionAppearance
  /** The terminal grid's own appearance. */
  terminal: TerminalAppearanceSettings
  /** The Studio view's own appearance. */
  studio: StudioAppearanceSettings
  model: StudioAppearanceSettings
  grid: typeof GRID_DEFAULTS
  /** Per-surface overrides. */
  surfaces: Record<SurfaceId, SurfaceAppearance>
  /** Composer card opacity 0.3–1. */
  chatInputOpacity: number
  /** Composer shadow strength 0–0.8. */
  chatShadowOpacity: number
  /** Chat margins in px, 8–40. */
  chatMargin: number
  /** Document view margins in px, 0–64. */
  docMargin: number
  /** The chat title at the top of every chat. */
  chatTitle: ChatTitleAppearance
}

/** V0's interface size default (AppearanceDefaults.uiFontSize). */
export const DEFAULT_UI_SIZE = 13

/** V0's interface size range (Appearance ▸ Interface size slider). */
export const UI_SIZE_MIN = 10

/** Upper bound of the interface size slider. */
export const UI_SIZE_MAX = 18

/** An untouched surface. */
export const EMPTY_SURFACE: SurfaceAppearance = Object.freeze({
  fontName: '',
  fontSize: 0,
  fontWeight: 0,
  tracking: 0,
  lineSpacing: 0,
  textColorHex: '',
  bgMode: 'inherit',
  bgColorHex: '',
  gradientAngle: 90,
  bgOpacity: 1,
  bgGradientType: 'linear',
  bgGradientStops: [],
  scheme: '',
})

/** The theme's own action colour. */
export const EMPTY_ACTION: ActionAppearance = Object.freeze({
  mode: 'solid',
  colorHex: '',
  angle: 90,
  opacity: 1,
  gradientType: 'linear',
  gradientStops: [],
})

/** Defaults applied when the document has no override (V0 AppearanceDefaults). */
export const APPEARANCE_DEFAULTS: AppearanceSettings = Object.freeze({
  preset: 'idealize',
  uiFont: '',
  uiSize: DEFAULT_UI_SIZE,
  groundHex: '',
  action: EMPTY_ACTION,
  terminal: TERMINAL_DEFAULTS,
  studio: STUDIO_DEFAULTS,
  model: STUDIO_DEFAULTS,
  grid: GRID_DEFAULTS,
  surfaces: Object.freeze({
    sessions: EMPTY_SURFACE,
    files: EMPTY_SURFACE,
    chat: EMPTY_SURFACE,
    doc: EMPTY_SURFACE,
  }),
  chatInputOpacity: 1,
  chatShadowOpacity: 0.4,
  chatMargin: 18,
  docMargin: 14,
  chatTitle: CHAT_TITLE_DEFAULTS,
})

const GradientStopSchema: z<GradientStop> = z.object({
  colorHex: z.string().default('#888888'),
  location: z.number().min(0).max(1).default(0),
})

const SurfaceSchema: z<SurfaceAppearance> = z.object({
  fontName: z.string().default(''),
  fontSize: z.number().min(0).max(28).default(0),
  fontWeight: z.natural().max(9).default(0),
  tracking: z.number().min(-2).max(8).default(0),
  lineSpacing: z.number().min(0).max(16).default(0),
  textColorHex: z.string().default(''),
  bgMode: z.union([...FILL_MODES]).default('inherit'),
  bgColorHex: z.string().default(''),
  gradientAngle: z.number().min(0).max(360).default(90),
  bgOpacity: z.number().min(0).max(1).default(1),
  bgGradientType: z.union([...GRADIENT_TYPES]).default('linear'),
  bgGradientStops: z.array(GradientStopSchema).default([]),
  scheme: z.union(['', 'light', 'dark']).default(''),
})

/** One schema field per paper number dial, bounded by {@link PAPER_RANGES}; an absent dial stays absent. */
const paperNumbers = Object.fromEntries(
  Object.entries(PAPER_RANGES).map(([key, range]) => [key, z.number().min(range.min).max(range.max)]),
) as Record<PaperNumberKey, z<number>>

/** One free-text field per paper colour; a value that is not a hex colour is ignored when the paint is resolved. */
const paperColours = Object.fromEntries(PAPER_COLOURS.map(key => [key, z.string()])) as Record<keyof PaperColours, z<string>>

const PaperTweaksSchema = z.object({ ...paperNumbers, ...paperColours, crease: z.boolean(), grid: z.boolean() }) as z<PaperTweaks>

const TerminalSchema: z<TerminalAppearanceSettings> = z.object({
  theme: z.union([...TERMINAL_THEME_IDS]).default(TERMINAL_DEFAULTS.theme),
  bgHex: z.string().default(''),
  fontName: z.string().default(TERMINAL_DEFAULTS.fontName),
  fontSize: z.number().min(9).max(28).default(TERMINAL_DEFAULTS.fontSize),
  lineSpacing: z.number().min(1).max(3).default(TERMINAL_DEFAULTS.lineSpacing),
  letterSpacing: z.number().min(-4).max(8).default(TERMINAL_DEFAULTS.letterSpacing),
  margin: z.number().min(0).max(80).default(TERMINAL_DEFAULTS.margin),
  paper: z.dict(PaperTweaksSchema).default({}),
})

/** One schema field per backdrop number dial, bounded by {@link BACKDROP_RANGES}; an absent dial stays absent. */
const backdropNumbers = Object.fromEntries(
  Object.entries(BACKDROP_RANGES).map(([key, range]) => [key, z.number().min(range.min).max(range.max)]),
) as Record<BackdropNumberKey, z<number>>

/** One free-text field per backdrop colour; a value that is not a hex colour is ignored when the paint is resolved. */
const backdropColours = Object.fromEntries(BACKDROP_COLOURS.map(key => [key, z.string()])) as Record<keyof BackdropColours, z<string>>

const BackdropTweaksSchema = z.object({ ...backdropNumbers, ...backdropColours, floor: z.boolean() }) as z<BackdropTweaks>

const StudioSchema: z<StudioAppearanceSettings> = z.object({
  backdrop: z.union([...STUDIO_BACKDROP_CHOICES]).default(STUDIO_DEFAULTS.backdrop),
  fontName: z.string().default(''),
  tweaks: z.dict(BackdropTweaksSchema).default({}),
})

const ChatTitleSchema: z<ChatTitleAppearance> = z.object({
  fontName: z.string().default(''),
  fontSize: z.number().min(CHAT_TITLE_SIZE_MIN).max(CHAT_TITLE_SIZE_MAX).default(CHAT_TITLE_DEFAULTS.fontSize),
  fontWeight: z.natural().max(9).default(CHAT_TITLE_DEFAULTS.fontWeight),
  colorHex: z.string().default(''),
})

const ActionSchema: z<ActionAppearance> = z.object({
  mode: z.union(['solid', 'gradient']).default('solid'),
  colorHex: z.string().default(''),
  angle: z.number().min(0).max(360).default(90),
  opacity: z.number().min(0).max(1).default(1),
  gradientType: z.union([...GRADIENT_TYPES]).default('linear'),
  gradientStops: z.array(GradientStopSchema).default([]),
})

/** Durable schema; also the wire envelope the browser scope validates against. */
export const AppearanceSettingsSchema: z<AppearanceSettings> = z.object({
  preset: z.union([...PRESETS]).default(APPEARANCE_DEFAULTS.preset),
  uiFont: z.string().default(''),
  uiSize: z.number().min(UI_SIZE_MIN).max(UI_SIZE_MAX).default(DEFAULT_UI_SIZE),
  groundHex: z.string().default(''),
  action: ActionSchema.default({ ...EMPTY_ACTION }),
  terminal: TerminalSchema.default({ ...TERMINAL_DEFAULTS }),
  model: StudioSchema.default({ ...STUDIO_DEFAULTS }),
  grid: z.object({
    colour: z.string().default(''),
    opacity: z.number().min(0).max(100).default(16),
    spacing: z.number().min(25).max(180).default(78),
    width: z.number().min(0.25).max(3).default(1),
    horizon: z.number().min(10).max(85).default(48),
    centre: z.number().min(0).max(100).default(50),
    depth: z.number().min(1).max(14).default(5),
    fade: z.number().min(0).max(95).default(35),
  }).default({ ...GRID_DEFAULTS }),
  studio: StudioSchema.default({ ...STUDIO_DEFAULTS }),
  surfaces: z.object({
    sessions: SurfaceSchema.default({ ...EMPTY_SURFACE }),
    files: SurfaceSchema.default({ ...EMPTY_SURFACE }),
    chat: SurfaceSchema.default({ ...EMPTY_SURFACE }),
    doc: SurfaceSchema.default({ ...EMPTY_SURFACE }),
  }).default({
    sessions: { ...EMPTY_SURFACE },
    files: { ...EMPTY_SURFACE },
    chat: { ...EMPTY_SURFACE },
    doc: { ...EMPTY_SURFACE },
  }),
  chatInputOpacity: z.number().min(0.3).max(1).default(APPEARANCE_DEFAULTS.chatInputOpacity),
  chatShadowOpacity: z.number().min(0).max(0.8).default(APPEARANCE_DEFAULTS.chatShadowOpacity),
  chatMargin: z.number().min(8).max(40).default(APPEARANCE_DEFAULTS.chatMargin),
  docMargin: z.number().min(0).max(64).default(APPEARANCE_DEFAULTS.docMargin),
  chatTitle: ChatTitleSchema.default({ ...CHAT_TITLE_DEFAULTS }),
})

/** The platform UI stack ui-theme's base sheet declares (what an empty `uiFont` means). */
export const SYSTEM_FONT_STACK = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif"

/**
 * A CSS font-family value for a family name, quoted and followed by the
 * platform stack so a missing face degrades to the default.
 * @param family - font family name; empty means the platform stack.
 * @returns the font-family value.
 */
export function fontStack(family: string): string {
  const trimmed = family.trim()
  if (trimmed === '') return SYSTEM_FONT_STACK
  return `${JSON.stringify(trimmed)}, ${SYSTEM_FONT_STACK}`
}

/**
 * The zoom factor an interface size maps to: V0 scaled every interface font
 * by `uiFontSize / 13`; the web shell scales its root the same way.
 * @param uiSize - interface size in points.
 * @returns the scale factor, 1 at the default.
 */
export function uiScale(uiSize: number): number {
  return Math.round((uiSize / DEFAULT_UI_SIZE) * 1000) / 1000
}

/**
 * Whether a surface override differs from "inherit everything".
 * @param surface - the override.
 * @returns true when any field is set.
 */
export function surfaceCustomised(surface: SurfaceAppearance): boolean {
  return JSON.stringify(surface) !== JSON.stringify(EMPTY_SURFACE)
}

/**
 * Whether the action colour differs from the theme's own.
 * @param action - the action appearance.
 * @returns true when any field is set.
 */
export function actionCustomised(action: ActionAppearance): boolean {
  return JSON.stringify(action) !== JSON.stringify(EMPTY_ACTION)
}
