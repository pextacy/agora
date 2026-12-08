import {redis} from '@devvit/web/server'
import type {ErrorCode} from '../shared/api.ts'
import {limits, userDataTtlSeconds} from './config.ts'
import {getCurrentDay} from './days.ts'
import {runAnswerAccepted, runAnswerGate} from './hooks.ts'
import {K} from './keys.ts'
import {filterAnswer} from './moderation.ts'

export type SubmitAnswerResult =
  | {ok: true; answer: string; answerCount: number}
  | {ok: false; code: ErrorCode; message: string}

/** Counts this request against the per-minute answer bucket; true when over the limit. */
async function isRateLimited(userId: string, now: number): Promise<boolean> {
  const minute = Math.floor(now / 60_000)
  const key = K.rateLimit('answer', userId, minute)
  const count = await redis.incrBy(key, 1)
  if (count === 1) await redis.expire(key, 120)
  return count > limits.answersPerMinute
}

export type WithdrawAnswerResult =
  | {ok: true; answerCount: number}
  | {ok: false; code: ErrorCode; message: string}

const closedResult = {
  ok: false,
  code: 'closed',
  message: 'Answers for this day are closed.',
} as const

async function isDayClosed(day: number): Promise<boolean> {
  return Boolean(await redis.exists(K.dayClosed(day)))
}

/**
 * Runs one write on K.answers(day) only while K.dayClosed(day) is unset. The flag is watched, so a
 * rollover that closes the day between the check and the write aborts the write (returns null).
 * Returns the write's numeric result otherwise.
 */
async function writeWhileOpen(
  day: number,
  write: 'setnx' | 'del',
  userId: string,
  value: string,
): Promise<number | null> {
  const key = K.answers(day)
  try {
    const tx = await redis.watch(K.dayClosed(day))
    if (await isDayClosed(day)) {
      await tx.unwatch()
      return null
    }
    await tx.multi()
    if (write === 'setnx') await tx.hSetNX(key, userId, value)
    else await tx.hDel(key, [userId])
    const res = await tx.exec()
    if (!Array.isArray(res) || res.length === 0) return null
    return Number(res[0]) || 0
  } catch (err) {
    console.error('answers: transaction failed; writing plainly', err)
  }
  // Fallback: check, write, re-check. A write that raced the close is undone so it is never
  // reported as accepted but left out of the board.
  if (await isDayClosed(day)) return null
  if (write === 'del') return await redis.hDel(key, [userId])
  const added = await redis.hSetNX(key, userId, value)
  if (added > 0 && (await isDayClosed(day))) {
    await redis.hDel(key, [userId])
    return null
  }
  return added
}

export async function submitAnswer(
  postDay: number,
  userId: string,
  raw: string,
  now: number,
  username?: string | null,
): Promise<SubmitAnswerResult> {
  const currentDay = await getCurrentDay()
  if (postDay !== currentDay || (await isDayClosed(postDay))) {
    return closedResult
  }
  if (await isRateLimited(userId, now)) {
    return {
      ok: false,
      code: 'rate_limited',
      message: 'Too many answers. Try again in a minute.',
    }
  }
  const filtered = filterAnswer(raw, limits.answerMaxLength)
  if (!filtered.ok) {
    return {ok: false, code: filtered.code, message: filtered.reason}
  }
  const veto = await runAnswerGate({
    postDay,
    userId,
    username: username ?? null,
    clean: filtered.clean,
  })
  if (veto) return {ok: false, code: veto.code, message: veto.message}
  const key = K.answers(postDay)
  const added = await writeWhileOpen(postDay, 'setnx', userId, filtered.clean)
  if (added === null) return closedResult
  if (added === 0) {
    return {
      ok: false,
      code: 'already_answered',
      message: 'You already answered today.',
    }
  }
  const answerCount = await redis.hLen(key)
  // Backstop TTL in case the day never rolls over; rollover resets it.
  if (answerCount === 1) await redis.expire(key, userDataTtlSeconds)
  await runAnswerAccepted({
    postDay,
    userId,
    username: username ?? null,
    clean: filtered.clean,
    answerCount,
  })
  return {ok: true, answer: filtered.clean, answerCount}
}

/** Removes the player's own answer while the day is still open (Devvit user-content rule). */
export async function withdrawAnswer(
  postDay: number,
  userId: string,
): Promise<WithdrawAnswerResult> {
  const currentDay = await getCurrentDay()
  if (postDay !== currentDay) return closedResult
  const removed = await writeWhileOpen(postDay, 'del', userId, '')
  if (removed === null) return closedResult
  if (removed === 0) {
    return {ok: false, code: 'not_found', message: 'You have no answer today.'}
  }
  return {ok: true, answerCount: await redis.hLen(K.answers(postDay))}
}

export async function getMyAnswer(
  day: number,
  userId: string,
): Promise<string | null> {
  const value = await redis.hGet(K.answers(day), userId)
  return value ?? null
}

export async function getAnswerCount(day: number): Promise<number> {
  return await redis.hLen(K.answers(day))
}

/** userId -> answer text for that day. */
export async function getAllAnswers(
  day: number,
): Promise<Record<string, string>> {
  return await redis.hGetAll(K.answers(day))
}
