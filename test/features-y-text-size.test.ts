// Feature tests: text-size. Pure helpers, plus a check that the stylesheet's zoom values match
// the shared table (the CSS is static, the table drives the Settings picker).
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {
  parseTextSize,
  TEXT_SIZE_DEFAULT,
  TEXT_SIZES,
  textSizeNote,
  textSizeZoom,
} from '../src/shared/features/text-size.ts'

test('parseTextSize falls back to medium', () => {
  assert.equal(TEXT_SIZE_DEFAULT, 'm')
  for (const s of ['s', 'm', 'l', 'xl']) assert.equal(parseTextSize(s), s)
  assert.equal(parseTextSize('XL'), 'm')
  assert.equal(parseTextSize(undefined), 'm')
  assert.equal(parseTextSize(2), 'm')
})

test('textSizeZoom grows with the size', () => {
  const z = TEXT_SIZES.map(s => textSizeZoom(s.value))
  assert.deepEqual(
    z,
    [...z].sort((a, b) => a - b),
  )
  assert.equal(textSizeZoom('m'), 1)
  assert.equal(textSizeZoom('junk'), 1)
})

test('textSizeNote', () => {
  assert.equal(textSizeNote('m'), 'Standard size.')
  assert.equal(textSizeNote('xl'), 'Extra large: text and buttons at 125%.')
  assert.equal(textSizeNote('s'), 'Small: text and buttons at 90%.')
  for (const s of TEXT_SIZES) assert.doesNotMatch(textSizeNote(s.value), /—|!/)
})

test('text-size.css has one zoom rule per non-default size, matching the table', () => {
  const css = readFileSync('src/client/features/text-size.css', 'utf8')
  for (const s of TEXT_SIZES) {
    const rule = new RegExp(
      `html\\[data-text-size='${s.value}'\\] body \\{\\s*zoom: ([0-9.]+);`,
    ).exec(css)
    if (s.value === 'm') {
      assert.equal(rule, null)
      continue
    }
    assert.ok(rule, `missing rule for ${s.value}`)
    assert.equal(Number(rule[1]), s.zoom)
  }
})
