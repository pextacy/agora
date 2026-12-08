// Feature "reddit-comments".
//
// 31. Results comment: when a day rolls over, the app account comments on the NEW day's post with
//     yesterday's results (the board played on yesterday's post: top answers + shares as spoilers,
//     total answers, seeded label, top 3 players) plus today's question, then distinguishes and
//     stickies it. Toggle: subreddit setting `redditCommentsResults` (default on). If the rollover
//     hook could not post (post created later by the scheduler retry, Reddit hiccup), the first
//     state load of today's post retries a few times; mods can also post it from the subreddit menu.
//
// 32. "Post my result": an explicit button in the results area comments the player's result on the
//     post on the player's own account (runAs: 'USER', permission reddit.asUser SUBMIT_COMMENT).
//     Following Reddit's game-score guidance, a score-only comment is a reply to the single pinned
//     comment (created on demand when missing) while the results comment setting is on; when mods
//     turned it off the app never comments, so every result is posted top level. With a personal
//     message it is posted top level too. The text is built on the server from the stored game
//     (never from client input); the optional message passes filterAnswer plus the answer gates
//     (Agora bans, custom blocklist). One per player per post.
//     Toggle: subreddit setting `redditCommentsPlayerShare` (default on); the client falls back to
//     copy / share sheet when it is off or Reddit refuses.
import {context, reddit, redis, settings} from '@devvit/web/server'
import type {T1, T3, UiResponse} from '@devvit/web/shared'
import type {GuessView, StreakView} from '../../shared/api.ts'
import {
  REDDIT_COMMENTS_ID,
  REDDIT_COMMENTS_MESSAGE_MAX,
  RedditCommentsEndpoint,
  type RedditCommentsPayload,
  RedditCommentsSetting,
  type RedditCommentsShared,
  type RedditCommentsShareRsp,
  redditCommentsColorblind,
} from '../../shared/features/reddit-comments.ts'
import {toInt} from '../../shared/util.ts'
import {getBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {getGuess, toGuessView, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onFinish,
  onRollover,
  onStateExtras,
  registerRoute,
  runAnswerGate,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {getLeaderboard, getStreak} from '../scores.ts'
import {isCustomBlocked} from './reports-blocklist.ts'

const ID = REDDIT_COMMENTS_ID

/** Per-post app data (not user-keyed) is kept this long. */
const POST_DATA_TTL_SECONDS = 90 * 24 * 60 * 60
/** Lazy (state-load) attempts to post a missing results comment, per post. */
const MAX_LAZY_ATTEMPTS = 3
/** Minimum gap between lazy attempts. */
const LAZY_RETRY_MS = 10 * 60_000
/** Share attempts (including failures) per user per minute. */
const SHARE_PER_MINUTE = 3
/** Status refreshes per user per minute. */
const STATUS_PER_MINUTE = 30
/** Raw message bytes refused before any filtering. */
const RAW_MESSAGE_MAX = 1000
/** Rows of yesterday's board listed in the results comment. */
const RESULTS_ROWS = 8

const RK = {
  /** hash: commentId, kind ('results' | 'prompt'), url, at, distinguished ('1'/'0'). */
  pinned: (postId: string) => `agora:f:reddit-comments:post:${postId}:pinned`,
  /** string NX lock while the pinned comment is being created. */
  pinLock: (postId: string) => `agora:f:reddit-comments:post:${postId}:pinlock`,
  /** hash: n (lazy attempts), last (epoch ms). */
  attempts: (postId: string) =>
    `agora:f:reddit-comments:post:${postId}:attempts`,
  /** hash: userId -> JSON RedditCommentsShared. Expires userDataTtlSeconds after the last write. */
  shared: (postId: string) => `agora:f:reddit-comments:post:${postId}:shared`,
  /** string NX lock while one user's comment is being submitted. */
  shareLock: (postId: string, userId: string) =>
    `agora:f:reddit-comments:post:${postId}:sharelock:${userId}`,
  /** string counter with TTL: per-user rate limit bucket. */
  rl: (kind: 'share' | 'status', userId: string, minute: number) =>
    `agora:f:reddit-comments:rl:${kind}:${userId}:${minute}`,
  /** string: JSON of the last results-comment attempt (for logs / mod menu feedback). */
  last: 'agora:f:reddit-comments:last',
}

type Pinned = {
  commentId: T1
  kind: 'results' | 'prompt'
  url: string | null
  at: number
  distinguished: boolean
}

// ------------------------------------------------------------------ helpers

const isT1 = (v: unknown): v is T1 =>
  typeof v === 'string' && /^t1_\w+$/.test(v)
const isT3 = (v: unknown): v is T3 =>
  typeof v === 'string' && /^t3_\w+$/.test(v)

/** A boolean subreddit setting; missing / unreadable means the default (on). */
async function settingOn(name: string): Promise<boolean> {
  try {
    const v = await settings.get<boolean>(name)
    return v !== false
  } catch (err) {
    console.error(`reddit-comments: settings.get(${name}) failed`, err)
    return true
  }
}

async function expire(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`reddit-comments: expire ${key} failed`, err)
  }
}

/** Counts a request in a per-minute bucket; true when over `max`. */
async function limited(
  kind: 'share' | 'status',
  userId: string,
  max: number,
): Promise<boolean> {
  const key = RK.rl(kind, userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expire(key, 120)
  return n > max
}

async function tryLock(key: string, ms: number): Promise<boolean> {
  const res = await redis.set(key, String(Date.now()), {
    nx: true,
    expiration: new Date(Date.now() + ms),
  })
  return Boolean(res)
}

async function unlock(key: string): Promise<void> {
  try {
    await redis.del(key)
  } catch (err) {
    console.error(`reddit-comments: unlock ${key} failed`, err)
  }
}

/** Escapes Reddit markdown so user-derived text (labels, prompts, names) renders literally. */
export function mdEscape(s: string): string {
  return s
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_{}[\]()#+|<>~^!]/g, '\\$&')
    .trim()
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ------------------------------------------------------------------ pinned comment

async function getPinned(postId: string): Promise<Pinned | null> {
  const h = await redis.hGetAll(RK.pinned(postId))
  if (!h || !isT1(h.commentId)) return null
  return {
    commentId: h.commentId,
    kind: h.kind === 'prompt' ? 'prompt' : 'results',
    url: h.url ? h.url : null,
    at: toInt(h.at),
    distinguished: h.distinguished === '1',
  }
}

/**
 * Posts `text` as the app and pins it (distinguish + sticky) unless a pinned comment already
 * exists for the post. Serialised by a short lock; returns the pinned comment (new or existing),
 * or null when another request is creating it right now or Reddit refused.
 */
async function createPinned(
  postId: T3,
  kind: Pinned['kind'],
  text: string,
): Promise<Pinned | null> {
  const existing = await getPinned(postId)
  if (existing) return existing
  const lock = RK.pinLock(postId)
  if (!(await tryLock(lock, 60_000))) return null
  // Once the comment exists, the lock is only released after it is recorded: if Redis fails
  // in between, the lock is kept (long TTL) so no retry posts a duplicate pinned comment.
  let releaseLock = true
  try {
    const again = await getPinned(postId)
    if (again) return again
    const comment = await reddit.submitComment({id: postId, text, runAs: 'APP'})
    const pinned: Pinned = {
      commentId: comment.id,
      kind,
      url: comment.url || null,
      at: Date.now(),
      distinguished: false,
    }
    const record = async (): Promise<void> => {
      await redis.hSet(RK.pinned(postId), {
        commentId: pinned.commentId,
        kind,
        url: pinned.url ?? '',
        at: String(pinned.at),
        distinguished: pinned.distinguished ? '1' : '0',
      })
      await expire(RK.pinned(postId), POST_DATA_TTL_SECONDS)
    }
    // Record it straight away, before anything else can fail.
    try {
      await record()
    } catch (err) {
      releaseLock = false
      console.error(
        `reddit-comments: recording comment ${comment.id} failed; keeping the lock`,
        err,
      )
      try {
        await redis.set(lock, comment.id, {
          expiration: new Date(Date.now() + POST_DATA_TTL_SECONDS * 1000),
        })
      } catch (err2) {
        console.error('reddit-comments: extending the pin lock failed', err2)
      }
    }
    try {
      // Needs the app account to moderate the subreddit (it does once installed).
      await comment.distinguish(true)
      pinned.distinguished = true
    } catch (err) {
      console.error(
        `reddit-comments: distinguish/sticky ${comment.id} failed`,
        err,
      )
    }
    if (pinned.distinguished && releaseLock) {
      try {
        await redis.hSet(RK.pinned(postId), {distinguished: '1'})
      } catch (err) {
        console.error('reddit-comments: saving distinguished flag failed', err)
      }
    }
    console.log(
      `reddit-comments: pinned ${kind} comment ${comment.id} on ${postId} (distinguished=${pinned.distinguished})`,
    )
    return pinned
  } finally {
    if (releaseLock) await unlock(lock)
  }
}

/** A pinned comment on `postId` that is still usable as a reply parent (re-created if removed). */
async function usablePinned(postId: T3): Promise<Pinned | null> {
  const p = await getPinned(postId)
  if (!p) return null
  try {
    const c = await reddit.getCommentById(p.commentId)
    if (c.removed || c.spam || c.locked || c.authorName === '[deleted]') {
      console.log(
        `reddit-comments: pinned ${p.commentId} unusable (removed/locked/deleted)`,
      )
      await redis.del(RK.pinned(postId))
      return null
    }
  } catch (err) {
    // Could not check (transient): keep using it; submitComment reports real failures.
    console.error(`reddit-comments: getCommentById ${p.commentId} failed`, err)
  }
  return p
}

// ------------------------------------------------------------------ comment texts

/** A board label may be published as the app: built-in filter + mods' custom blocklist (fails closed). */
async function labelPublishable(label: string): Promise<boolean> {
  if (!filterAnswer(label, 200).ok) return false
  try {
    return !(await isCustomBlocked(label))
  } catch (err) {
    console.error('reddit-comments: custom blocklist check failed', err)
    return false
  }
}

/**
 * Markdown for the results comment on the post of `day`: the board played on yesterday's post
 * (board of day - 2) with its top players (leaderboard of day - 1), then today's game.
 * Pure data reads; every number comes from stored boards / leaderboards.
 */
export async function buildResultsText(day: number): Promise<string> {
  const lines: string[] = []
  const yPost = day - 1
  const yBoard = yPost >= 1 ? await getBoard(yPost - 1) : null

  if (yBoard) {
    lines.push(`### Agora · Day ${yPost} results`, '')
    const seededNote = yBoard.seeded
      ? ' · *seeded board: example answers, not real votes*'
      : ''
    lines.push(
      `**Yesterday's board:** “${mdEscape(yBoard.prompt)}” · ${yBoard.total.toLocaleString('en-US')} answers${seededNote}`,
      '',
    )
    // Ranks are the tiles' real ranks; a label that the built-in filter or the custom
    // blocklist now rejects is shown as hidden rather than renumbering the rows below it.
    const rows = await Promise.all(
      visibleTiles(yBoard)
        .slice(0, RESULTS_ROWS)
        .map(async (t, i) => ({
          rank: i + 1,
          share: t.share,
          label: t.label,
          ok: await labelPublishable(t.label),
        })),
    )
    if (rows.length > 0) {
      lines.push('| # | Answer | Share |', '|--:|:--|--:|')
      for (const r of rows) {
        const cell = r.ok ? `>!${mdEscape(r.label)}!<` : '*\\[hidden\\]*'
        lines.push(`| ${r.rank} | ${cell} | ${r.share}% |`)
      }
      lines.push(
        '',
        `*Answers are spoiler-tagged. Day ${yPost}'s post is still playable.*`,
        '',
      )
    }
    const lb = await getLeaderboard(yPost, null, 3)
    if (lb.players === 0) {
      lines.push('**Top players:** nobody finished this board.', '')
    } else {
      const podium = lb.entries
        .map(e => `#${e.rank} ${mdEscape(e.username)} (${e.score} pts)`)
        .join(' · ')
      const who = `${lb.players.toLocaleString('en-US')} ${lb.players === 1 ? 'player' : 'players'} finished`
      lines.push(`**Top players** (${who}): ${podium}`, '')
    }
    lines.push('---', '')
  } else {
    lines.push(`### Agora · Day ${day}`, '')
  }

  const todayBoard = await getBoard(day - 1)
  const meta = await getDayMeta(day)
  if (todayBoard) {
    const seeded = todayBoard.seeded ? ' (seeded board)' : ''
    lines.push(
      `**Today (Day ${day}):** guess the top answers to “${mdEscape(todayBoard.prompt)}”, built from ${todayBoard.total.toLocaleString('en-US')} answers${seeded}.`,
    )
  }
  if (meta) {
    lines.push('', `**Today's question:** “${mdEscape(meta.prompt)}”`)
  }
  lines.push(
    '',
    'Finished? Reply to this comment with your result. The **Post my result** button in the game does it for you.',
    '',
    '^(Posted automatically by Agora. Mods can turn this off in the app settings.)',
  )
  return lines.join('\n')
}

function promptText(day: number): string {
  return [
    `### Agora · Day ${day} results thread`,
    '',
    'Reply to this comment with your result. The **Post my result** button in the game does it for you.',
  ].join('\n')
}

/** Plain share text like the client's (one line each; Reddit needs two trailing spaces for a break). */
export function resultText(args: {
  subreddit: string
  postDay: number
  view: GuessView
  score: number
  streak: StreakView
  colorblind: boolean
}): string {
  const {subreddit, postDay, view, score, streak} = args
  const found = view.tiles.filter(t => t.found).length
  const lines = [
    `Agora r/${subreddit} · Day ${postDay}`,
    `${found}/${view.tiles.length} found · ${score} pts`,
  ]
  if (view.history.length > 0) {
    lines.push(view.history.map(r => (r === 'hit' ? '🟩' : '🟥')).join(''))
  }
  if (view.seeded) lines.push('Seeded board')
  if (streak.current >= 2) lines.push(`${streak.current}-day streak`)
  const text = lines.join('\n')
  return args.colorblind ? redditCommentsColorblind(text) : text
}

const toMarkdownLines = (text: string): string => text.split('\n').join('  \n')

// ------------------------------------------------------------------ results comment (31)

async function recordLast(entry: Record<string, unknown>): Promise<void> {
  try {
    await redis.set(RK.last, JSON.stringify({...entry, at: Date.now()}))
  } catch (err) {
    console.error('reddit-comments: record last failed', err)
  }
}

/** Posts + pins the results comment on the post of `day` (idempotent). */
async function ensureResultsComment(
  day: number,
  postId: T3,
): Promise<Pinned | null> {
  const existing = await getPinned(postId)
  if (existing) return existing
  try {
    const text = await buildResultsText(day)
    const pinned = await createPinned(postId, 'results', text)
    await recordLast({day, postId, ok: Boolean(pinned)})
    return pinned
  } catch (err) {
    console.error(`reddit-comments: results comment for day ${day} failed`, err)
    await recordLast({day, postId, ok: false, error: errText(err)})
    return null
  }
}

onRollover(ID, async c => {
  if (!(await settingOn(RedditCommentsSetting.Results))) return
  if (!isT3(c.newPostId)) {
    console.log(
      `reddit-comments: no post for day ${c.toDay} yet; will retry on first visit`,
    )
    return
  }
  await ensureResultsComment(c.toDay, c.newPostId)
})

/** Retry from a state load of today's post when the rollover hook could not post. Bounded. */
async function lazyResults(postDay: number, currentDay: number): Promise<void> {
  if (postDay !== currentDay) return
  const meta = await getDayMeta(postDay)
  if (!meta || !isT3(meta.postId)) return
  const postId = meta.postId
  if (await redis.exists(RK.pinned(postId))) return
  const h = await redis.hGetAll(RK.attempts(postId))
  const n = toInt(h?.n)
  if (n >= MAX_LAZY_ATTEMPTS || Date.now() - toInt(h?.last) < LAZY_RETRY_MS)
    return
  if (!(await settingOn(RedditCommentsSetting.Results))) return
  await redis.hSet(RK.attempts(postId), {
    n: String(n + 1),
    last: String(Date.now()),
  })
  await expire(RK.attempts(postId), POST_DATA_TTL_SECONDS)
  await ensureResultsComment(postDay, postId)
}

// ------------------------------------------------------------------ player result (32)

function parseShared(
  raw: string | undefined | null,
): RedditCommentsShared | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<RedditCommentsShared>
    if (typeof v.at !== 'number') return null
    return {
      at: v.at,
      url: typeof v.url === 'string' ? v.url : null,
      asReply: v.asReply === true,
    }
  } catch {
    return null
  }
}

async function getShared(
  postId: string,
  userId: string,
): Promise<RedditCommentsShared | null> {
  return parseShared(await redis.hGet(RK.shared(postId), userId))
}

/** Final (adjusted) score from the leaderboard, else the raw board score. */
async function finalScore(
  postDay: number,
  userId: string,
  view: GuessView,
): Promise<number> {
  const s = await redis.zScore(K.leaderboard(postDay), userId)
  return s ?? view.score
}

async function buildPayload(args: {
  postDay: number
  postId: string | null
  userId: string | null
  subreddit: string
  view: GuessView | null
  streak: StreakView
  score?: number
}): Promise<RedditCommentsPayload> {
  const {postDay, postId, userId, view} = args
  const [enabled, threaded, shared, pinned] = await Promise.all([
    settingOn(RedditCommentsSetting.PlayerShare),
    settingOn(RedditCommentsSetting.Results),
    postId && userId ? getShared(postId, userId) : Promise.resolve(null),
    postId ? redis.exists(RK.pinned(postId)) : Promise.resolve(0),
  ])
  let preview: string | null = null
  if (userId && view && view.status !== 'playing') {
    const score = args.score ?? (await finalScore(postDay, userId, view))
    preview = resultText({
      subreddit: args.subreddit,
      postDay,
      view,
      score,
      streak: args.streak,
      colorblind: false,
    })
  }
  return {postDay, enabled, preview, shared, pinned: pinned > 0, threaded}
}

onStateExtras(ID, async c => {
  try {
    await lazyResults(c.postDay, c.currentDay)
  } catch (err) {
    console.error('reddit-comments: lazy results failed', err)
  }
  const meta = c.meta
  return buildPayload({
    postDay: c.postDay,
    postId: meta?.postId ?? null,
    userId: c.userId,
    subreddit: c.subreddit,
    view: c.guess,
    streak: c.streak,
  })
})

onFinish(ID, async c => {
  const meta = await getDayMeta(c.postDay)
  return buildPayload({
    postDay: c.postDay,
    postId: meta?.postId ?? null,
    userId: c.userId,
    subreddit: context.subredditName,
    view: c.view,
    streak: c.streak,
    score: c.score,
  })
})

/** The post the request comes from, checked against the day's stored post id. */
async function requestPost(req: FeatureReq): Promise<T3> {
  if (!isT3(req.postId)) {
    throw new FeatureError(404, 'not_found', 'Open this from an Agora post.')
  }
  return req.postId
}

async function loadView(
  postDay: number,
  userId: string,
): Promise<GuessView | null> {
  const board = await getBoard(postDay - 1)
  if (!board) return null
  return toGuessView(board, await getGuess(postDay, userId))
}

registerRoute(RedditCommentsEndpoint.Status, 'GET', async req => {
  if (req.userId && (await limited('status', req.userId, STATUS_PER_MINUTE))) {
    throw new FeatureError(429, 'rate_limited', 'Slow down a little.')
  }
  const view = req.userId ? await loadView(req.postDay, req.userId) : null
  const streak = req.userId
    ? await getStreak(req.userId, req.currentDay)
    : {current: 0, best: 0, playedToday: false}
  return buildPayload({
    postDay: req.postDay,
    postId: isT3(req.postId) ? req.postId : null,
    userId: req.userId,
    subreddit: req.subreddit,
    view,
    streak,
  })
})

registerRoute(
  RedditCommentsEndpoint.Share,
  'POST',
  async (req): Promise<RedditCommentsShareRsp> => {
    const userId = req.userId
    if (!userId) {
      throw new FeatureError(
        401,
        'login_required',
        'Log in to post your result.',
      )
    }
    const postId = await requestPost(req)

    // Validate input before any write.
    const rawMessage = req.body.message
    if (rawMessage !== undefined && typeof rawMessage !== 'string') {
      throw new FeatureError(400, 'empty', 'Message must be text.')
    }
    if (typeof rawMessage === 'string' && rawMessage.length > RAW_MESSAGE_MAX) {
      throw new FeatureError(
        400,
        'too_long',
        `Keep your message to ${REDDIT_COMMENTS_MESSAGE_MAX} characters or fewer.`,
      )
    }
    const colorblind = req.body.colorblind === true
    let message: string | null = null
    if (typeof rawMessage === 'string' && rawMessage.trim() !== '') {
      const f = filterAnswer(rawMessage, REDDIT_COMMENTS_MESSAGE_MAX)
      if (!f.ok) {
        throw new FeatureError(
          400,
          f.code,
          f.code === 'blocked'
            ? `That message can't be posted. ${f.reason}`
            : f.reason,
        )
      }
      // Same gates as answers: Agora bans and the mods' custom blocklist.
      const veto = await runAnswerGate({
        postDay: req.postDay,
        userId,
        username: req.username,
        clean: f.clean,
      })
      if (veto) {
        throw new FeatureError(
          400,
          veto.code,
          veto.code === 'blocked'
            ? `That message can't be posted. ${veto.message}`
            : veto.message,
        )
      }
      message = f.clean
    }

    if (!(await settingOn(RedditCommentsSetting.PlayerShare))) {
      throw new FeatureError(
        409,
        'closed',
        "This community's mods turned off posting results as comments.",
      )
    }

    // One comment per player per post: answer with the existing one.
    const already = await getShared(postId, userId)
    if (already) return {shared: already, text: '', already: true}

    if (await limited('share', userId, SHARE_PER_MINUTE)) {
      throw new FeatureError(429, 'rate_limited', 'Slow down a little.')
    }

    const view = await loadView(req.postDay, userId)
    if (!view) {
      throw new FeatureError(409, 'no_board', 'There is no board on this post.')
    }
    if (view.status === 'playing') {
      throw new FeatureError(
        409,
        'game_over',
        'Finish the game first, then post your result.',
      )
    }

    const lock = RK.shareLock(postId, userId)
    if (!(await tryLock(lock, 30_000))) {
      throw new FeatureError(429, 'rate_limited', 'Already posting…')
    }
    try {
      const again = await getShared(postId, userId)
      if (again) return {shared: again, text: '', already: true}

      const score = await finalScore(req.postDay, userId, view)
      const streak = await getStreak(userId, req.currentDay)
      const result = resultText({
        subreddit: req.subreddit,
        postDay: req.postDay,
        view,
        score,
        streak,
        colorblind,
      })
      const body = toMarkdownLines(result)
      const text = message ? `${body}\n\n${mdEscape(message)}` : body

      // Score-only results reply to the single pinned comment; with a message they go top level.
      // With the results comment turned off the app never comments: everything goes top level.
      let parent: T1 | T3 = postId
      const threaded =
        !message && (await settingOn(RedditCommentsSetting.Results))
      if (threaded) {
        const pinned =
          (await usablePinned(postId)) ??
          (await createPinned(postId, 'prompt', promptText(req.postDay)))
        if (!pinned) {
          throw new FeatureError(
            503,
            'server',
            "Couldn't open the results thread right now. Try again, or copy your result.",
          )
        }
        parent = pinned.commentId
      }

      let url: string | null = null
      try {
        const comment = await reddit.submitComment({
          id: parent,
          text,
          runAs: 'USER',
        })
        url = comment.url || null
      } catch (err) {
        console.error('reddit-comments: submitComment as user failed', err)
        throw new FeatureError(
          502,
          'server',
          "Reddit didn't accept the comment. You can copy your result instead.",
        )
      }

      const shared: RedditCommentsShared = {
        at: Date.now(),
        url,
        asReply: parent !== postId,
      }
      await redis.hSet(RK.shared(postId), {[userId]: JSON.stringify(shared)})
      await expire(RK.shared(postId), userDataTtlSeconds)
      return {shared, text, already: false}
    } finally {
      await unlock(lock)
    }
  },
)

// ------------------------------------------------------------------ mod menu

function toast(text: string, success = false): UiResponse {
  return {showToast: {text, appearance: success ? 'success' : 'neutral'}}
}

registerRoute(
  RedditCommentsEndpoint.MenuPostResults,
  'POST',
  async (req): Promise<UiResponse> => {
    if (!(await isModerator(req.username))) {
      return toast('Only moderators can do that.')
    }
    const day = req.currentDay
    const meta = day > 0 ? await getDayMeta(day) : null
    if (!meta || !isT3(meta.postId)) {
      return toast("Today's post doesn't exist yet. Create it first.")
    }
    const existing = await usablePinned(meta.postId)
    if (existing) {
      const r = toast(
        `Day ${day} already has a pinned ${existing.kind === 'results' ? 'results' : 'reply-here'} comment.`,
      )
      return existing.url ? {...r, navigateTo: existing.url} : r
    }
    const pinned = await ensureResultsComment(day, meta.postId)
    if (!pinned) {
      return toast(
        "Couldn't post the results comment (Reddit refused or another post is in progress). Try again shortly.",
      )
    }
    const r = toast(
      pinned.distinguished
        ? `Posted and pinned the Day ${day} results comment.`
        : `Posted the Day ${day} results comment (pinning failed: is the app a moderator?).`,
      true,
    )
    return pinned.url ? {...r, navigateTo: pinned.url} : r
  },
)
