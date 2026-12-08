// Feature "weekly-recap":
//  35. Weekly recap post — a Sunday 01:00 UTC scheduler task (and a mod menu item) submits a
//      text post summarising the last 7 boards; subreddit setting to disable; idempotent per covered range of days.
//  36. Community personality card — GET api/f/weekly-recap/card for the "Our Agora" modal.
import {context, reddit, redis, settings} from '@devvit/web/server'
import type {UiResponse} from '@devvit/web/shared'
import {
  RECAP_DAYS,
  type RecapDay,
  type RecapPostInfo,
  type WeeklyRecapExtras,
  type WeeklyRecapRsp,
} from '../../shared/features/weekly-recap.ts'
import {getBoard} from '../board.ts'
import {getCurrentDay, getDayMeta, seedFor} from '../days.ts'
import {getGuess} from '../guess.ts'
import {FeatureError, onStateExtras, registerRoute} from '../hooks.ts'
import {K} from '../keys.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {isCustomBlocked} from './reports-blocklist.ts'
import {postUrl} from './util.ts'
import {
  consensusOf,
  highlights,
  personality,
  recapBody,
  recapTitle,
} from './weekly-recap-build.ts'

const ID = 'weekly-recap'
/** Subreddit setting (fragment) that turns the weekly post on/off. */
const SETTING_ENABLED = 'weeklyRecapPosts'

const RK = {
  /**
   * string: 'pending' while posting, then JSON RecapPostInfo. One per recap end day
   * (`toDay`), so the scheduler and the mod menu can never post the same week twice.
   */
  postedFor: (toDay: number) => `agora:f:${ID}:posted-to:${toDay}`,
  /** string: JSON RecapPostInfo of the latest recap post. */
  last: `agora:f:${ID}:last`,
} as const

const postedTtlSeconds = 400 * 24 * 60 * 60
const pendingTtlMs = 5 * 60_000
const promptMax = 200
const labelMax = 80

// ------------------------------------------------------------ helpers

/** ISO-8601 week key (e.g. 2026-W49) of a UTC instant. */
export function isoWeekKey(now: number): string {
  const d = new Date(now)
  const date = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  )
  const dow = date.getUTCDay() || 7
  date.setUTCDate(date.getUTCDate() + 4 - dow)
  const year = date.getUTCFullYear()
  const week = Math.ceil(
    ((date.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7,
  )
  return `${year}-W${String(week).padStart(2, '0')}`
}

function isoDate(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * Visible text from a stored label; anything the built-in filter or the mods' custom
 * blocklist now rejects is withheld (the blocklist can change after a board was built).
 */
async function safeLabel(label: string): Promise<string> {
  const f = filterAnswer(label, labelMax)
  if (!f.ok) return '[removed]'
  try {
    if (await isCustomBlocked(f.clean)) return '[removed]'
  } catch (err) {
    console.error('weekly-recap: custom blocklist check failed', err)
    return '[removed]'
  }
  return f.clean
}

/**
 * Last board day whose answers anyone may see. Board D is played on post D+1, so board
 * currentDay-1 is today's live board: it stays hidden unless the viewer has finished it.
 */
function lastRevealedDay(currentDay: number, liveDone: boolean): number {
  return liveDone ? currentDay - 1 : currentDay - 2
}

async function liveBoardDone(
  currentDay: number,
  userId: string | null,
): Promise<boolean> {
  if (!userId) return false
  try {
    const g = await getGuess(currentDay, userId)
    return !!g && g.status !== 'playing'
  } catch (err) {
    console.error('weekly-recap: getGuess failed', err)
    return false
  }
}

function clip(s: string, max: number): string {
  const chars = [...s]
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s
}

function parsePostInfo(raw: string | null | undefined): RecapPostInfo | null {
  if (!raw || raw === 'pending') return null
  try {
    const v = JSON.parse(raw) as Partial<RecapPostInfo>
    if (
      typeof v.url === 'string' &&
      typeof v.fromDay === 'number' &&
      typeof v.toDay === 'number' &&
      typeof v.postedAt === 'number'
    ) {
      return {
        url: v.url,
        fromDay: v.fromDay,
        toDay: v.toDay,
        postedAt: v.postedAt,
      }
    }
  } catch {
    // fall through
  }
  return null
}

async function latestPost(): Promise<RecapPostInfo | null> {
  return parsePostInfo(await redis.get(RK.last))
}

// ------------------------------------------------------------ recap data

async function recapDay(day: number): Promise<RecapDay | null> {
  const [board, meta, players] = await Promise.all([
    getBoard(day),
    getDayMeta(day),
    redis.zCard(K.leaderboard(day + 1)).catch(() => 0),
  ])
  if (!board) return null
  const seed = meta?.promptId ? seedFor(meta.promptId) : null
  const rawCat = (seed as {category?: unknown} | null)?.category
  const category = typeof rawCat === 'string' && rawCat ? rawCat : null
  const prompt = clip(board.prompt, promptMax)
  const date = isoDate(meta?.startedAt ?? 0)
  if (board.seeded) {
    return {
      day,
      prompt,
      date,
      category,
      seeded: true,
      answers: null,
      players,
      top: [],
      coverage: null,
      consensus: null,
    }
  }
  // Tiles removed by mods are no longer in board.tiles; they never reappear here.
  const tiles = [...board.tiles].sort((a, b) => b.share - a.share)
  const top = await Promise.all(
    tiles
      .slice(0, 3)
      .map(async t => ({label: await safeLabel(t.label), share: t.share})),
  )
  return {
    day,
    prompt,
    date,
    category,
    seeded: false,
    answers: board.total,
    players,
    top,
    coverage: Math.min(
      100,
      tiles.reduce((a, t) => a + t.share, 0),
    ),
    consensus: top.length > 0 ? consensusOf(top) : null,
  }
}

type RecapCore = Omit<WeeklyRecapRsp, 'latestPost'>

/**
 * Recap of board days [toDay-6, toDay] (day 0, the prologue, is never included).
 * Always built from the live boards (no cache), so tiles removed by mods and labels that
 * newly match the custom blocklist disappear immediately. `maxDay` is the last board day
 * the caller may see (for hasNext).
 */
async function buildRecap(
  toDay: number,
  maxDay: number,
  subreddit: string,
): Promise<RecapCore> {
  const fromDay = Math.max(1, toDay - RECAP_DAYS + 1)
  const dayNums: number[] = []
  for (let d = fromDay; d <= toDay; d++) dayNums.push(d)
  const days = (await Promise.all(dayNums.map(recapDay))).filter(
    (d): d is RecapDay => d !== null,
  )
  const real = days.filter(d => !d.seeded)
  const core: RecapCore = {
    subreddit,
    fromDay,
    toDay,
    days,
    realDays: real.length,
    ...highlights(days),
    traits: personality(days, subreddit),
    totals: {
      answers: real.reduce((a, d) => a + (d.answers ?? 0), 0),
      plays: days.reduce((a, d) => a + d.players, 0),
    },
    hasPrev: fromDay > 1,
    hasNext: toDay < maxDay,
  }
  return core
}

function emptyRecap(subreddit: string): RecapCore {
  return {
    subreddit,
    fromDay: 1,
    toDay: 0,
    days: [],
    realDays: 0,
    mostUnanimous: null,
    mostDivisive: null,
    traits: [],
    totals: {answers: 0, plays: 0},
    hasPrev: false,
    hasNext: false,
  }
}

// ------------------------------------------------------------ the weekly post

type PostOutcome =
  | {kind: 'posted'; info: RecapPostInfo}
  | {kind: 'exists'; info: RecapPostInfo | null}
  | {kind: 'disabled'}
  | {kind: 'nothing'; reason: string}

async function recapEnabled(): Promise<boolean> {
  try {
    const v = await settings.get<boolean>(SETTING_ENABLED)
    return v !== false
  } catch (err) {
    console.error('weekly-recap: settings.get failed', err)
    return true
  }
}

/** Minimum days between two recap posts (a forced post right after the weekly one is refused). */
const minRecapGapDays = RECAP_DAYS - 1

/**
 * Submits the recap of the last 7 finished boards. Idempotent per covered range: the claim
 * is keyed on `toDay`, and a post is refused while the previous recap ended less than
 * 6 days ago. `force` skips the setting check (mod menu).
 */
async function postWeeklyRecap(
  now: number,
  force: boolean,
): Promise<PostOutcome> {
  if (!force && !(await recapEnabled())) return {kind: 'disabled'}
  const currentDay = await getCurrentDay()
  // Only boards whose main play day is over: board currentDay-1 is live on today's post.
  const toDay = lastRevealedDay(currentDay, false)
  if (toDay < 1) return {kind: 'nothing', reason: 'No board has finished yet.'}

  const prev = await latestPost()
  if (prev && toDay - prev.toDay < minRecapGapDays)
    return {kind: 'exists', info: prev}

  const key = RK.postedFor(toDay)
  const claimed = await redis.set(key, 'pending', {
    nx: true,
    expiration: new Date(now + pendingTtlMs),
  })
  if (!claimed)
    return {kind: 'exists', info: parsePostInfo(await redis.get(key))}

  let post: {id: string; permalink?: string}
  let recap: RecapCore
  const subreddit = context.subredditName
  try {
    recap = await buildRecap(toDay, toDay, subreddit)
    if (recap.realDays === 0) {
      await redis.del(key)
      return {
        kind: 'nothing',
        reason:
          'Every board this week was seeded, so there is nothing real to recap.',
      }
    }
    const meta = await getDayMeta(currentDay)
    const playUrl = meta?.postId ? postUrl(subreddit, meta.postId) : null
    const full: WeeklyRecapRsp = {...recap, latestPost: null}
    post = await reddit.submitPost({
      subredditName: subreddit,
      title: recapTitle(subreddit, full),
      text: recapBody(full, playUrl),
    })
  } catch (err) {
    // Nothing was posted: release the claim so the mod menu (or a retry) can post.
    await redis.del(key).catch(() => undefined)
    throw err
  }

  // The post exists now. Never release the claim from here on, even if Redis fails:
  // a later attempt must not submit a second recap for the same days.
  {
    const info: RecapPostInfo = {
      url: post.permalink
        ? `https://www.reddit.com${post.permalink}`
        : postUrl(subreddit, post.id),
      fromDay: recap.fromDay,
      toDay: recap.toDay,
      postedAt: now,
    }
    const json = JSON.stringify(info)
    try {
      await redis.set(RK.last, json)
    } catch (err) {
      console.error('weekly-recap: saving the latest post failed', err)
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await redis.set(key, json, {
          expiration: new Date(now + postedTtlSeconds * 1000),
        })
        break
      } catch (err) {
        // The 'pending' claim stays until it expires; RK.last (if saved) still blocks
        // a repeat through the minimum-gap check.
        console.error('weekly-recap: saving the claim failed', err)
      }
    }
    console.log(
      `weekly-recap: posted ${post.id} (${isoWeekKey(now)}, days ${info.fromDay}-${info.toDay})`,
    )
    return {kind: 'posted', info}
  }
}

// ------------------------------------------------------------ routes + hooks

registerRoute(`api/f/${ID}/card`, 'GET', async req => {
  const rawEnd = req.query.get('end')
  if (rawEnd !== null && !/^\d{1,7}$/.test(rawEnd))
    throw new FeatureError(400, 'not_found', 'Unknown week.')
  const [latest, liveDone] = await Promise.all([
    latestPost(),
    liveBoardDone(req.currentDay, req.userId),
  ])
  // Never reveal today's live board (board currentDay-1) unless this viewer finished it.
  const maxDay = lastRevealedDay(req.currentDay, liveDone)
  const postDay = Math.min(req.postDay, req.currentDay)
  // Default week: on today's post, the latest board the viewer may see; on an older post,
  // that post's own board (its main play day is over).
  let toDay = postDay === req.currentDay ? maxDay : postDay - 1
  if (rawEnd !== null) toDay = Number.parseInt(rawEnd, 10)
  if (maxDay < 1 || toDay < 1) {
    return {
      ...emptyRecap(req.subreddit),
      latestPost: latest,
    } satisfies WeeklyRecapRsp
  }
  toDay = Math.min(toDay, maxDay)
  const core = await buildRecap(toDay, maxDay, req.subreddit)
  return {...core, latestPost: latest} satisfies WeeklyRecapRsp
})

registerRoute(`internal/f/${ID}/scheduler`, 'POST', async () => {
  try {
    const res = await postWeeklyRecap(Date.now(), false)
    console.log(`weekly-recap: scheduler ${res.kind}`)
  } catch (err) {
    console.error(
      `weekly-recap: scheduler failed; ${err instanceof Error ? err.stack : err}`,
    )
  }
  return {}
})

function toast(text: string, success = false): UiResponse {
  return {showToast: {text, appearance: success ? 'success' : 'neutral'}}
}

registerRoute(`internal/f/${ID}/menu-post`, 'POST', async () => {
  if (!(await isModerator()))
    return toast('Only moderators can post the weekly recap.')
  try {
    const res = await postWeeklyRecap(Date.now(), true)
    switch (res.kind) {
      case 'posted':
        return {
          ...toast(
            `Posted the recap for Days ${res.info.fromDay} to ${res.info.toDay}.`,
            true,
          ),
          navigateTo: res.info.url,
        }
      case 'exists':
        return res.info
          ? {
              ...toast("This week's recap is already posted."),
              navigateTo: res.info.url,
            }
          : toast(
              "This week's recap is being posted right now. Try again in a minute.",
            )
      case 'disabled':
        return toast('Weekly recap posts are turned off in the app settings.')
      case 'nothing':
        return toast(res.reason)
    }
  } catch (err) {
    console.error(
      `weekly-recap: menu post failed; ${err instanceof Error ? err.stack : err}`,
    )
    return toast("Couldn't post the recap. Please try again.")
  }
})

onStateExtras(ID, async (): Promise<WeeklyRecapExtras> => {
  return {latestPost: await latestPost()}
})
