// Feature tests: whats-new. Client-only feature: the changelog data and the pure "show it?"
// helpers that drive the once-per-version modal.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {
  parseSeen,
  shouldAutoShow,
  unseenEntries,
  WHATS_NEW,
  WHATS_NEW_AUTO_MAX,
  WHATS_NEW_VERSION,
  type WhatsNewEntry,
} from '../src/shared/features/whats-new.ts'

const list: WhatsNewEntry[] = [
  {version: 'v3', date: 'c', items: ['three']},
  {version: 'v2', date: 'b', items: ['two']},
  {version: 'v1', date: 'a', items: ['one']},
]

test('the changelog is well formed and follows the copy rules', () => {
  assert.ok(WHATS_NEW.length > 0)
  assert.equal(WHATS_NEW_VERSION, WHATS_NEW[0]?.version)
  const versions = WHATS_NEW.map(e => e.version)
  assert.equal(new Set(versions).size, versions.length, 'unique versions')
  assert.deepEqual([...versions].sort().reverse(), versions, 'newest first')
  for (const e of WHATS_NEW) {
    assert.ok(e.items.length > 0 && e.items.length <= 6, e.version)
    for (const i of e.items) {
      assert.ok(i.length <= 140, i)
      assert.ok(!i.includes('—'), `no em dash: ${i}`)
      assert.ok(!i.includes('!'), `no exclamation: ${i}`)
      assert.match(i, /^[A-Z“"']/u, `sentence case: ${i}`)
    }
  }
})

test('parseSeen accepts only a short version string', () => {
  assert.equal(parseSeen(null), null)
  assert.equal(parseSeen('v1'), null)
  assert.equal(parseSeen({seen: 3}), null)
  assert.equal(parseSeen({seen: ''}), null)
  assert.equal(parseSeen({seen: 'x'.repeat(40)}), null)
  assert.equal(parseSeen({seen: 'v2', at: 1}), 'v2')
})

test('unseenEntries returns what is newer than the seen version, capped', () => {
  assert.deepEqual(
    unseenEntries('v1', list, 5).map(e => e.version),
    ['v3', 'v2'],
  )
  assert.deepEqual(
    unseenEntries('v2', list, 5).map(e => e.version),
    ['v3'],
  )
  assert.deepEqual(unseenEntries('v3', list, 5), [])
  // Unknown or missing: everything, capped.
  assert.deepEqual(
    unseenEntries(null, list, 2).map(e => e.version),
    ['v3', 'v2'],
  )
  assert.deepEqual(
    unseenEntries('gone', list, 1).map(e => e.version),
    ['v3'],
  )
  assert.deepEqual(unseenEntries(null, list, -1), [])
  assert.ok(unseenEntries(null).length <= WHATS_NEW_AUTO_MAX)
})

test('shouldAutoShow: once per version, never on a first visit', () => {
  assert.equal(shouldAutoShow(null, 'v3', true), false)
  assert.equal(shouldAutoShow('v1', 'v3', true), false)
  assert.equal(shouldAutoShow(null, 'v3', false), true)
  assert.equal(shouldAutoShow('v2', 'v3', false), true)
  assert.equal(shouldAutoShow('v3', 'v3', false), false)
})
