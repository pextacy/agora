// Subreddit settings (#41) + prompt schedule manager (#42).
// - Install settings (fragment settings.subreddit): strikes, board size, min answers for a real
//   board, min cluster count. Each has a validation endpoint; values are re-validated on every read
//   and fall back to config/limits.json, so a bad or missing value can never break a game.
//   Applied through onGuessConfig (strikes, locked into each game at its first guess) and
//   onBoardConfig (board building at rollover). StateRsp.extras exposes the house rules.
// - Subreddit menu "Agora: Upcoming questions" (mods): a form listing the mod queue
//   (K.promptQueue) and the next days' schedule incl. the next 7 seed prompts, with a multi-select
//   to remove queued prompts and a select to move one to the front.
import {redis, settings} from '@devvit/web/server'
import type {
  FormField,
  SettingsValidationResponse,
  UiResponse,
} from '@devvit/web/shared'
import {
  type HouseRuleName,
  HouseRuleSetting,
  type HouseRules,
  houseRuleError,
  parseHouseRule,
  SUBREDDIT_SETTINGS_ID,
  SubredditSettingsEndpoint,
  type SubredditSettingsExtras,
  UPCOMING_FORM,
} from '../../shared/features/subreddit-settings.ts'
import {
  limits,
  prompts,
  type SeedPrompt,
  userDataTtlSeconds,
} from '../config.ts'
import {getCurrentDay, getDayMeta} from '../days.ts'
import {
  onBoardConfig,
  onGuessConfig,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {isModerator} from '../perm.ts'
import {clearPromptCredit} from './community-prompts.ts'
import {logModAction} from './mod-audit-log-store.ts'

const ID = SUBREDDIT_SETTINGS_ID

const SK = {
  /** zset: JSON audit entry -> epoch ms. Capped at logMax; expires userDataTtlSeconds after the last write. */
  log: `agora:f:${ID}:log`,
  /** string counter with TTL: schedule-form writes per moderator per minute. */
  rate: (user: string, minute: number) =>
    `agora:f:${ID}:rl:${user.toLowerCase()}:${minute}`,
} as const

const ruleNames = Object.keys(HouseRuleSetting) as HouseRuleName[]

/** App defaults from config/limits.json. */
export const defaultHouseRules: Readonly<HouseRules> = {
  strikes: limits.strikes,
  boardSize: limits.boardSize,
  minAnswersForRealBoard: limits.minAnswersForRealBoard,
  minClusterCount: limits.minClusterCount,
}

/** Most queued prompts shown / selectable in the form. */
const queueShownMax = 25
/** Seed prompts listed after the queue in the schedule. */
const seedDaysShown = 7
const logMax = 50
const writesPerMinute = 10
const dayMs = 24 * 60 * 60 * 1000
const promptShownMax = 90

// ------------------------------------------------------------------ #41 install settings

/**
 * The settings a mod configured, validated. Missing or invalid values are absent
 * (invalid ones are logged). Never throws.
 */
async function configuredRules(): Promise<Partial<HouseRules>> {
  let all: Record<string, unknown>
  try {
    all = (await settings.getAll<Record<string, unknown>>()) ?? {}
  } catch (err) {
    console.error(`${ID}: settings.getAll failed`, err)
    return {}
  }
  const out: Partial<HouseRules> = {}
  for (const name of ruleNames) {
    const raw = all[HouseRuleSetting[name]]
    if (raw === undefined || raw === null || raw === '') continue
    const v = parseHouseRule(name, raw)
    if (v === null) {
      console.warn(
        `${ID}: ignoring invalid ${HouseRuleSetting[name]}=${JSON.stringify(raw)}`,
      )
      continue
    }
    out[name] = v
  }
  return out
}

/** Effective house rules: validated settings over the app defaults. Never throws. */
export async function getHouseRules(): Promise<HouseRules> {
  return {...defaultHouseRules, ...(await configuredRules())}
}

/**
 * Strikes for a new game. Only replaces the base when no earlier hook changed it, so a
 * feature that derives its own limit (e.g. hard mode registered earlier) is respected.
 * Register this module before hard-mode so hard mode derives from the house value.
 */
onGuessConfig(ID, async (_c, base) => {
  if (base.strikesMax !== limits.strikes) return {}
  const {strikes} = await configuredRules()
  return strikes === undefined ? {} : {strikesMax: strikes}
})

onBoardConfig(ID, async () => {
  const r = await configuredRules()
  const out: Partial<{
    boardSize: number
    minAnswersForRealBoard: number
    minClusterCount: number
  }> = {}
  if (r.boardSize !== undefined) out.boardSize = r.boardSize
  if (r.minAnswersForRealBoard !== undefined)
    out.minAnswersForRealBoard = r.minAnswersForRealBoard
  if (r.minClusterCount !== undefined) out.minClusterCount = r.minClusterCount
  if (Object.keys(out).length)
    console.log(`${ID}: board config overrides ${JSON.stringify(out)}`)
  return out
})

onStateExtras(ID, async () => {
  const rules = await getHouseRules()
  const extras: SubredditSettingsExtras = {
    rules,
    defaults: {...defaultHouseRules},
    custom: ruleNames.filter(n => rules[n] !== defaultHouseRules[n]),
  }
  return extras
})

for (const name of ruleNames) {
  registerRoute(
    SubredditSettingsEndpoint.validate(name),
    'POST',
    async (req): Promise<SettingsValidationResponse> => {
      const error = houseRuleError(name, req.body.value)
      return error ? {success: false, error} : {success: true}
    },
  )
}

// ------------------------------------------------------------------ #42 schedule manager

type QueueItem = {prompt: string; score: number}

type LogEntry = {
  at: number
  by: string
  removed: number
  moved: string | null
}

function toast(text: string, success = false): UiResponse {
  return {showToast: {text, appearance: success ? 'success' : 'neutral'}}
}

function short(text: string, max = promptShownMax): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** Same rotation as days.ts seedPromptFor (kept in sync: (day-1) mod count). */
function seedPromptFor(day: number): SeedPrompt {
  const list = prompts.prompts
  const idx = (((day - 1) % list.length) + list.length) % list.length
  return list[idx] ?? prompts.prologue
}

function shortDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

function ago(ms: number, now: number): string {
  const min = Math.max(0, Math.round((now - ms) / 60_000))
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const hr = Math.round(min / 60)
  if (hr < 48) return `${hr} h ago`
  return `${Math.round(hr / 24)} days ago`
}

async function readQueue(): Promise<{items: QueueItem[]; total: number}> {
  const [rows, total] = await Promise.all([
    redis.zRange(K.promptQueue, 0, queueShownMax - 1),
    redis.zCard(K.promptQueue),
  ])
  return {
    items: rows.map(r => ({prompt: r.member, score: r.score})),
    total,
  }
}

async function lastLog(): Promise<LogEntry | null> {
  try {
    const rows = await redis.zRange(SK.log, 0, 0, {by: 'rank', reverse: true})
    const raw = rows[0]?.member
    if (!raw) return null
    const e = JSON.parse(raw) as Partial<LogEntry>
    if (typeof e.at !== 'number' || typeof e.by !== 'string') return null
    return {
      at: e.at,
      by: e.by,
      removed: typeof e.removed === 'number' ? e.removed : 0,
      moved: typeof e.moved === 'string' ? e.moved : null,
    }
  } catch {
    return null
  }
}

async function appendLog(e: LogEntry): Promise<void> {
  await logModAction({
    mod: e.by,
    action: 'queue_edited',
    detail: `${e.removed} removed${e.moved ? `, moved ${e.moved}` : ''}`,
    source: ID,
    at: e.at,
  })
  try {
    await redis.zAdd(SK.log, {
      member: JSON.stringify({...e, n: Math.random().toString(36).slice(2, 8)}),
      score: e.at,
    })
    await redis.zRemRangeByRank(SK.log, 0, -(logMax + 1))
    await redis.expire(SK.log, userDataTtlSeconds)
  } catch (err) {
    console.error(`${ID}: audit log write failed`, err)
  }
}

async function rateLimited(user: string, now: number): Promise<boolean> {
  const key = SK.rate(user, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > writesPerMinute
}

/** Schedule text: today, then one line per upcoming day (queue first, then seeds). */
function scheduleText(args: {
  day: number
  todayPrompt: string | null
  closesAt: number | null
  queue: QueueItem[]
  queueTotal: number
}): string {
  const {day, todayPrompt, closesAt, queue, queueTotal} = args
  const lines: string[] = []
  if (todayPrompt) lines.push(`Day ${day} (live now): ${short(todayPrompt)}`)
  // Queued prompts beyond the shown ones still take days before the seeds resume.
  const queuedDays = queueTotal
  const daysListed = queuedDays + seedDaysShown
  for (let i = 1; i <= daysListed; i++) {
    const d = day + i
    const when =
      closesAt && closesAt > 0
        ? ` · ≈${shortDate(closesAt + (i - 1) * dayMs)}`
        : ''
    if (i <= queuedDays) {
      const item = queue[i - 1]
      if (!item) {
        // Queue longer than what we listed: jump to the first seed day.
        lines.push(
          `… ${queuedDays - queue.length} more queued question(s) (Days ${d} to ${day + queuedDays})`,
        )
        i = queuedDays
        continue
      }
      lines.push(`Day ${d}${when} · queued #${i}: ${short(item.prompt)}`)
    } else {
      lines.push(`Day ${d}${when} · seed: ${short(seedPromptFor(d).prompt)}`)
    }
  }
  return lines.join('\n')
}

async function onMenuUpcoming(): Promise<UiResponse> {
  if (!(await isModerator())) return toast('Only moderators can do that.')
  const day = await getCurrentDay()
  if (day < 1) return toast('Agora is not set up yet.')
  const [meta, {items, total}, last] = await Promise.all([
    getDayMeta(day),
    readQueue(),
    lastLog(),
  ])
  const now = Date.now()
  const fields: FormField[] = [
    {
      type: 'paragraph',
      name: 'schedule',
      label: 'Schedule',
      helpText:
        'Queued questions are asked first, oldest first; seed questions fill the other days. Dates are approximate (UTC).',
      disabled: true,
      defaultValue: scheduleText({
        day,
        todayPrompt: meta?.prompt ?? null,
        closesAt: meta?.closesAt ?? null,
        queue: items,
        queueTotal: total,
      }),
    },
  ]
  if (items.length > 0) {
    const options = items.map((it, i) => ({
      label: `#${i + 1} ${short(it.prompt, 80)}`,
      value: it.prompt,
    }))
    fields.push({
      type: 'select',
      name: 'remove',
      label: 'Remove from the queue',
      helpText: 'Selected questions are deleted from the queue.',
      multiSelect: true,
      options,
      defaultValue: [],
    })
    if (items.length > 1) {
      fields.push({
        type: 'select',
        name: 'front',
        label: 'Move to the front',
        helpText: 'This question will be asked next (tomorrow).',
        options: options.slice(1),
        defaultValue: [],
      })
    }
  }
  const queueLine =
    total === 0
      ? 'The queue is empty: seed questions run every day. Add questions with "Agora: Queue a prompt".'
      : `${total} queued question${total === 1 ? '' : 's'}${total > items.length ? ` (first ${items.length} shown)` : ''}.`
  const lastLine = last
    ? ` Last change: u/${last.by}, ${ago(last.at, now)}.`
    : ''
  return {
    showForm: {
      name: UPCOMING_FORM,
      form: {
        title: 'Upcoming Agora questions',
        description: `${queueLine}${lastLine}`,
        acceptLabel: items.length > 0 ? 'Save' : 'Close',
        fields,
      },
    },
  }
}

function stringList(raw: unknown): string[] {
  if (typeof raw === 'string') return raw ? [raw] : []
  if (!Array.isArray(raw)) return []
  return raw
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .filter(v => v.length <= 200)
    .slice(0, queueShownMax)
}

async function onFormUpcoming(
  values: Record<string, unknown>,
  username: string | null,
): Promise<UiResponse> {
  if (!(await isModerator())) return toast('Only moderators can do that.')
  const remove = [...new Set(stringList(values.remove))]
  const front = stringList(values.front)[0] ?? null
  if (remove.length === 0 && !front) return toast('No changes.')
  const now = Date.now()
  const who = username ?? 'moderator'
  if (await rateLimited(who, now))
    return toast('Too many changes. Try again in a minute.')

  const notes: string[] = []
  let removed = 0
  if (remove.length > 0) {
    removed = await redis.zRem(K.promptQueue, remove)
    // A removed community suggestion must not keep its pending author credit.
    for (const text of remove) {
      try {
        await clearPromptCredit(text)
      } catch (err) {
        console.error('subreddit-settings: clear prompt credit failed', err)
      }
    }
    const gone = remove.length - removed
    notes.push(`Removed ${removed} question${removed === 1 ? '' : 's'}.`)
    if (gone > 0)
      notes.push(`${gone} had already left the queue (asked or removed).`)
  }

  let moved: string | null = null
  if (front) {
    if (remove.includes(front)) {
      notes.push('The question to move was also removed, so it was not moved.')
    } else if ((await redis.zScore(K.promptQueue, front)) === undefined) {
      notes.push(
        `“${short(front, 40)}” is no longer queued, so it was not moved.`,
      )
    } else {
      const head = await redis.zRange(K.promptQueue, 0, 0)
      const headScore = head[0]?.score ?? now
      if (head[0]?.member !== front) {
        await redis.zAdd(K.promptQueue, {member: front, score: headScore - 1})
      }
      moved = front
      notes.push(`“${short(front, 40)}” is next.`)
    }
  }

  if (removed > 0 || moved) await appendLog({at: now, by: who, removed, moved})
  return toast(notes.join(' '), removed > 0 || moved !== null)
}

registerRoute(SubredditSettingsEndpoint.MenuUpcoming, 'POST', () =>
  onMenuUpcoming(),
)
registerRoute(SubredditSettingsEndpoint.FormUpcoming, 'POST', req =>
  onFormUpcoming(req.body, req.username),
)
