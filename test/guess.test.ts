import assert from 'node:assert/strict'
import {describe, test} from 'node:test'
import {answerKey} from '../src/cluster/index.ts'
import type {StoredTile} from '../src/cluster/types.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {limits} from '../src/server/config.ts'
import {applyGuess, type StoredGuess, toGuessView} from '../src/server/guess.ts'

const NOW = 1_700_000_000_000

function tile(label: string, count: number, share: number): StoredTile {
  const key = answerKey(label)
  return {key, label, count, share, aliases: [key]}
}

function makeBoard(over: Partial<StoredBoard> = {}): StoredBoard {
  return {
    day: 4,
    prompt: 'Name something you always forget at home',
    seeded: false,
    total: 100,
    tiles: [
      tile('Phone', 40, 40),
      tile('Keys', 25, 25),
      tile('Wallet', 15, 15),
      tile('Umbrella', 10, 10),
    ],
    removed: [],
    ...over,
  }
}

function fresh(): StoredGuess {
  return {
    found: [],
    misses: [],
    missKeys: [],
    history: [],
    status: 'playing',
    finishedAt: null,
  }
}

/** Plays guesses in order, returning the final state and each result. */
function play(board: StoredBoard, guesses: string[], strikes = 3) {
  let g = fresh()
  const results: ReturnType<typeof applyGuess>[] = []
  for (const raw of guesses) {
    const r = applyGuess(board, g, raw, strikes, NOW)
    results.push(r)
    g = r.g
  }
  return {g, results}
}

describe('applyGuess', () => {
  test('hit marks the tile found and records history', () => {
    const board = makeBoard()
    const r = applyGuess(board, fresh(), 'phone', 3, NOW)
    assert.equal(r.result, 'hit')
    assert.equal(r.tileIndex, 0)
    assert.equal(r.finishedNow, false)
    assert.equal(r.g.found.length, 1)
    assert.deepEqual(r.g.history, ['hit'])
    assert.equal(r.g.status, 'playing')
    assert.equal(r.g.finishedAt, null)
    assert.deepEqual(r.g.misses, [])
  })

  test('hit matches a normalised variant (case, plural, article)', () => {
    const r = applyGuess(makeBoard(), fresh(), '  The KEY ', 3, NOW)
    assert.equal(r.result, 'hit')
    assert.equal(r.tileIndex, 1)
  })

  test('miss adds a strike and records the trimmed text', () => {
    const r = applyGuess(makeBoard(), fresh(), '  Banana ', 3, NOW)
    assert.equal(r.result, 'miss')
    assert.equal(r.tileIndex, null)
    assert.deepEqual(r.g.misses, ['Banana'])
    assert.equal(r.g.missKeys.length, 1)
    assert.deepEqual(r.g.history, ['miss'])
    assert.equal(r.g.status, 'playing')
    assert.equal(r.finishedNow, false)
  })

  test('repeat hit returns repeat with the tile index and no state change', () => {
    const board = makeBoard()
    const {g} = play(board, ['wallet'])
    const r = applyGuess(board, g, 'Wallets', 3, NOW)
    assert.equal(r.result, 'repeat')
    assert.equal(r.tileIndex, 2)
    assert.deepEqual(r.g.history, ['hit'])
    assert.deepEqual(r.g.misses, [])
    assert.equal(r.finishedNow, false)
  })

  test('repeat miss (same or near-same text) is not a strike', () => {
    const board = makeBoard()
    const {g, results} = play(board, ['banana', 'Bananas', 'BANANA'])
    assert.equal(results[1]?.result, 'repeat')
    assert.equal(results[2]?.result, 'repeat')
    assert.deepEqual(g.misses, ['Banana'])
    assert.deepEqual(g.history, ['miss'])
    assert.equal(g.status, 'playing')
  })

  test('invalid guesses (empty, whitespace, too long) cost nothing', () => {
    const board = makeBoard()
    const start = fresh()
    for (const raw of ['', '   ', 'x'.repeat(limits.guessMaxLength + 1)]) {
      const r = applyGuess(board, start, raw, 3, NOW)
      assert.equal(r.result, 'invalid', `raw=${JSON.stringify(raw)}`)
      assert.equal(r.tileIndex, null)
      assert.equal(r.finishedNow, false)
      assert.deepEqual(r.g, start)
    }
  })

  test('does not mutate the input guess', () => {
    const board = makeBoard()
    const g = fresh()
    const snapshot = structuredClone(g)
    applyGuess(board, g, 'phone', 3, NOW)
    applyGuess(board, g, 'banana', 3, NOW)
    assert.deepEqual(g, snapshot)
  })

  test('finding every tile wins the game', () => {
    const board = makeBoard()
    const {g, results} = play(board, [
      'umbrella',
      'phone',
      'banana',
      'keys',
      'wallet',
    ])
    assert.deepEqual(
      results.map(r => r.result),
      ['hit', 'hit', 'miss', 'hit', 'hit'],
    )
    assert.deepEqual(
      results.map(r => r.finishedNow),
      [false, false, false, false, true],
    )
    assert.equal(g.status, 'won')
    assert.equal(g.finishedAt, NOW)
    assert.deepEqual(g.history, ['hit', 'hit', 'miss', 'hit', 'hit'])
    assert.equal(toGuessView(board, g).score, 90)
  })

  test('three distinct misses lose the game', () => {
    const board = makeBoard()
    const {g, results} = play(board, ['banana', 'phone', 'apple', 'cherry'])
    assert.deepEqual(
      results.map(r => r.result),
      ['miss', 'hit', 'miss', 'miss'],
    )
    assert.equal(results[3]?.finishedNow, true)
    assert.equal(g.status, 'lost')
    assert.equal(g.finishedAt, NOW)
    assert.deepEqual(g.misses, ['Banana', 'Apple', 'Cherry'])
    assert.equal(toGuessView(board, g).strikes, limits.strikes)
  })

  test('respects the strikesMax argument', () => {
    const {g, results} = play(makeBoard(), ['banana'], 1)
    assert.equal(results[0]?.finishedNow, true)
    assert.equal(g.status, 'lost')
  })

  test('guesses after the game ends change nothing', () => {
    const board = makeBoard()
    const {g} = play(board, ['banana', 'apple', 'cherry'])
    const r = applyGuess(board, g, 'phone', 3, NOW + 1)
    assert.notEqual(r.result, 'hit')
    assert.equal(r.finishedNow, false)
    assert.equal(r.g.status, 'lost')
    assert.equal(r.g.finishedAt, NOW)
    assert.deepEqual(r.g.history, g.history)
  })

  test('score is the sum of found shares', () => {
    const board = makeBoard()
    const {g} = play(board, ['keys', 'umbrella'])
    assert.equal(toGuessView(board, g).score, 35)
  })

  test('mod-removed tiles cannot be hit', () => {
    const board = makeBoard({removed: [answerKey('Phone')]})
    const r = applyGuess(board, fresh(), 'phone', 3, NOW)
    assert.equal(r.result, 'miss')
  })
})

describe('toGuessView', () => {
  test('a new player sees every tile hidden, ranked 1..n', () => {
    const board = makeBoard()
    const v = toGuessView(board, null)
    assert.equal(v.boardDay, 4)
    assert.equal(v.prompt, board.prompt)
    assert.equal(v.seeded, false)
    assert.equal(v.totalAnswers, 100)
    assert.equal(v.strikesMax, limits.strikes)
    assert.equal(v.strikes, 0)
    assert.equal(v.status, 'playing')
    assert.equal(v.score, 0)
    assert.deepEqual(v.misses, [])
    assert.deepEqual(v.history, [])
    assert.deepEqual(v.tiles, [
      {rank: 1, label: null, share: null, found: false},
      {rank: 2, label: null, share: null, found: false},
      {rank: 3, label: null, share: null, found: false},
      {rank: 4, label: null, share: null, found: false},
    ])
  })

  test('while playing only found tiles are revealed', () => {
    const board = makeBoard()
    const {g} = play(board, ['wallet', 'banana'])
    const v = toGuessView(board, g)
    assert.deepEqual(v.tiles, [
      {rank: 1, label: null, share: null, found: false},
      {rank: 2, label: null, share: null, found: false},
      {rank: 3, label: 'Wallet', share: 15, found: true},
      {rank: 4, label: null, share: null, found: false},
    ])
    assert.equal(v.strikes, 1)
    assert.deepEqual(v.misses, ['Banana'])
    assert.deepEqual(v.history, ['hit', 'miss'])
    assert.equal(v.score, 15)
  })

  test('at game end every tile is revealed, found flags kept', () => {
    const board = makeBoard()
    const {g} = play(board, ['keys', 'banana', 'apple', 'cherry'])
    const v = toGuessView(board, g)
    assert.equal(v.status, 'lost')
    assert.deepEqual(v.tiles, [
      {rank: 1, label: 'Phone', share: 40, found: false},
      {rank: 2, label: 'Keys', share: 25, found: true},
      {rank: 3, label: 'Wallet', share: 15, found: false},
      {rank: 4, label: 'Umbrella', share: 10, found: false},
    ])
    assert.equal(v.score, 25)
  })

  test('seeded flag is passed through', () => {
    assert.equal(toGuessView(makeBoard({seeded: true}), null).seeded, true)
  })

  test('removed tiles are hidden and the rest re-ranked', () => {
    const board = makeBoard({removed: [answerKey('Keys')]})
    const {g} = play(board, ['wallet'])
    const v = toGuessView(board, g)
    assert.deepEqual(v.tiles, [
      {rank: 1, label: null, share: null, found: false},
      {rank: 2, label: 'Wallet', share: 15, found: true},
      {rank: 3, label: null, share: null, found: false},
    ])
  })

  test('a hit index refers to the re-ranked visible tiles', () => {
    const board = makeBoard({removed: [answerKey('Phone')]})
    const r = applyGuess(board, fresh(), 'umbrella', 3, NOW)
    assert.equal(r.result, 'hit')
    assert.equal(r.tileIndex, 2)
    assert.equal(toGuessView(board, r.g).tiles[2]?.found, true)
  })

  test('does not mutate the stored guess arrays it exposes', () => {
    const board = makeBoard()
    const {g} = play(board, ['banana'])
    const v = toGuessView(board, g)
    v.misses.push('x')
    v.history.push('hit')
    assert.deepEqual(g.misses, ['Banana'])
    assert.deepEqual(g.history, ['miss'])
  })
})
