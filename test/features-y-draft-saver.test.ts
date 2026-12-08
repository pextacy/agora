// Feature tests: draft-saver. Client-only feature (sessionStorage): the pure scope, key and
// clean-up helpers it stores drafts with.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {
  cleanDraft,
  DRAFT_MAX,
  draftKey,
  draftScope,
} from '../src/shared/features/draft-saver.ts'

test('draftScope prefers a valid post id, else the day', () => {
  assert.equal(draftScope('t3_abc123', 4), 't3_abc123')
  assert.equal(draftScope('T3_ABC', 4), 'T3_ABC')
  assert.equal(draftScope('t3_bad id', 4), 'day4')
  assert.equal(draftScope('t1_comment', 4), 'day4')
  assert.equal(draftScope(`t3_${'a'.repeat(30)}`, 4), 'day4')
  assert.equal(draftScope(null, 7), 'day7')
  assert.equal(draftScope(undefined, -1), 'unknown')
  assert.equal(draftScope(undefined, 1.5), 'unknown')
})

test('draftKey is namespaced per feature, scope and kind', () => {
  assert.equal(draftKey('t3_x', 'guess'), 'agora:f:draft-saver:t3_x:guess')
  assert.equal(draftKey('day2', 'answer'), 'agora:f:draft-saver:day2:answer')
  assert.notEqual(draftKey('t3_a', 'guess'), draftKey('t3_b', 'guess'))
})

test('cleanDraft keeps text as typed, drops blanks and control characters, caps length', () => {
  assert.equal(cleanDraft('  my keys'), '  my keys')
  assert.equal(cleanDraft('a\u0000b\nc'), 'abc')
  assert.equal(cleanDraft('   '), null)
  assert.equal(cleanDraft(''), null)
  assert.equal(cleanDraft(null), null)
  assert.equal(cleanDraft(42), null)
  assert.equal(cleanDraft('x'.repeat(500))?.length, DRAFT_MAX)
  // Caps by code point, so an emoji is never split in half.
  const emoji = '🔑'.repeat(DRAFT_MAX + 5)
  assert.equal(Array.from(cleanDraft(emoji) ?? '').length, DRAFT_MAX)
})
