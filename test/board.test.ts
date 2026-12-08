import assert from 'node:assert/strict'
import {describe, test} from 'node:test'
import {answerKey} from '../src/cluster/index.ts'
import {buildStoredBoard} from '../src/server/board.ts'
import {limits, prompts} from '../src/server/config.ts'

const FOODS = [
  'Pizza',
  'Tacos',
  'Sushi',
  'Burger',
  'Salad',
  'Pasta',
  'Curry',
  'Ramen',
  'Pancakes',
  'Lasagna',
]

/** `n` copies of each label, in order. */
function repeat(labels: readonly string[], n: number): string[] {
  return labels.flatMap(l => Array.from({length: n}, () => l))
}

function seedPrompt(index: number) {
  const p = prompts.prompts[index]
  assert.ok(p, `prompts.prompts[${index}] exists`)
  return p
}

describe('buildStoredBoard: real boards', () => {
  test('enough answers with 3+ qualifying clusters build a real board', () => {
    const answers = [
      ...repeat(['Pizza'], 8),
      ...repeat(['Tacos'], 6),
      ...repeat(['Sushi'], 4),
      'Burger',
      'Salad',
    ]
    assert.equal(answers.length, limits.minAnswersForRealBoard)
    const {board, ranked} = buildStoredBoard({
      day: 7,
      prompt: 'Best food',
      promptId: 'p02',
      answers,
      decisions: null,
    })
    assert.equal(board.seeded, false)
    assert.equal(board.day, 7)
    assert.equal(board.prompt, 'Best food')
    assert.equal(board.total, 20)
    assert.deepEqual(board.removed, [])
    assert.deepEqual(
      board.tiles.map(t => [t.label, t.count, t.share]),
      [
        ['Pizza', 8, 40],
        ['Tacos', 6, 30],
        ['Sushi', 4, 20],
      ],
    )
    assert.equal(ranked.length, 5, 'ranked keeps rare clusters too')
    assert.ok(board.tiles.every(t => t.aliases.includes(t.key)))
  })

  test('board is capped at boardSize tiles', () => {
    const answers = repeat(FOODS, 2)
    const {board} = buildStoredBoard({
      day: 2,
      prompt: 'Best food',
      promptId: 'p02',
      answers,
      decisions: null,
    })
    assert.equal(board.seeded, false)
    assert.equal(board.tiles.length, limits.boardSize)
    assert.equal(board.total, 20)
    assert.ok(board.tiles.every(t => t.share === 10))
  })

  test('mod-rejected clusters are dropped from tiles and total', () => {
    const answers = [
      ...repeat(['Pizza'], 10),
      ...repeat(['Tacos'], 5),
      ...repeat(['Sushi'], 3),
      ...repeat(['Burger'], 2),
    ]
    const {board} = buildStoredBoard({
      day: 3,
      prompt: 'Best food',
      promptId: 'p02',
      answers,
      decisions: {rejected: [answerKey('Pizza')], merges: []},
    })
    assert.equal(board.seeded, false)
    assert.equal(board.total, 10)
    assert.deepEqual(
      board.tiles.map(t => [t.label, t.share]),
      [
        ['Tacos', 50],
        ['Sushi', 30],
        ['Burger', 20],
      ],
    )
  })
})

describe('buildStoredBoard: seeded fallback', () => {
  test('one answer below the threshold falls back to the prompt seed', () => {
    const answers = repeat(FOODS, 2).slice(0, limits.minAnswersForRealBoard - 1)
    const own = seedPrompt(1)
    const {board, ranked} = buildStoredBoard({
      day: 5,
      prompt: own.prompt,
      promptId: own.id,
      answers,
      decisions: null,
    })
    assert.equal(board.seeded, true)
    assert.equal(board.prompt, own.prompt)
    assert.equal(board.day, 5)
    assert.deepEqual(ranked, [])
    assert.deepEqual(
      board.tiles.map(t => t.label),
      own.seed.slice(0, limits.boardSize).map(([label]) => label),
    )
    const total = own.seed.reduce((sum, [, count]) => sum + count, 0)
    assert.equal(board.total, total)
  })

  test('enough answers but fewer than 3 qualifying tiles falls back', () => {
    const answers = [...repeat(['Pizza'], 10), ...repeat(['Tacos'], 9), 'Sushi']
    assert.equal(answers.length, limits.minAnswersForRealBoard)
    const own = seedPrompt(1)
    const {board, ranked} = buildStoredBoard({
      day: 5,
      prompt: own.prompt,
      promptId: own.id,
      answers,
      decisions: null,
    })
    assert.equal(board.seeded, true)
    assert.deepEqual(ranked, [])
    assert.equal(board.tiles[0]?.label, own.seed[0]?.[0])
  })

  test('rejections that leave < 3 tiles fall back to seeded', () => {
    const answers = repeat(FOODS.slice(0, 4), 5)
    const {board} = buildStoredBoard({
      day: 2,
      prompt: seedPrompt(0).prompt,
      promptId: seedPrompt(0).id,
      answers,
      decisions: {
        rejected: [answerKey('Pizza'), answerKey('Tacos')],
        merges: [],
      },
    })
    assert.equal(board.seeded, true)
  })

  test('a mod-queued prompt (no seed) uses the seed prompt for that day', () => {
    const day = 3
    const fallback = seedPrompt((day - 1) % prompts.prompts.length)
    const {board, ranked} = buildStoredBoard({
      day,
      prompt: 'A custom mod prompt',
      promptId: 'queued-abc123',
      answers: ['Pizza', 'Pizza'],
      decisions: null,
    })
    assert.equal(board.seeded, true)
    assert.equal(board.prompt, fallback.prompt)
    assert.deepEqual(ranked, [])
    assert.equal(board.tiles[0]?.label, fallback.seed[0]?.[0])
  })

  test('the mod-queued fallback wraps around the prompt list', () => {
    const day = prompts.prompts.length + 2
    const fallback = seedPrompt((day - 1) % prompts.prompts.length)
    const {board} = buildStoredBoard({
      day,
      prompt: 'Another custom prompt',
      promptId: '',
      answers: [],
      decisions: null,
    })
    assert.equal(board.seeded, true)
    assert.equal(board.prompt, fallback.prompt)
  })

  test('the prologue seed builds the day-0 board', () => {
    const {board} = buildStoredBoard({
      day: 0,
      prompt: prompts.prologue.prompt,
      promptId: prompts.prologue.id,
      answers: [],
      decisions: null,
    })
    assert.equal(board.seeded, true)
    assert.equal(board.prompt, prompts.prologue.prompt)
    assert.equal(board.tiles.length, limits.boardSize)
    assert.equal(board.tiles[0]?.label, prompts.prologue.seed[0]?.[0])
  })

  test('seeded shares are rounded percents of the seed total', () => {
    const own = seedPrompt(0)
    const {board} = buildStoredBoard({
      day: 1,
      prompt: own.prompt,
      promptId: own.id,
      answers: [],
      decisions: null,
    })
    for (const t of board.tiles) {
      assert.equal(t.share, Math.round((t.count / board.total) * 100))
    }
  })
})
