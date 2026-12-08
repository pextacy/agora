// Feature tests: mod-export. Pure CSV helpers (quoting, formula defusing, layout), row/summary
// builders, the starts counter, and the mods-only export route after a real game.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import '../src/server/features/mod-export.ts'
import {getBoard} from '../src/server/board.ts'
import {prompts} from '../src/server/config.ts'
import {getCurrentDay} from '../src/server/days.ts'
import {readModLog} from '../src/server/features/mod-audit-log-store.ts'
import {
  exportRows,
  exportSummary,
  MEK,
  parseDay,
} from '../src/server/features/mod-export.ts'
import {Endpoint, type GuessRsp, type StateRsp} from '../src/shared/api.ts'
import {
  csvCell,
  csvDataUrl,
  EXPORT_HEADER,
  exportCsv,
  exportFilename,
  ModExportEndpoint,
  type ModExportRsp,
  pct,
} from '../src/shared/features/mod-export.ts'
import {
  as,
  asMod,
  err,
  get,
  mem,
  ok,
  post,
  useHarness,
} from './helpers/mod-audit-log-harness.ts'

useHarness()

const exportDay = (day?: number | string) =>
  get<ModExportRsp>(
    day === undefined
      ? ModExportEndpoint.Board
      : `${ModExportEndpoint.Board}?day=${day}`,
  )

const board = {
  day: 0,
  prompt: 'p',
  seeded: false,
  total: 10,
  tiles: [
    {key: 'a', label: 'A, the "best"', count: 5, share: 50, aliases: ['a']},
    {key: 'b', label: '=HYPERLINK()', count: 3, share: 30, aliases: ['b']},
    {key: 'c', label: 'C', count: 2, share: 20, aliases: ['c']},
  ],
  removed: ['c'],
}

// ------------------------------------------------------------------ pure helpers

test('csvCell quotes and defuses formulas', () => {
  assert.equal(csvCell(null), '')
  assert.equal(csvCell(5), '5')
  assert.equal(csvCell(-5), '-5')
  assert.equal(csvCell(true), 'true')
  assert.equal(csvCell('plain'), 'plain')
  assert.equal(csvCell('a,b'), '"a,b"')
  assert.equal(csvCell('say "hi"'), '"say ""hi"""')
  assert.equal(csvCell('=1+1'), "'=1+1")
  assert.equal(csvCell('@cmd'), "'@cmd")
  assert.equal(csvCell('-2'), "'-2")
  assert.equal(csvCell('line\nbreak'), '"line\nbreak"')
})

test('pct, filename, data URL, parseDay', () => {
  assert.equal(pct(1, 3), 33.3)
  assert.equal(pct(1, 0), null)
  assert.equal(exportFilename('Ask_Sub', 4), 'agora-Ask_Sub-day-4.csv')
  assert.equal(exportFilename('../x', 4), 'agora-x-day-4.csv')
  assert.match(csvDataUrl('a,b\n'), /^data:text\/csv;charset=utf-8,a%2Cb%0A$/)
  assert.equal(parseDay(null, 5), 5)
  assert.equal(parseDay('', 5), 5)
  assert.equal(parseDay('3', 5), 3)
  for (const bad of ['0', '6', '-1', '1.5', 'x', '9999999']) {
    assert.equal(parseDay(bad, 5), null, bad)
  }
})

test('exportRows skips removed tiles; exportSummary never reports fewer players than finishers', () => {
  const rows = exportRows(board, {
    finishers: 4,
    finds: new Map([
      ['a', 3],
      ['c', 4],
    ]),
  })
  assert.deepEqual(rows, [
    {
      rank: 1,
      label: 'A, the "best"',
      share: 50,
      answers: 5,
      foundBy: 3,
      findRate: 75,
    },
    {
      rank: 2,
      label: '=HYPERLINK()',
      share: 30,
      answers: 3,
      foundBy: 0,
      findRate: 0,
    },
  ])
  const s = exportSummary(2, board, 'Prompt', 1, 4)
  assert.equal(s.players, 4)
  assert.equal(s.finishRate, 100)
  assert.equal(exportSummary(2, board, 'P', 8, 4).finishRate, 50)
  assert.equal(exportSummary(2, board, 'P', 0, 0).finishRate, null)
  const csv = exportCsv(rows, s)
  const lines = csv.split('\n')
  assert.equal(lines[0], EXPORT_HEADER.join(','))
  assert.equal(lines[1], '1,"A, the ""best""",50,5,3,75')
  assert.equal(lines[2], "2,'=HYPERLINK(),30,3,0,0")
  assert.equal(lines[3], '')
  assert.equal(
    lines[4],
    'day,prompt,seeded,total_answers,players,finishers,finish_rate_pct',
  )
  assert.equal(lines[5], '2,Prompt,false,10,4,4,100')
  assert.ok(csv.endsWith('\n'))
})

// ------------------------------------------------------------------ route

test('export route: login required, mods only, validates the day', async () => {
  as(undefined)
  err(await exportDay(), 401, 'login_required')
  as('t2_bob')
  err(await exportDay(), 403, 'blocked')
  const s = ok(await get<StateRsp>(Endpoint.State))
  assert.deepEqual(s.extras?.['mod-export'], {isMod: false})
  asMod()
  err(await exportDay(0), 400, 'empty')
  err(await exportDay(99), 400, 'empty')
  err(await exportDay('abc'), 400, 'empty')
})

test('export after a real game: aggregates only, no names or ids', async () => {
  const day = await getCurrentDay()
  const b = await getBoard(day - 1)
  assert.ok(b, 'the install seeds a board for day 1')
  // Alice plays: one hit, then misses until the game ends.
  as('t2_alice', 'alice_name')
  const hit = prompts.prologue.seed[0]?.[0] ?? ''
  let last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: hit}))
  assert.equal(last.result, 'hit')
  for (const j of [
    'Volcano',
    'Dinosaur',
    'Spaceship',
    'Xylophone',
    'Zeppelin',
  ]) {
    if (last.state.status !== 'playing') break
    last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: j}))
  }
  assert.notEqual(last.state.status, 'playing')
  assert.equal(mem.get(MEK.starts(day)), '1')
  // Bob starts but does not finish.
  as('t2_bob')
  ok(await post<GuessRsp>(Endpoint.Guess, {guess: 'Volcano'}))
  assert.equal(mem.get(MEK.starts(day)), '2')

  asMod()
  const r = ok(await exportDay(day))
  assert.equal(r.summary.day, day)
  assert.equal(r.summary.players, 2)
  assert.equal(r.summary.finishers, 1)
  assert.equal(r.summary.finishRate, 50)
  assert.equal(r.rows.length, b.tiles.length - b.removed.length)
  assert.equal(r.rows[0]?.foundBy, 1)
  assert.equal(r.rows[0]?.findRate, 100)
  assert.equal(r.filename, `agora-testsub-day-${day}.csv`)
  assert.doesNotMatch(r.csv, /alice|t2_|bob/i)
  assert.match(r.csv.split('\n')[1] ?? '', /^1,/)
  const log = await readModLog(0, 1)
  assert.equal(log.entries[0]?.action, 'board_exported')
})

test('a day without a board is a 404', async () => {
  asMod()
  ok(await post(Endpoint.FormRollover, {confirm: true}))
  const day = await getCurrentDay()
  // Remove the freshly built board to simulate a missing one.
  mem.del(`agora:day:${day - 1}:board`)
  err(await exportDay(day), 404, 'no_board')
})
