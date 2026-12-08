// Feature tests: loading-skeletons. Client-only feature (DOM placeholders at import time): the
// pure failure copy it adds to the core error box, and the placeholder sizes.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {limits} from '../src/server/config.ts'
import {
  failureText,
  SKELETON_ROWS,
  SKELETON_TILES,
} from '../src/shared/features/loading-skeletons.ts'

test('failureText fits the cause', () => {
  assert.equal(failureText(undefined, false).title, 'You are offline')
  // Offline wins over any code: the hint must point at the connection.
  assert.match(failureText('not_found', false).hint, /internet/)
  assert.equal(failureText('login_required', true).title, 'Log in to play')
  assert.match(failureText('not_found', true).title, /no game/)
  const generic = failureText(undefined, true)
  assert.equal(generic.title, 'Couldn’t load the game')
  assert.match(generic.hint, /Try again/)
  assert.deepEqual(failureText('server', true), generic)
})

test('failure copy follows the writing rules', () => {
  for (const code of [undefined, 'login_required', 'not_found', 'server']) {
    for (const online of [true, false]) {
      const t = failureText(code, online)
      for (const s of [t.title, t.hint]) {
        assert.ok(s.length > 0 && s.length <= 90, s)
        assert.ok(!/[—!]/.test(s), s)
        assert.ok(!/oops/i.test(s), s)
      }
    }
  }
})

test('placeholders match the usual board and stay small', () => {
  assert.equal(SKELETON_TILES, limits.boardSize)
  assert.ok(SKELETON_ROWS > 0 && SKELETON_ROWS <= limits.leaderboardSize)
})
