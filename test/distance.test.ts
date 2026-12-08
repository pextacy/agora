import assert from 'node:assert/strict'
import {describe, it} from 'node:test'
import {editDistance, maxEditsFor, similar} from '../src/cluster/distance.ts'

describe('editDistance', () => {
  it('is 0 for equal strings', () => {
    assert.equal(editDistance('', ''), 0)
    assert.equal(editDistance('pizza', 'pizza'), 0)
  })

  it('counts insertions, deletions and substitutions', () => {
    assert.equal(editDistance('', 'abc'), 3)
    assert.equal(editDistance('abc', ''), 3)
    assert.equal(editDistance('kitten', 'sitting'), 3)
    assert.equal(editDistance('wallet', 'walet'), 1)
    assert.equal(editDistance('cat', 'cut'), 1)
    assert.equal(editDistance('flaw', 'lawn'), 2)
  })

  it('counts an adjacent transposition as one edit', () => {
    assert.equal(editDistance('ab', 'ba'), 1)
    assert.equal(editDistance('umbrella', 'umbrlela'), 1)
    assert.equal(editDistance('teh', 'the'), 1)
  })

  it('uses optimal string alignment (no edits inside a transposition)', () => {
    assert.equal(editDistance('ca', 'abc'), 3)
  })

  it('is symmetric', () => {
    const pairs: [string, string][] = [
      ['kitten', 'sitting'],
      ['ca', 'abc'],
      ['sunday', 'saturday'],
      ['a', 'xyz'],
    ]
    for (const [a, b] of pairs) {
      assert.equal(editDistance(a, b), editDistance(b, a), `${a}/${b}`)
    }
  })

  it('handles long strings (row buffers grow)', () => {
    const a = 'x'.repeat(100)
    const b = `${'x'.repeat(99)}y`
    assert.equal(editDistance(a, b), 1)
    assert.equal(editDistance('ab', 'ba'), 1)
  })

  it('bails out with a value above max', () => {
    assert.ok(editDistance('a', 'abcdef', 2) > 2)
    assert.ok(editDistance('abcdef', 'uvwxyz', 1) > 1)
    assert.equal(editDistance('wallet', 'walet', 1), 1)
    assert.equal(editDistance('wallet', 'walet', 0) > 0, true)
  })
})

describe('maxEditsFor', () => {
  // The implementation is stricter than the original spec (0 up to 4, 1 up to 8, else 2)
  // so short everyday words (cake/coke, beer/bear) never collide.
  it('gives no edits to short words', () => {
    for (const n of [0, 1, 2, 3, 4]) assert.equal(maxEditsFor(n), 0, `${n}`)
  })
  it('gives one edit to medium words', () => {
    for (const n of [5, 6, 7, 8]) assert.equal(maxEditsFor(n), 1, `${n}`)
  })
  it('gives two edits to long words', () => {
    for (const n of [9, 12, 30]) assert.equal(maxEditsFor(n), 2, `${n}`)
  })
  it('is monotonic', () => {
    for (let n = 1; n < 40; n++) assert.ok(maxEditsFor(n) >= maxEditsFor(n - 1))
  })
})

describe('similar', () => {
  it('accepts identical strings', () => {
    assert.equal(similar('', ''), true)
    assert.equal(similar('tv', 'tv'), true)
  })

  it('accepts typical typos', () => {
    assert.equal(similar('wallet', 'walet'), true)
    assert.equal(similar('umbrella', 'umbrela'), true)
    assert.equal(similar('umbrella', 'umbrlela'), true)
    assert.equal(similar('sandwich', 'sandwhich'), true)
    assert.equal(similar('chocolate', 'chocolote'), true)
    assert.equal(similar('restaurant', 'restuarant'), true)
    assert.equal(similar('pizza', 'piza'), true)
  })

  it('rejects different short words', () => {
    assert.equal(similar('cat', 'car'), false)
    assert.equal(similar('cake', 'coke'), false)
    assert.equal(similar('beer', 'bear'), false)
    assert.equal(similar('key', 'keyz'), false)
    assert.equal(similar('pasta', 'paste'), false)
  })

  it('rejects first-letter differences', () => {
    assert.equal(similar('hiking', 'biking'), false)
    assert.equal(similar('coffee', 'toffee'), false)
  })

  it('rejects empty vs non-empty', () => {
    assert.equal(similar('', 'a'), false)
    assert.equal(similar('pizza', ''), false)
  })

  it('rejects distances above the budget', () => {
    assert.equal(similar('wallet', 'wallflower'), false)
    assert.equal(similar('umbrella', 'umbreeelaa'), false)
  })

  it('is symmetric', () => {
    const words = [
      'wallet',
      'walet',
      'wallett',
      'pizza',
      'piza',
      'cake',
      'coke',
      'umbrella',
    ]
    for (const a of words) {
      for (const b of words) {
        assert.equal(similar(a, b), similar(b, a), `${a}/${b}`)
      }
    }
  })
})
