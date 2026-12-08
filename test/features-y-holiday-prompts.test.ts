// Feature tests: holiday-prompts. Pure date helpers and the special-day data (every seed passes
// the same answer filter / grouping checks as config/prompts.json) are unit-tested; the rollover
// path (special prompt preferred on a matching UTC date, queued questions first, setting off,
// no repeat on a second rollover the same date, seeded board from the special seed) and the
// calendar route run end to end through the real router with the in-memory mocks.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  scheduler,
  settings,
} from '@devvit/web/server'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'
import '../src/server/features/holiday-prompts.ts'
import holidayJson from '../config/holiday-prompts.json' with {type: 'json'}
import {answerKey, matchGuess, seedBoard} from '../src/cluster/index.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard} from '../src/server/board.ts'
import {limits, prompts} from '../src/server/config.ts'
import {choosePromptForDay, getDayMeta, seedFor} from '../src/server/days.ts'
import {
  calendar,
  dateOfDayOpening,
  HOLIDAY_SETTING,
  HOLIDAYS,
  holidayById,
  holidayFor,
  parseHolidays,
  READS_PER_MINUTE,
} from '../src/server/features/holiday-prompts.ts'
import {findSpecialSeed} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {filterAnswer} from '../src/server/moderation.ts'
import {isCategory} from '../src/shared/features/content.ts'
import {
  dayInYear,
  daysUntil,
  type HolidayCalendarRsp,
  type HolidayExtras,
  HolidayPromptsEndpoint,
  inDaysText,
  isHolidayExtras,
  isHolidayWhen,
  isLeapYear,
  isoDate,
  matchesDate,
  nextOccurrence,
  nthWeekday,
  shortDate,
} from '../src/shared/features/holiday-prompts.ts'

const ID = 'holiday-prompts'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string
/** Usernames getModerators reports as moderators. */
let mods: string[] = []
/** Subreddit setting values settings.get returns. */
let settingValues: Record<string, unknown> = {}

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}

function stub<T extends object>(target: T, name: string, value: unknown) {
  const own = Object.getOwnPropertyDescriptor(target, name)
  Object.defineProperty(target, name, {
    value,
    configurable: true,
    writable: true,
  })
  restore.push(() => {
    if (own) Object.defineProperty(target, name, own)
    else delete (target as Record<string, unknown>)[name]
  })
}

/** Redis commands other registered features may call that the shared mock lacks. */
function patchMissingRedis(): void {
  const rankRange = redis.zRange.bind(redis)
  stub(
    redis,
    'zRange',
    async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: {by: 'score' | 'lex' | 'rank'; reverse?: boolean},
    ) => {
      if (opts?.by !== 'score') return rankRange(key, start, stop, opts)
      const lo = start === '-inf' ? -Infinity : Number(start)
      const hi = stop === '+inf' || stop === 'inf' ? Infinity : Number(stop)
      const all = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= lo && m.score <= hi)
      return opts.reverse ? all.reverse() : all
    },
  )
  stub(
    redis,
    'zRemRangeByScore',
    async (key: string, min: number, max: number) => {
      const gone = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
  stub(redis, 'hScan', async (key: string, cursor: number) => {
    const entries = Object.entries(mem.hGetAll(key))
    const page = entries.slice(cursor, cursor + 50)
    const next = cursor + 50 >= entries.length ? 0 : cursor + 50
    return {
      cursor: next,
      fieldValues: page.map(([field, value]) => ({field, value})),
    }
  })
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
  stub(reddit, 'getModerators', () => ({
    all: async () => mods.map(username => ({username})),
  }))
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
  })
  stub(realtime, 'send', async () => undefined)
  stub(settings, 'getAll', async () => ({...settingValues}))
  stub(settings, 'get', async (name: string) => settingValues[name])
  stub(scheduler, 'runJob', async () => 'job1')
  server = createServer(async (req, rsp) => {
    await runWithContext(
      {
        appName: 'agora',
        subredditName: 'testsub',
        subredditId: 't5_test',
        postId: ctx.postId,
        userId: ctx.userId,
        username: ctx.username,
      } as unknown as Context,
      () => onReq(req, rsp),
    )
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  serverURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  for (const r of restore.reverse()) r()
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close(err => (err ? reject(err) : resolve()))
  })
})

beforeEach(async () => {
  mem.reset()
  fake.reset()
  mods = []
  settingValues = {}
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice')
})

// ------------------------------------------------------------------ http helpers

async function get<T>(path: string): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`)
  return {status: rsp.status, body: (await rsp.json()) as T}
}

async function post<T>(
  path: string,
  body: unknown,
): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  })
  return {status: rsp.status, body: (await rsp.json()) as T}
}

function ok<T extends object>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const state = async () => ok(await get<StateRsp>(Endpoint.State))

const calendarRoute = () =>
  get<HolidayCalendarRsp | ErrorRsp>(HolidayPromptsEndpoint.Calendar)
const utc = (s: string) => Date.parse(s)
const HALLOWEEN = utc('2027-10-31T00:00:00Z')
const PLAIN_DAY = utc('2027-10-12T00:00:00Z')

// ------------------------------------------------------------------ pure date helpers

test('nthWeekday, leap years and dayInYear', () => {
  assert.equal(nthWeekday(2026, 11, 4, 4), 26)
  assert.equal(nthWeekday(2025, 11, 4, 4), 27)
  assert.equal(nthWeekday(2027, 11, 4, 4), 25)
  assert.equal(nthWeekday(2026, 5, 1, -1), 25)
  assert.equal(nthWeekday(2026, 2, 0, 5), null)
  assert.equal(isLeapYear(2028), true)
  assert.equal(isLeapYear(2100), false)
  assert.equal(isLeapYear(2000), true)
  assert.equal(dayInYear({month: 2, day: 29}, 2027), null)
  assert.equal(dayInYear({month: 2, day: 29}, 2028), 29)
  assert.equal(dayInYear({month: 11, weekday: 4, nth: 4}, 2026), 26)
})

test('isHolidayWhen validates rules', () => {
  assert.equal(isHolidayWhen({month: 1, day: 1}), true)
  assert.equal(isHolidayWhen({month: 11, weekday: 4, nth: 4}), true)
  assert.equal(isHolidayWhen({month: 5, weekday: 1, nth: -1}), true)
  assert.equal(isHolidayWhen({month: 13, day: 1}), false)
  assert.equal(isHolidayWhen({month: 1, day: 0}), false)
  assert.equal(isHolidayWhen({month: 1, weekday: 7, nth: 1}), false)
  assert.equal(isHolidayWhen({month: 1, weekday: 1, nth: 6}), false)
  assert.equal(isHolidayWhen(null), false)
  assert.equal(isHolidayWhen('1-1'), false)
})

test('matchesDate, nextOccurrence, daysUntil, texts', () => {
  assert.equal(matchesDate({month: 10, day: 31}, HALLOWEEN + 5_000), true)
  assert.equal(matchesDate({month: 10, day: 31}, PLAIN_DAY), false)
  assert.equal(
    matchesDate({month: 11, weekday: 4, nth: 4}, utc('2026-11-26T12:00:00Z')),
    true,
  )
  const from = utc('2026-03-01T15:00:00Z')
  assert.equal(isoDate(nextOccurrence({month: 2, day: 29}, from)), '2028-02-29')
  assert.equal(isoDate(nextOccurrence({month: 3, day: 1}, from)), '2026-03-01')
  assert.equal(daysUntil(nextOccurrence({month: 3, day: 1}, from), from), 0)
  assert.equal(daysUntil(nextOccurrence({month: 3, day: 3}, from), from), 2)
  assert.equal(inDaysText(0), 'Today')
  assert.equal(inDaysText(1), 'Tomorrow')
  assert.equal(inDaysText(12), 'In 12 days')
  assert.equal(shortDate('2027-10-31'), '31 Oct')
  assert.equal(shortDate('nope'), 'nope')
})

test('holidayFor uses the UTC date the new day runs on', () => {
  assert.equal(holidayFor(HALLOWEEN)?.id, 'h-halloween')
  assert.equal(holidayFor(PLAIN_DAY), null)
  // Forced open on the evening before: the day runs until 1 Nov 00:00, so it is Halloween's.
  const eve = utc('2027-10-30T20:00:00Z')
  assert.equal(isoDate(dateOfDayOpening(eve)), '2027-10-31')
  assert.equal(holidayFor(eve)?.id, 'h-halloween')
  // Forced open on Halloween evening: it mostly runs on 1 Nov.
  assert.equal(holidayFor(utc('2027-10-31T20:00:00Z')), null)
  assert.equal(holidayFor(utc('2026-11-26T00:00:00Z'))?.id, 'h-harvest')
  assert.equal(holidayFor(utc('2028-02-29T00:00:00Z'))?.id, 'h-leap-day')
})

test('parseHolidays drops malformed entries and duplicate ids', () => {
  const good = HOLIDAYS[0]
  assert.ok(good)
  const out = parseHolidays({
    holidays: [
      good,
      {...good},
      {...good, id: 'bad id'},
      {...good, id: 'h-x', when: {month: 2}},
      {...good, id: 'h-y', seed: [['A', 0]]},
      {...good, id: 'h-z', prompt: '  '},
      null,
      'x',
    ],
  })
  assert.deepEqual(
    out.map(h => h.id),
    [good.id],
  )
  assert.deepEqual(parseHolidays(null), [])
  assert.deepEqual(parseHolidays({holidays: 5}), [])
})

// ------------------------------------------------------------------ data

test('every special day in the JSON loads and is well formed', () => {
  assert.equal(HOLIDAYS.length, holidayJson.holidays.length)
  assert.ok(HOLIDAYS.length >= 12)
  const seedTexts = new Set(
    [prompts.prologue, ...prompts.prompts].map(p => p.prompt.toLowerCase()),
  )
  const texts = new Set<string>()
  for (const h of HOLIDAYS) {
    assert.ok(isCategory(h.category), `${h.id} theme`)
    assert.ok(h.name.length > 0 && h.name.length <= 24, h.id)
    assert.ok([...h.emoji].length <= 2, `${h.id} emoji`)
    assert.ok(h.prompt.length <= 70, h.id)
    for (const s of [h.prompt, h.name]) {
      assert.ok(!s.includes('—') && !s.includes('!'), `${h.id} "${s}"`)
    }
    const t = h.prompt.toLowerCase()
    assert.ok(!seedTexts.has(t) && !texts.has(t), `${h.id} prompt repeats`)
    texts.add(t)
    // Every rule happens at least once in the next 8 years.
    assert.ok(Number.isFinite(nextOccurrence(h.when, HALLOWEEN)), h.id)
  }
  // No two special days share a date in the coming years.
  for (let y = 2026; y <= 2034; y++) {
    const dates = HOLIDAYS.map(h => dayInYear(h.when, y))
      .map((d, i) => (d === null ? null : `${HOLIDAYS[i]?.when.month}-${d}`))
      .filter(d => d !== null)
    assert.equal(new Set(dates).size, dates.length, `clash in ${y}`)
  }
})

test('special day seeds pass the answer filter and group onto their own tiles', () => {
  for (const h of HOLIDAYS) {
    assert.ok(h.seed.length >= limits.boardSize + 2, h.id)
    for (const [i, [label, count]] of h.seed.entries()) {
      assert.ok([...label].length <= limits.answerMaxLength, `${h.id} ${label}`)
      const f = filterAnswer(label, limits.answerMaxLength)
      assert.ok(f.ok, `${h.id} "${label}" rejected`)
      assert.equal(f.clean.toLowerCase(), label.toLowerCase(), label)
      const prev = h.seed[i - 1]
      if (prev) assert.ok(prev[1] >= count, `${h.id} order at ${label}`)
    }
    const keys = h.seed.map(([l]) => answerKey(l))
    assert.equal(new Set(keys).size, keys.length, `${h.id}: ${keys.join(',')}`)
    const full = seedBoard(h.seed, h.seed.length).tiles
    for (const [label] of h.seed) {
      const own = full.findIndex(t => t.key === answerKey(label))
      assert.equal(matchGuess(label, full), own, `${h.id} "${label}"`)
    }
    const top = seedBoard(h.seed, limits.boardSize).tiles
    const sum = top.reduce((s, t) => s + t.share, 0)
    assert.ok(sum >= 70 && sum <= 100, `${h.id} shares ${sum}`)
    assert.ok(
      top.every(t => t.share > 0),
      h.id,
    )
  }
})

test('special seeds are found by id from the core lookups', () => {
  const h = holidayById('h-halloween')
  assert.ok(h)
  assert.equal(findSpecialSeed('h-halloween')?.prompt, h.prompt)
  assert.equal(findSpecialSeed('h-nope'), null)
  assert.equal(findSpecialSeed(''), null)
  assert.equal(seedFor('h-halloween')?.seed[0]?.[0], 'Witch')
  assert.equal(seedFor('p01')?.id, 'p01')
})

// ------------------------------------------------------------------ rollover path

test('choosePromptForDay prefers the special question on its date', async () => {
  assert.deepEqual(await choosePromptForDay(5, HALLOWEEN), {
    prompt: holidayById('h-halloween')?.prompt,
    promptId: 'h-halloween',
  })
  assert.equal((await choosePromptForDay(5, PLAIN_DAY)).promptId, 'p05')
  // Day 1 always opens with the first seed question.
  assert.equal((await choosePromptForDay(1, HALLOWEEN)).promptId, 'p01')
})

test('a queued question beats the special one', async () => {
  await redis.zAdd(K.promptQueue, {member: 'Name a mod question', score: 1})
  assert.deepEqual(await choosePromptForDay(5, HALLOWEEN), {
    prompt: 'Name a mod question',
    promptId: '',
  })
  assert.equal((await choosePromptForDay(6, HALLOWEEN)).promptId, 'h-halloween')
})

test('the setting turns special questions off', async () => {
  settingValues = {[HOLIDAY_SETTING]: false}
  assert.equal((await choosePromptForDay(5, HALLOWEEN)).promptId, 'p05')
})

test('rollover on Halloween asks the Halloween question once, with its own seeded board', async () => {
  const r = await rollover(HALLOWEEN, {force: true})
  assert.equal(r.rolled, true)
  const meta = await getDayMeta(2)
  assert.equal(meta?.promptId, 'h-halloween')
  assert.equal(meta?.prompt, holidayById('h-halloween')?.prompt)

  // State extras on the special day's post name it.
  const postId = meta?.postId
  assert.ok(postId)
  as('t2_alice', postId)
  const x = (await state()).extras?.[ID]
  assert.ok(isHolidayExtras(x))
  assert.deepEqual((x as HolidayExtras).ask, {
    id: 'h-halloween',
    name: 'Halloween',
    emoji: '🎃',
  })

  // A second (forced) rollover the same date does not repeat it.
  assert.equal((await rollover(HALLOWEEN + 60_000, {force: true})).rolled, true)
  assert.equal((await getDayMeta(3))?.promptId, 'p03')
  // Day 2 had no answers: its seeded board is the Halloween one.
  const b = await getBoard(2)
  assert.ok(b?.seeded)
  assert.equal(b.prompt, holidayById('h-halloween')?.prompt)
  assert.equal(b.tiles[0]?.label, 'Witch')
  // The plain day's post carries no special-day extras.
  as('t2_alice', (await getDayMeta(3))?.postId ?? '')
  assert.equal((await state()).extras?.[ID], undefined)
})

// ------------------------------------------------------------------ calendar route

test('calendar: every special day, soonest first, no question text', async () => {
  const c = ok(await calendarRoute())
  assert.equal(c.enabled, true)
  assert.equal(c.days.length, HOLIDAYS.length)
  for (let i = 1; i < c.days.length; i++) {
    assert.ok((c.days[i - 1]?.inDays ?? 0) <= (c.days[i]?.inDays ?? 0))
  }
  for (const d of c.days) {
    assert.match(d.next, /^\d{4}-\d{2}-\d{2}$/)
    assert.ok(d.inDays >= 0 && d.inDays <= 366 * 4 + 1, d.id)
    assert.equal(Object.hasOwn(d, 'prompt'), false)
  }
  assert.deepEqual(calendar(Date.now()), c.days)
  settingValues = {[HOLIDAY_SETTING]: false}
  assert.equal(ok(await calendarRoute()).enabled, false)
})

test('calendar: works logged out and is rate limited', async () => {
  as(undefined)
  ok(await calendarRoute())
  as('t2_alice')
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await calendarRoute())
  err(await calendarRoute(), 429, 'rate_limited')
})
