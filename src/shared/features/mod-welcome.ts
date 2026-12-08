// Moderator welcome (feature "mod-welcome"): moderators write a short plain-text welcome shown
// once to first-time players. Contract for the routes below and StateRsp.extras['mod-welcome'].

export const MOD_WELCOME_ID = 'mod-welcome'

export const ModWelcomeEndpoint = {
  /** POST ModWelcomeSaveReq -> ModWelcomeSaveRsp (mods only). */
  Save: 'api/f/mod-welcome/save',
  /** POST {} -> ModWelcomeClearRsp (mods only). */
  Clear: 'api/f/mod-welcome/clear',
  /** POST {} -> {ok: true}: the player has read the welcome. */
  Seen: 'api/f/mod-welcome/seen',
} as const

export const WELCOME_TEXT_MIN = 10
export const WELCOME_TEXT_MAX = 280
/** Paragraph breaks kept at most (more are joined into the last paragraph). */
export const WELCOME_LINES_MAX = 4

export type ModWelcomeView = {
  /** Changes every time a moderator saves. */
  id: string
  text: string
  updatedAt: number
}

/**
 * StateRsp.extras['mod-welcome']. `welcome` is only sent to first-time players; `current` is only
 * sent to moderators (to prefill the editor). `isMod` is a UI hint; routes re-check.
 */
export type ModWelcomeExtras = {
  isMod: boolean
  welcome: ModWelcomeView | null
  current: ModWelcomeView | null
}

export type ModWelcomeSaveReq = {text: string}
export type ModWelcomeSaveRsp = {welcome: ModWelcomeView}
export type ModWelcomeClearRsp = {cleared: boolean}

// Every control character except \n, plus zero-width and bidi marks.
const CONTROL_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/**
 * Plain text only: control and invisible characters dropped, spaces collapsed, at most
 * WELCOME_LINES_MAX paragraphs (blank lines between paragraphs are dropped).
 */
export function cleanWelcomeText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const lines = raw
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map(l => l.replace(CONTROL_RE, ' '))
    .map(l => l.replace(/\s+/gu, ' ').trim())
    .filter(l => l.length > 0)
  if (lines.length > WELCOME_LINES_MAX) {
    const head = lines.slice(0, WELCOME_LINES_MAX - 1)
    head.push(lines.slice(WELCOME_LINES_MAX - 1).join(' '))
    return head.join('\n')
  }
  return lines.join('\n')
}

/** Length/shape problem with a cleaned welcome, or null when it can be saved. */
export function welcomeShapeError(clean: string): string | null {
  const n = [...clean].length
  if (n === 0) return 'Write a welcome message first.'
  if (n < WELCOME_TEXT_MIN)
    return `Make it at least ${WELCOME_TEXT_MIN} characters.`
  if (n > WELCOME_TEXT_MAX)
    return `Keep it to ${WELCOME_TEXT_MAX} characters or fewer.`
  return null
}

function isView(v: unknown): v is ModWelcomeView {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return (
    typeof o.id === 'string' &&
    typeof o.text === 'string' &&
    typeof o.updatedAt === 'number'
  )
}

export function isModWelcomeExtras(v: unknown): v is ModWelcomeExtras {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return (
    typeof o.isMod === 'boolean' &&
    (o.welcome === null || isView(o.welcome)) &&
    (o.current === null || isView(o.current))
  )
}
