// Mod announcements (feature "mod-announcements"): contract for the announcement routes and the
// extras payload in StateRsp.extras['mod-announcements']. A moderator posts one short announcement
// at a time (text, optional reddit.com link, expiry 1-7 days); players see it as a dismissible
// banner under the header. Dismissals are stored on the device by announcement id.

export const ModAnnouncementsEndpoint = {
  /** GET: the active announcement (same shape as the state extras). */
  Current: 'api/f/mod-announcements/current',
  /** POST ModAnnouncementPostReq -> ModAnnouncementPostRsp (moderators only). */
  Post: 'api/f/mod-announcements/post',
  /** POST ModAnnouncementClearReq -> ModAnnouncementClearRsp (moderators only). */
  Clear: 'api/f/mod-announcements/clear',
} as const

export const ANNOUNCEMENT_TEXT_MIN = 3
export const ANNOUNCEMENT_TEXT_MAX = 200
export const ANNOUNCEMENT_LINK_MAX = 300
export const ANNOUNCEMENT_DAYS_MIN = 1
export const ANNOUNCEMENT_DAYS_MAX = 7
export const ANNOUNCEMENT_DAYS_DEFAULT = 3

/** An announcement as players see it. */
export type ModAnnouncementView = {
  id: string
  text: string
  /** Canonical https://…reddit.com/… URL, or null. */
  link: string | null
  createdAt: number
  /** Epoch ms after which the banner is no longer shown. */
  expiresAt: number
}

/** StateRsp.extras['mod-announcements'] and the GET current response. */
export type ModAnnouncementsExtras = {
  announcement: ModAnnouncementView | null
  /** UI hint only: every mod route re-checks on the server. */
  isMod: boolean
}

export type ModAnnouncementPostReq = {
  text: string
  link?: string
  days: number
}
export type ModAnnouncementPostRsp = {announcement: ModAnnouncementView}

export type ModAnnouncementClearReq = {id: string}
export type ModAnnouncementClearRsp = {cleared: true}

/** Ids are `<base36 time>-<4 base36 chars>`. */
export const ANNOUNCEMENT_ID_RE = /^[a-z0-9]{4,16}-[a-z0-9]{4}$/

/** Hosts a link may point to: reddit.com itself or any subdomain (www, old, new, sh...). */
export function isRedditHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  return h === 'reddit.com' || h.endsWith('.reddit.com')
}

/**
 * Validates an optional announcement link. '' / whitespace / undefined -> null (no link).
 * A reddit.com URL (http or https, scheme optional) -> its canonical https form.
 * Anything else (other hosts, credentials, ports, javascript:, too long) -> 'invalid'.
 */
export function normaliseRedditLink(raw: unknown): string | null | 'invalid' {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') return 'invalid'
  const s = raw.trim()
  if (s === '') return null
  if (s.length > ANNOUNCEMENT_LINK_MAX || /\s/.test(s)) return 'invalid'
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return 'invalid'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'invalid'
  if (url.username || url.password || url.port) return 'invalid'
  if (!isRedditHost(url.hostname)) return 'invalid'
  url.protocol = 'https:'
  const out = url.toString()
  return out.length > ANNOUNCEMENT_LINK_MAX ? 'invalid' : out
}

/** Runtime shape check for the extras payload (the client never trusts unknown data). */
export function isModAnnouncementsExtras(
  v: unknown,
): v is ModAnnouncementsExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<ModAnnouncementsExtras>
  if (typeof x.isMod !== 'boolean') return false
  if (x.announcement === null) return true
  const a = x.announcement as Partial<ModAnnouncementView> | undefined
  return (
    !!a &&
    typeof a.id === 'string' &&
    typeof a.text === 'string' &&
    (a.link === null ||
      (typeof a.link === 'string' && normaliseRedditLink(a.link) === a.link)) &&
    typeof a.createdAt === 'number' &&
    typeof a.expiresAt === 'number'
  )
}

/** Most recent dismissed ids kept on the device. */
export const DISMISSED_KEEP = 20

/** Adds `id` to a dismissed list (deduplicated, newest last, capped). */
export function addDismissed(list: unknown, id: string): string[] {
  const prev = Array.isArray(list)
    ? list.filter((x): x is string => typeof x === 'string' && x !== id)
    : []
  return [...prev, id].slice(-DISMISSED_KEEP)
}
