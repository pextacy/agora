// Daily quests (feature "daily-quests"): three quests a day, one per tier, picked
// deterministically from a pool of 12. Contract for GET api/f/daily-quests/history and the
// extras payload in StateRsp.extras['daily-quests'] / GuessRsp.extras['daily-quests'].
import {fnv1aMixed} from '../util.ts'

export const DailyQuestsEndpoint = {
  /** GET: the player's quest record (totals, perfect days, recent days) + today's quests. */
  History: 'api/f/daily-quests/history',
  /** GET: today's quests only (used after an answer, whose response carries no extras). */
  Today: 'api/f/daily-quests/today',
} as const

/** Quests a day (one per tier). */
export const QUESTS_PER_DAY = 3
/** Days listed in the history panel. */
export const QUEST_HISTORY_DAYS = 14

export type QuestTier = 'easy' | 'medium' | 'hard'
export const QUEST_TIERS: readonly QuestTier[] = ['easy', 'medium', 'hard']

export type QuestId =
  // easy
  | 'finish'
  | 'answer'
  | 'top1'
  | 'first-hit'
  // medium
  | 'find5'
  | 'last'
  | 'streak3'
  | 'bottom-pair'
  // hard
  | 'flawless'
  | 'clear'
  | 'top3'
  | 'clutch'

export type QuestDef = {
  id: QuestId
  tier: QuestTier
  icon: string
}

/** The pool, grouped by tier (order matters: it defines the daily pick). */
export const QUEST_POOL: readonly QuestDef[] = [
  {id: 'finish', tier: 'easy', icon: '🏁'},
  {id: 'answer', tier: 'easy', icon: '✍️'},
  {id: 'top1', tier: 'easy', icon: '🥇'},
  {id: 'first-hit', tier: 'easy', icon: '🎯'},
  {id: 'find5', tier: 'medium', icon: '🔎'},
  {id: 'last', tier: 'medium', icon: '🧭'},
  {id: 'streak3', tier: 'medium', icon: '🔥'},
  {id: 'bottom-pair', tier: 'medium', icon: '🪜'},
  {id: 'flawless', tier: 'hard', icon: '💎'},
  {id: 'clear', tier: 'hard', icon: '🏛️'},
  {id: 'top3', tier: 'hard', icon: '🏆'},
  {id: 'clutch', tier: 'hard', icon: '⚡'},
]

export function isQuestId(v: unknown): v is QuestId {
  return typeof v === 'string' && QUEST_POOL.some(q => q.id === v)
}

/** 32-bit FNV-1a with a final avalanche step: stable across runtimes, no Math.random. */
export {fnv1aMixed as fnv1a}

/** Days of picks kept per tier (picks chain day to day, so they are computed forward). */
const pickCache = new Map<QuestTier, number[]>()

/** Pool index of `tier`'s quest on `day`: hashed, but never the same as the day before. */
function pickIndex(tier: QuestTier, day: number, size: number): number {
  let chain = pickCache.get(tier)
  if (!chain) {
    chain = []
    pickCache.set(tier, chain)
  }
  // chain[k] is the pick for day k + 1.
  while (chain.length < day) {
    const d = chain.length + 1
    let i = fnv1aMixed(`agora-quests:${tier}:${d}`) % size
    if (d > 1 && i === chain[d - 2]) i = (i + 1) % size
    chain.push(i)
  }
  return chain[day - 1] ?? 0
}

/** Highest day for which picks are computed (game days are far below this in practice). */
const MAX_PICK_DAY = 100_000

/**
 * Today's three quests for game day `day`: one per tier, the same for every player of the
 * subreddit. Consecutive days never repeat a tier's quest.
 */
export function pickQuests(day: number): QuestDef[] {
  const d = Math.min(
    MAX_PICK_DAY,
    Math.max(1, Math.floor(Number.isFinite(day) ? day : 1)),
  )
  return QUEST_TIERS.map(tier => {
    const pool = QUEST_POOL.filter(q => q.tier === tier)
    return pool[pickIndex(tier, d, pool.length)] as QuestDef
  })
}

/** One quest as the player sees it. */
export type QuestView = {
  id: QuestId
  tier: QuestTier
  icon: string
  title: string
  /** Progress toward the goal (have/need); done quests have have === need. */
  have: number
  need: number
  done: boolean
  /** Epoch ms when completed, or null. */
  doneAt: number | null
}

/** StateRsp.extras['daily-quests'] and GuessRsp.extras['daily-quests']. */
export type DailyQuestsExtras = {
  /** Game day these quests belong to. */
  day: number
  quests: QuestView[]
  completed: number
  total: number
  /** Quest ids completed by the action that produced this payload (guess/finish). */
  justCompleted: QuestId[]
}

export type QuestDayRecord = {day: number; completed: number}

export type DailyQuestsHistoryRsp = {
  /** Today's quests (null when the viewer is not on today's post data). */
  today: DailyQuestsExtras | null
  /** Quests completed in the retained history (per-user data expires after inactivity). */
  totalCompleted: number
  /** Days with all three quests completed. */
  perfectDays: number
  /** Days with at least one quest completed. */
  activeDays: number
  /** Consecutive perfect days ending today (or yesterday, if today is not finished yet). */
  perfectRun: number
  /** Last QUEST_HISTORY_DAYS game days, newest first (days without quests have 0). */
  recent: QuestDayRecord[]
}

export type DailyQuestsTodayRsp = {today: DailyQuestsExtras | null}

export function isDailyQuestsExtras(v: unknown): v is DailyQuestsExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as DailyQuestsExtras
  return (
    typeof x.day === 'number' &&
    Array.isArray(x.quests) &&
    typeof x.completed === 'number' &&
    typeof x.total === 'number'
  )
}
