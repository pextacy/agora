// Feature "inbox": per-player notification list. Features call pushInbox(userId, item) (never
// throws); items live in a capped zset scored by time. Incoming duel challenges for today are
// read straight from the duels feature's records so they need no extra writes. A "seen" mark
// (epoch ms) decides what is unread; POST read-all moves it to now.
import {randomUUID} from 'node:crypto'
import {redis} from '@devvit/web/server'
import {
  INBOX_ID,
  INBOX_MAX,
  InboxEndpoint,
  type InboxEntry,
  type InboxExtras,
  type InboxItem,
  type InboxListRsp,
  type InboxReadAllRsp,
  isInboxKind,
} from '../../shared/features/inbox.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {DK, parseDuel} from './duels.ts'

const ID = INBOX_ID
/** Inbox requests per user per minute. */
const REQS_PER_MINUTE = 30
/** Longest text kept on an item (answers are 30 chars, kudos labels shorter). */
const TEXT_MAX = 60
const NAME_MAX = 32

export const IK = {
  /** zset: JSON InboxItem -> at. TTL userDataTtlSeconds, capped at INBOX_MAX. */
  items: (userId: string) => `agora:f:inbox:items:${userId}`,
  /** string: epoch ms up to which items count as read. TTL userDataTtlSeconds. */
  seen: (userId: string) => `agora:f:inbox:seen:${userId}`,
  rate: (userId: string, minute: number) =>
    `agora:f:inbox:rl:${userId}:${minute}`,
} as const

export type InboxPush = Omit<InboxItem, 'id' | 'at'> & {at?: number}

// ------------------------------------------------------------------ pure helpers

function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim().replace(/^u\//i, '')
  return /^[A-Za-z0-9_-]{1,32}$/.test(t) ? t.slice(0, NAME_MAX) : null
}

/** Parses a stored item; null for anything malformed. */
export function parseItem(raw: string | null | undefined): InboxItem | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<InboxItem> | null
    if (
      !v ||
      typeof v !== 'object' ||
      typeof v.id !== 'string' ||
      !isInboxKind(v.kind) ||
      typeof v.at !== 'number' ||
      !Number.isFinite(v.at)
    ) {
      return null
    }
    return {
      id: v.id,
      kind: v.kind,
      at: v.at,
      from: cleanName(v.from),
      text: typeof v.text === 'string' ? v.text.slice(0, TEXT_MAX) : '',
      n: typeof v.n === 'number' && Number.isFinite(v.n) ? v.n : null,
    }
  } catch {
    return null
  }
}

/** Newest first, unread flag from the seen mark, capped at INBOX_MAX. */
export function toEntries(
  items: readonly InboxItem[],
  seen: number,
): InboxEntry[] {
  return [...items]
    .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1))
    .slice(0, INBOX_MAX)
    .map(i => ({...i, unread: i.at > seen}))
}

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`inbox: expire ${key} failed`, err)
  }
}

/**
 * Adds an item to `userId`'s inbox. Never throws: a failed notification must not fail the
 * action that caused it. Returns false when nothing was stored.
 */
export async function pushInbox(
  userId: string,
  item: InboxPush,
): Promise<boolean> {
  try {
    if (!userId || !isInboxKind(item.kind)) return false
    const at =
      typeof item.at === 'number' && Number.isFinite(item.at)
        ? item.at
        : Date.now()
    const stored: InboxItem = {
      id: `${at.toString(36)}-${randomUUID().slice(0, 8)}`,
      kind: item.kind,
      at,
      from: cleanName(item.from),
      text: String(item.text ?? '').slice(0, TEXT_MAX),
      n: typeof item.n === 'number' && Number.isFinite(item.n) ? item.n : null,
    }
    const key = IK.items(userId)
    await redis.zAdd(key, {member: JSON.stringify(stored), score: at})
    await expireSafe(key)
    const n = await redis.zCard(key)
    if (n > INBOX_MAX) {
      const old = await redis.zRange(key, 0, n - INBOX_MAX - 1, {by: 'rank'})
      if (old.length > 0) {
        await redis.zRem(
          key,
          old.map(o => o.member),
        )
      }
    }
    return true
  } catch (err) {
    console.error(`inbox: push for ${userId} failed`, err)
    return false
  }
}

async function storedItems(userId: string): Promise<InboxItem[]> {
  const rows = await redis.zRange(IK.items(userId), 0, INBOX_MAX - 1, {
    by: 'rank',
    reverse: true,
  })
  return rows
    .map(r => parseItem(r.member))
    .filter((i): i is InboxItem => i !== null)
}

/** Today's open challenges sent to `username`, as inbox items (read-only view of duels data). */
async function duelItems(
  username: string,
  currentDay: number,
): Promise<InboxItem[]> {
  const me = username.toLowerCase()
  try {
    const rows = await redis.zRange(DK.index(me), 0, INBOX_MAX - 1, {
      by: 'rank',
      reverse: true,
    })
    const ids = rows
      .map(r => r.member)
      .filter(id => id.startsWith(`${currentDay}-`))
      .slice(0, 20)
    const duels = await Promise.all(
      ids.map(async id => parseDuel(await redis.get(DK.duel(id)))),
    )
    const out: InboxItem[] = []
    for (const d of duels) {
      if (!d || d.withdrawnBy) continue
      if (d.to.toLowerCase() !== me || d.from.toLowerCase() === me) continue
      out.push({
        id: `duel-${d.id}`,
        kind: 'duel',
        at: d.createdAt,
        from: cleanName(d.from),
        text: '',
        n: null,
      })
    }
    return out
  } catch (err) {
    console.error('inbox: reading duels failed', err)
    return []
  }
}

async function readSeen(userId: string): Promise<number> {
  const n = Number((await redis.get(IK.seen(userId))) ?? '0')
  return Number.isFinite(n) && n > 0 ? n : 0
}

async function loadInbox(
  userId: string,
  username: string | null,
  currentDay: number,
): Promise<InboxListRsp> {
  const [stored, duels, seen] = await Promise.all([
    storedItems(userId),
    username ? duelItems(username, currentDay) : Promise.resolve([]),
    readSeen(userId),
  ])
  const items = toEntries([...stored, ...duels], seen)
  return {items, unread: items.filter(i => i.unread).length}
}

async function rateLimited(userId: string): Promise<boolean> {
  const key = IK.rate(userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > REQS_PER_MINUTE
}

async function guard(req: FeatureReq): Promise<string> {
  if (!req.userId) {
    throw new FeatureError(401, 'login_required', 'Log in to see your inbox.')
  }
  if (await rateLimited(req.userId)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  return req.userId
}

// ------------------------------------------------------------------ routes

registerRoute(InboxEndpoint.List, 'GET', async req => {
  const userId = await guard(req)
  return await loadInbox(userId, req.username, req.currentDay)
})

registerRoute(InboxEndpoint.ReadAll, 'POST', async req => {
  const userId = await guard(req)
  const [stored, duels] = await Promise.all([
    storedItems(userId),
    req.username
      ? duelItems(req.username, req.currentDay)
      : Promise.resolve([]),
  ])
  // Never move the mark backwards, and cover items stamped slightly in the future.
  const latest = Math.max(
    Date.now(),
    await readSeen(userId),
    ...stored.map(i => i.at),
    ...duels.map(i => i.at),
  )
  await redis.set(IK.seen(userId), String(latest))
  await expireSafe(IK.seen(userId))
  const rsp: InboxReadAllRsp = {unread: 0}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) {
    const out: InboxExtras = {loggedIn: false, unread: 0}
    return out
  }
  const {unread} = await loadInbox(c.userId, c.username, c.currentDay)
  const out: InboxExtras = {loggedIn: true, unread}
  return out
})
