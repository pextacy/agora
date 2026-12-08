// Feature tests: focus-mode (Classic mode). The hiding is pure CSS; the test checks the
// stylesheet against the shared selector builder and the slot ids against game.html.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {
  CLASSIC_KEEP,
  CLASSIC_PREF,
  CLASSIC_SLOTS,
  classicCss,
  parseClassic,
} from '../src/shared/features/focus-mode.ts'

const squash = (s: string) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"/g, "'")
    .replace(/\s+/g, '')

test('parseClassic only accepts true', () => {
  assert.equal(CLASSIC_PREF, 'classicMode')
  assert.equal(parseClassic(true), true)
  for (const v of [false, 'true', 1, undefined, null])
    assert.equal(parseClassic(v), false)
})

test('classicCss hides direct slot children except the kept features', () => {
  const css = classicCss()
  assert.match(css, /^html\[data-classic='on'\]/)
  for (const s of CLASSIC_SLOTS) assert.ok(css.includes(`#${s}`), s)
  for (const id of CLASSIC_KEEP) assert.ok(css.includes(`.f-${id},`), id)
  assert.ok(CLASSIC_KEEP.includes('account-gate'))
  assert.ok(!CLASSIC_SLOTS.includes('slot-toolbar'))
})

test('focus-mode.css carries the same selector as classicCss()', () => {
  const file = squash(
    readFileSync('src/client/features/focus-mode.css', 'utf8'),
  )
  const rule = squash(classicCss()).replace('!important;}', '')
  assert.ok(file.includes(rule.split('{')[0] ?? 'x'), 'selector drifted')
})

test('the slots exist in game.html; core sections are not slots', () => {
  const html = readFileSync('public/game.html', 'utf8')
  for (const s of CLASSIC_SLOTS) assert.ok(html.includes(`id="${s}"`), s)
  for (const core of ['guess', 'ask', 'results', 'leaderboard'])
    assert.ok(!CLASSIC_SLOTS.includes(core))
})
