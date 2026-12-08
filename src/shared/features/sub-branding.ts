// Subreddit branding (feature "sub-branding"): moderators pick an accent colour from a fixed
// palette and an optional subtitle under the game title. Contract for the save route and
// StateRsp.extras['sub-branding'], plus the palette and its contrast maths (tests check every
// colour against both themes).

export const SUB_BRANDING_ID = 'sub-branding'

export const SubBrandingEndpoint = {
  /** POST SubBrandingSaveReq -> SubBrandingSaveRsp (mods only). */
  Save: 'api/f/sub-branding/save',
} as const

export const SUBTITLE_MAX = 60

/** One theme's colours: accent (text/buttons), ink on the accent, and a pale wash. */
export type AccentTones = {accent: string; ink: string; wash: string}
export type AccentDef = {label: string; light: AccentTones; dark: AccentTones}

/** The game's own palette first; it is the default and needs no overrides. */
export const DEFAULT_ACCENT = 'verdigris'

export const ACCENTS = {
  verdigris: {
    label: 'Verdigris',
    light: {accent: '#0d6b5b', ink: '#ffffff', wash: '#e4f1ed'},
    dark: {accent: '#3fb59d', ink: '#06201a', wash: '#15302a'},
  },
  terracotta: {
    label: 'Terracotta',
    light: {accent: '#a8461f', ink: '#ffffff', wash: '#f6e3d7'},
    dark: {accent: '#e5875e', ink: '#1a120c', wash: '#3d2a20'},
  },
  aegean: {
    label: 'Aegean blue',
    light: {accent: '#1f5f99', ink: '#ffffff', wash: '#dde8f3'},
    dark: {accent: '#7fb6ea', ink: '#0d1620', wash: '#1e2b3a'},
  },
  pine: {
    label: 'Pine',
    light: {accent: '#1d6b52', ink: '#ffffff', wash: '#d8ece4'},
    dark: {accent: '#6fcfa9', ink: '#0a1a14', wash: '#1b3029'},
  },
  plum: {
    label: 'Plum',
    light: {accent: '#7a3d7f', ink: '#ffffff', wash: '#efe0f0'},
    dark: {accent: '#d39ad8', ink: '#1c0f1d', wash: '#33233a'},
  },
  indigo: {
    label: 'Indigo',
    light: {accent: '#4a47a3', ink: '#ffffff', wash: '#e3e2f5'},
    dark: {accent: '#a9a6f2', ink: '#12112a', wash: '#26253f'},
  },
  bronze: {
    label: 'Bronze',
    light: {accent: '#7d5a17', ink: '#ffffff', wash: '#f1e6cf'},
    dark: {accent: '#d8b36a', ink: '#1a140a', wash: '#3a3020'},
  },
  slate: {
    label: 'Slate',
    light: {accent: '#475569', ink: '#ffffff', wash: '#e4e7ec'},
    dark: {accent: '#a7b4c8', ink: '#11151b', wash: '#2a3038'},
  },
} as const satisfies Record<string, AccentDef>

export type AccentId = keyof typeof ACCENTS

export const ACCENT_IDS = Object.keys(ACCENTS) as AccentId[]

export function isAccentId(v: unknown): v is AccentId {
  return typeof v === 'string' && Object.hasOwn(ACCENTS, v)
}

export type SubBrandingView = {accent: AccentId; subtitle: string}

/** StateRsp.extras['sub-branding']: sent when branding is set, or to moderators. */
export type SubBrandingExtras = SubBrandingView & {isMod: boolean}

export type SubBrandingSaveReq = {accent: string; subtitle: string}
export type SubBrandingSaveRsp = {branding: SubBrandingView}

// Control characters, zero-width and bidi marks.
const CONTROL_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/** One line of plain text, spaces collapsed. */
export function cleanSubtitle(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(CONTROL_RE, ' ').replace(/\s+/gu, ' ').trim()
}

export function subtitleError(clean: string): string | null {
  if ([...clean].length > SUBTITLE_MAX)
    return `Keep the subtitle to ${SUBTITLE_MAX} characters or fewer.`
  return null
}

export function isSubBrandingExtras(v: unknown): v is SubBrandingExtras {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return (
    isAccentId(o.accent) &&
    typeof o.subtitle === 'string' &&
    typeof o.isMod === 'boolean'
  )
}

// ------------------------------------------------------------------ contrast (WCAG 2.x)

function channel(c: number): number {
  const s = c / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

/** Relative luminance of a #rrggbb colour (NaN for anything else). */
export function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!m) return Number.NaN
  const [r, g, b] = [m[1], m[2], m[3]].map(x =>
    channel(Number.parseInt(x ?? '', 16)),
  )
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0)
}

export function contrastRatio(a: string, b: string): number {
  const la = luminance(a)
  const lb = luminance(b)
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return (hi + 0.05) / (lo + 0.05)
}
