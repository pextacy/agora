// Inbox (feature "inbox"): an in-app notification list per player. Other features push events
// with the server helper pushInbox(); incoming duel challenges for today are read from the duels
// feature's own records. Contract for GET api/f/inbox/list, POST api/f/inbox/read-all and
// StateRsp.extras.inbox.

export const INBOX_ID = 'inbox'

export const InboxEndpoint = {
  /** GET -> InboxListRsp (newest first). */
  List: 'api/f/inbox/list',
  /** POST -> InboxReadAllRsp. Marks everything up to now as read. */
  ReadAll: 'api/f/inbox/read-all',
} as const

/** Most stored items per player; older ones are dropped on push. */
export const INBOX_MAX = 50

export const INBOX_KINDS = [
  'shout-out',
  'freeze-gift',
  'duel',
  'crowd-favourite',
] as const
export type InboxKind = (typeof INBOX_KINDS)[number]

/** One inbox event. Only what the recipient may see: sender name, never ids. */
export type InboxItem = {
  id: string
  kind: InboxKind
  /** Epoch ms. */
  at: number
  /** Username of the player who caused it, or null (e.g. crowd votes). */
  from: string | null
  /** Kind-specific text: the kudos label, the answer text... */
  text: string
  /** Kind-specific number (crowd-favourite rank), or null. */
  n: number | null
}

export type InboxEntry = InboxItem & {unread: boolean}

export type InboxListRsp = {items: InboxEntry[]; unread: number}
export type InboxReadAllRsp = {unread: 0}

/** StateRsp.extras.inbox */
export type InboxExtras = {loggedIn: boolean; unread: number}

export function isInboxKind(v: unknown): v is InboxKind {
  return typeof v === 'string' && (INBOX_KINDS as readonly string[]).includes(v)
}

/** Plain-language line for one item. */
export function inboxLine(item: InboxItem): string {
  const who = item.from ? `u/${item.from}` : 'Someone'
  switch (item.kind) {
    case 'shout-out':
      return `${who} sent you a shout-out: ${item.text}.`
    case 'freeze-gift':
      return `${who} gave you a streak freeze.`
    case 'duel':
      return `${who} challenged you to a duel on today’s board.`
    case 'crowd-favourite':
      return item.n !== null && item.n > 0
        ? `Your answer “${item.text}” was crowd favourite #${item.n}.`
        : `Your answer “${item.text}” was a crowd favourite.`
  }
}

/** Short relative time: "now", "5m", "3h", "2d". */
export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000))
  if (s < 60) return 'now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const hr = Math.floor(m / 60)
  if (hr < 24) return `${hr}h`
  return `${Math.floor(hr / 24)}d`
}
