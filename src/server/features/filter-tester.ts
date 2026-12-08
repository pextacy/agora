// Feature "filter-tester": a moderator-only sandbox for the answer filter. The text runs through
// the real functions used on answers: filterAnswer (src/server/moderation.ts, which checks length,
// then personal info, then blocked terms) and the custom blocklist matcher from the reports
// feature, read fresh so a just-saved entry is tested at once. The tested text is never stored or
// logged. Rate-limited per moderator.
import {redis} from '@devvit/web/server'
import {answerKey, cleanDisplay} from '../../cluster/index.ts'
import {
  FILTER_TEST_MAX,
  FILTER_TESTER_ID,
  type FilterRuleView,
  FilterTesterEndpoint,
  type FilterTesterExtras,
  type FilterTestRsp,
} from '../../shared/features/filter-tester.ts'
import {limits} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {
  type CompiledEntry,
  compileEntry,
  getBlocklist,
  matchBlocklist,
} from './reports-blocklist.ts'

const P = `agora:f:${FILTER_TESTER_ID}`
/** Tests per moderator per minute. */
export const TESTS_PER_MINUTE = 30

export const FTK = {
  /** string counter with TTL: per-minute bucket. */
  rate: (userId: string, minute: number) => `${P}:rl:${userId}:${minute}`,
} as const

/** Runs every rule in the order answers meet them. Pure apart from the blocklist argument. */
export function explain(
  raw: string,
  blocklist: readonly CompiledEntry[],
  answerMax: number = limits.answerMaxLength,
): FilterTestRsp {
  const cleaned = cleanDisplay(raw)
  const rules: FilterRuleView[] = []
  // Content rules judged without the length cap, so a long text still shows its content verdict.
  const content = filterAnswer(raw, Number.MAX_SAFE_INTEGER)
  const n = [...cleaned].length
  const tooLong = n > answerMax
  const empty = !content.ok && content.code === 'empty'
  rules.push({
    id: 'length',
    label: `Length (max ${answerMax})`,
    result: empty || tooLong ? 'block' : 'pass',
    detail: empty
      ? 'No letters or digits left after cleanup.'
      : tooLong
        ? `${n} characters. Too long for an answer.`
        : `${n} characters.`,
  })
  const pii =
    !content.ok &&
    content.code === 'blocked' &&
    content.reason.startsWith('Personal info')
  rules.push({
    id: 'personal_info',
    label: 'Personal info',
    result: empty ? 'skip' : pii ? 'block' : 'pass',
    detail: empty
      ? 'Not checked: nothing to read.'
      : pii
        ? 'Looks like a link, email, username, phone number or address.'
        : 'No links, emails, usernames or numbers found.',
  })
  const term = !content.ok && content.code === 'blocked' && !pii
  rules.push({
    id: 'blocked_terms',
    label: 'Built-in word list',
    result: empty || pii ? 'skip' : term ? 'block' : 'pass',
    detail:
      empty || pii
        ? 'Not checked: an earlier rule already blocks it.'
        : term
          ? 'Matches a slur, hate, sexual or violent term (including disguised spellings).'
          : 'No listed terms found.',
  })
  const hit = content.ok ? matchBlocklist(content.clean, blocklist) : null
  rules.push({
    id: 'custom_blocklist',
    label: 'Your blocklist',
    result: !content.ok ? 'skip' : hit ? 'block' : 'pass',
    detail: !content.ok
      ? 'Not checked: an earlier rule already blocks it.'
      : hit
        ? `Matches your entry "${hit.text}".`
        : blocklist.length === 0
          ? 'Your blocklist is empty.'
          : `No match among ${blocklist.length} ${blocklist.length === 1 ? 'entry' : 'entries'}.`,
  })
  const blocked = rules.some(r => r.result === 'block')
  return {
    cleaned,
    groupKey: content.ok ? answerKey(content.clean) : '',
    verdict: blocked ? 'blocked' : 'allowed',
    rules,
    answerMax,
  }
}

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username)
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  if (!(await isModerator(req.username)))
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can test the filter.',
    )
  const key = FTK.rate(req.userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > TESTS_PER_MINUTE)
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many tests. Try again in a minute.',
    )
  return req.userId
}

registerRoute(FilterTesterEndpoint.Test, 'POST', async req => {
  await requireMod(req)
  const text = req.body.text
  if (typeof text !== 'string' || !text.trim())
    throw new FeatureError(400, 'empty', 'Type something to test.')
  if (text.length > FILTER_TEST_MAX)
    throw new FeatureError(
      400,
      'too_long',
      `Test up to ${FILTER_TEST_MAX} characters at a time.`,
    )
  const blocklist = (await getBlocklist())
    .map(compileEntry)
    .filter((e): e is CompiledEntry => e !== null)
  return explain(text, blocklist)
})

onStateExtras(FILTER_TESTER_ID, async c => {
  if (!c.userId || !(await c.isMod())) return undefined
  const out: FilterTesterExtras = {isMod: true}
  return out
})
