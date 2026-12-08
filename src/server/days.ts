// Game-day bookkeeping: current day, per-day meta, prompt choice, daily posts and first-run init.
import {context, reddit, redis} from '@devvit/web/server'
import {seedBoard} from '../cluster/index.ts'
import {toInt} from '../shared/util.ts'
import type {StoredBoard} from './board.ts'
import {limits, prompts, type SeedPrompt} from './config.ts'
import {findSpecialSeed, runDailyPost, runSpecialPrompt} from './hooks.ts'
import {K} from './keys.ts'

export type DayMeta = {
  day: number
  prompt: string
  /** Seed prompt id, or '' for a mod-queued prompt. */
  promptId: string
  postId: string | null
  startedAt: number
  closesAt: number
}

const dayMs = 24 * 60 * 60 * 1000
const titleMax = 300

/** Epoch ms of the next rollover hour (UTC) strictly after `now`. */
export function nextRolloverAt(now: number): number {
  const d = new Date(now)
  const today = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    limits.rolloverHourUtc,
  )
  return today > now ? today : today + dayMs
}

/** Shortest a day may run before a scheduled (non-forced) rollover closes it. */
export const minDayMs = limits.minDayHours * 60 * 60 * 1000

/** Close time for a day starting at `startedAt`: the first rollover at least minDayMs later. */
export function closesAtFor(startedAt: number): number {
  return nextRolloverAt(startedAt + minDayMs - 1)
}

/** Current live game day; 0 if the app is not initialised yet. */
export async function getCurrentDay(): Promise<number> {
  return toInt(await redis.get(K.currentDay))
}

export async function getDayMeta(day: number): Promise<DayMeta | null> {
  const h = await redis.hGetAll(K.dayMeta(day))
  if (!h || h.prompt === undefined) return null
  return {
    day,
    prompt: h.prompt,
    promptId: h.promptId ?? '',
    postId: h.postId ? h.postId : null,
    startedAt: toInt(h.startedAt),
    closesAt: toInt(h.closesAt),
  }
}

export async function setDayMeta(meta: DayMeta): Promise<void> {
  await redis.hSet(K.dayMeta(meta.day), {
    prompt: meta.prompt,
    promptId: meta.promptId,
    postId: meta.postId ?? '',
    startedAt: String(meta.startedAt),
    closesAt: String(meta.closesAt),
  })
}

function seedPromptFor(day: number): SeedPrompt {
  const list = prompts.prompts
  const idx = (((day - 1) % list.length) + list.length) % list.length
  return list[idx] ?? prompts.prologue
}

/**
 * Day 1 -> first seed prompt; later days pop the oldest mod-queued prompt, else a dated special
 * prompt (feature hook, e.g. holidays), else cycle seeds.
 */
export async function choosePromptForDay(
  day: number,
  now: number = Date.now(),
): Promise<{prompt: string; promptId: string}> {
  if (day > 1) {
    const head = await redis.zRange(K.promptQueue, 0, 0)
    const first = head[0]
    if (first) {
      const removed = await redis.zRem(K.promptQueue, [first.member])
      // Another rollover popped it first; fall through to the seeds only if nothing was removed.
      if (removed > 0) return {prompt: first.member, promptId: ''}
    }
    const special = await runSpecialPrompt({day, now})
    if (special) return {prompt: special.prompt, promptId: special.promptId}
  }
  const seed = seedPromptFor(day)
  return {prompt: seed.prompt, promptId: seed.id}
}

export async function getDayForPost(postId: string): Promise<number | null> {
  const stored = await redis.hGet(K.postDay, postId)
  const n = toInt(stored)
  if (n > 0) return n
  if (postId === context.postId) {
    const day = context.postData?.day
    if (typeof day === 'number' && Number.isInteger(day) && day > 0) return day
  }
  return null
}

function postTitle(day: number, prompt: string): string {
  const title = `Agora · Day ${day}: ${prompt}`
  return title.length > titleMax ? `${title.slice(0, titleMax - 1)}…` : title
}

/** Submits the custom post for `day` (meta must exist) and records it. */
export async function createDailyPost(
  day: number,
): Promise<{postId: string; url: string}> {
  const meta = await getDayMeta(day)
  if (!meta) throw Error(`no meta for day ${day}`)
  // Features may attribute or genericise a community-written prompt (onDailyPost).
  const {title} = await runDailyPost({
    day,
    prompt: meta.prompt,
    promptId: meta.promptId,
    title: postTitle(day, meta.prompt),
  })
  const post = await reddit.submitCustomPost({
    title: title.length > titleMax ? `${title.slice(0, titleMax - 1)}…` : title,
    entry: 'default',
    postData: {day},
    textFallback: {
      text: `Agora Day ${day}. Guess yesterday's top answers, then answer today's question: ${meta.prompt}`,
    },
  })
  await redis.hSet(K.postDay, {[post.id]: String(day)})
  await redis.hSet(K.dayMeta(day), {postId: post.id})
  return {postId: post.id, url: post.url}
}

/** First-run setup: prologue board (day 0) + day 1 meta + currentDay = 1. Does not create the post. */
export async function ensureInitialised(
  now: number,
): Promise<{day: number; created: boolean}> {
  const current = await getCurrentDay()
  if (current > 0) return {day: current, created: false}

  const prologue = prompts.prologue
  const built = seedBoard(prologue.seed, limits.boardSize)
  const board: StoredBoard = {
    day: 0,
    prompt: prologue.prompt,
    seeded: true,
    total: built.total,
    tiles: built.tiles,
    removed: [],
  }
  await redis.set(K.board(0), JSON.stringify(board), {nx: true})

  if (!(await getDayMeta(1))) {
    const {prompt, promptId} = await choosePromptForDay(1)
    await setDayMeta({
      day: 1,
      prompt,
      promptId,
      postId: null,
      startedAt: now,
      closesAt: closesAtFor(now),
    })
  }

  const res = await redis.set(K.currentDay, '1', {nx: true})
  if (res) return {day: 1, created: true}
  return {day: (await getCurrentDay()) || 1, created: false}
}

export function seedFor(promptId: string): SeedPrompt | null {
  if (!promptId) return null
  if (prompts.prologue.id === promptId) return prompts.prologue
  const own = prompts.prompts.find(p => p.id === promptId)
  if (own) return own
  const special = findSpecialSeed(promptId)
  return special
    ? {id: special.promptId, prompt: special.prompt, seed: special.seed}
    : null
}
