import assert from 'node:assert/strict'
import {describe, test} from 'node:test'
import {nextStreak} from '../src/server/scores.ts'

describe('nextStreak', () => {
  test('first finish starts a streak of 1', () => {
    assert.deepEqual(nextStreak(null, 5), {current: 1, best: 1, lastDay: 5})
  })

  test('finishing the next day extends the streak', () => {
    assert.deepEqual(nextStreak({current: 3, best: 3, lastDay: 4}, 5), {
      current: 4,
      best: 4,
      lastDay: 5,
    })
  })

  test('best is kept when the current streak is below it', () => {
    assert.deepEqual(nextStreak({current: 2, best: 7, lastDay: 9}, 10), {
      current: 3,
      best: 7,
      lastDay: 10,
    })
  })

  test('a missed day resets the streak to 1 and keeps best', () => {
    assert.deepEqual(nextStreak({current: 6, best: 6, lastDay: 3}, 5), {
      current: 1,
      best: 6,
      lastDay: 5,
    })
  })

  test('finishing the same day twice is a no-op', () => {
    const prev = {current: 2, best: 4, lastDay: 8}
    assert.deepEqual(nextStreak(prev, 8), prev)
  })

  test('an older day never rewinds the streak', () => {
    const prev = {current: 2, best: 4, lastDay: 8}
    assert.deepEqual(nextStreak(prev, 6), prev)
  })

  test('does not mutate its input', () => {
    const prev = {current: 1, best: 1, lastDay: 1}
    nextStreak(prev, 2)
    assert.deepEqual(prev, {current: 1, best: 1, lastDay: 1})
  })

  test('a run of consecutive days counts up', () => {
    let s = nextStreak(null, 1)
    for (let day = 2; day <= 5; day++) s = nextStreak(s, day)
    assert.deepEqual(s, {current: 5, best: 5, lastDay: 5})
  })
})
