// Feature "speech": spoken announcements are produced entirely on the client (speechSynthesis);
// the server only keeps an optional per-user copy of the speech settings so they follow a
// logged-in player to a new device. Settings are validated strictly, writes are rate-limited,
// and the stored copy expires after userDataTtlSeconds (refreshed on every save).
import {redis} from '@devvit/web/server'
import {
  parseSpeechPrefs,
  type SpeechPrefs,
  type SpeechResetRsp,
  type SpeechSaveRsp,
  type SpeechSyncView,
  sanitizeSpeechPrefs,
} from '../../shared/features/speech.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onStateExtras, registerRoute} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'speech'
/** Settings writes (save + reset) allowed per user per minute. */
export const WRITES_PER_MINUTE = 20

export const SK = {
  /** string: JSON StoredSpeech for one user. TTL userDataTtlSeconds, refreshed on save. */
  prefs: (userId: string) => `agora:f:speech:prefs:${userId}`,
  /** string counter with TTL: per-minute write bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:speech:rl:${userId}:${minute}`,
}

export type StoredSpeech = {p: SpeechPrefs; at: number}

const EMPTY: SpeechSyncView = {prefs: null, updatedAt: null}

/** Parses the stored JSON; anything malformed reads as "nothing stored". */
export function parseStored(
  raw: string | null | undefined,
): StoredSpeech | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredSpeech> | null
    if (!v || typeof v !== 'object' || !v.p || typeof v.p !== 'object') {
      return null
    }
    const at = typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0
    return {p: sanitizeSpeechPrefs(v.p), at}
  } catch (err) {
    console.error('speech: bad JSON in redis', err)
    return null
  }
}

function toView(s: StoredSpeech | null): SpeechSyncView {
  return s ? {prefs: s.p, updatedAt: s.at || null} : {...EMPTY}
}

async function readStored(userId: string): Promise<StoredSpeech | null> {
  return parseStored(await redis.get(SK.prefs(userId)))
}

/** Atomic per-minute counter; true when this write is over the limit. */
async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = SK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > WRITES_PER_MINUTE
}

async function checkRate(userId: string, now: number): Promise<void> {
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many changes. Try again in a minute.',
    )
  }
}

registerRoute('api/f/speech/prefs', 'GET', async req => {
  const userId = requireUser(req, 'sync your speech settings')
  return toView(await readStored(userId)) satisfies SpeechSyncView
})

registerRoute('api/f/speech/save', 'POST', async req => {
  const userId = requireUser(req, 'sync your speech settings')
  const parsed = parseSpeechPrefs(req.body)
  if (!parsed.ok) throw new FeatureError(400, 'empty', parsed.error)
  const now = Date.now()
  await checkRate(userId, now)
  const stored: StoredSpeech = {p: parsed.prefs, at: now}
  await redis.set(SK.prefs(userId), JSON.stringify(stored), {
    expiration: new Date(now + userDataTtlSeconds * 1000),
  })
  return toView(stored) satisfies SpeechSaveRsp
})

registerRoute('api/f/speech/reset', 'POST', async req => {
  const userId = requireUser(req, 'sync your speech settings')
  await checkRate(userId, Date.now())
  await redis.del(SK.prefs(userId))
  return {reset: true} satisfies SpeechResetRsp
})

// One GET per state load, only for logged-in players with something stored.
onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  try {
    const s = await readStored(c.userId)
    return s ? toView(s) : undefined
  } catch (err) {
    console.error('speech: state extras failed', err)
    return undefined
  }
})
