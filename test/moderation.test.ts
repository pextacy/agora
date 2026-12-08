import assert from 'node:assert/strict'
import {describe, test} from 'node:test'
import {filterAnswer, filterGuess} from '../src/server/moderation.ts'

const MAX = 60

// Terms from the source block list, assembled from fragments so the test
// file does not spell them out in plain text.
const SLUR = ['fa', 'gg', 'ot'].join('')
const SLUR2 = ['ki', 'ke'].join('')
const PROFANE = ['fu', 'ck'].join('')
const PROFANE2 = ['cu', 'nt'].join('')

function blocked(raw: string, code = 'blocked'): void {
  const r = filterAnswer(raw, MAX)
  assert.equal(r.ok, false, `expected blocked: ${JSON.stringify(raw)}`)
  if (!r.ok) {
    assert.equal(r.code, code, `code for ${JSON.stringify(raw)}`)
    assert.ok(r.reason.length > 0)
  }
}

function allowed(raw: string): void {
  const r = filterAnswer(raw, MAX)
  assert.equal(
    r.ok,
    true,
    `expected allowed: ${JSON.stringify(raw)} -> ${JSON.stringify(r)}`,
  )
}

describe('filterAnswer: slurs and obfuscation', () => {
  test('plain slur and profanity are blocked', () => {
    blocked(SLUR)
    blocked(SLUR2)
    blocked(PROFANE)
    blocked(PROFANE2)
  })

  test('case and plural forms are blocked', () => {
    blocked(SLUR.toUpperCase())
    blocked(`${SLUR}s`)
    blocked(`what a ${SLUR2}`)
  })

  test('leetspeak is blocked', () => {
    blocked('f4gg0t')
    blocked('k1k3')
    blocked('fvck')
    blocked('$lut')
    blocked('5hit')
  })

  test('repeated letters are blocked', () => {
    blocked(`fuuuu${PROFANE.slice(2)}`)
    blocked('faaaggggottt')
  })

  test('spacing and separators are blocked', () => {
    blocked(SLUR.split('').join(' '))
    blocked(SLUR.split('').join('.'))
    blocked(PROFANE.split('').join('-'))
    blocked(`${PROFANE2.slice(0, 2)} ${PROFANE2.slice(2)}`)
  })

  test('zero-width characters are blocked', () => {
    blocked(SLUR.split('').join('​'))
    blocked(PROFANE.split('').join('‍'))
    blocked(`﻿${SLUR2}`)
  })

  test('wildcard masking is blocked', () => {
    blocked('f*ck')
  })

  test('threats and hate phrases are blocked', () => {
    blocked('kill yourself')
    blocked('kys')
    blocked('i know where you live')
  })
})

describe('filterAnswer: personal info', () => {
  test('emails', () => {
    blocked('someone@example.com')
    blocked('me at gmail')
    blocked('name (at) mail (dot) com')
  })

  test('phone numbers', () => {
    blocked('call 555-867-1234')
    blocked('(212) 555 0199')
    blocked('+44 20 7946 0958')
  })

  test('URLs and domains', () => {
    blocked('https://example.org')
    blocked('www.something')
    blocked('visit x.com')
    blocked('mysite dot com')
  })

  test('Reddit and @ handles', () => {
    blocked('u/someone')
    blocked('/u/someone_else')
    blocked('ask @someone')
  })

  test('street addresses', () => {
    blocked('123 Main Street')
    blocked('42 Elm Rd')
    blocked('7 Oak Lane')
  })
})

describe('filterAnswer: length and emptiness', () => {
  test('empty and whitespace-only', () => {
    blocked('', 'empty')
    blocked('    ', 'empty')
    blocked('\n\t', 'empty')
    blocked('...', 'empty')
  })

  test('too long', () => {
    blocked('a'.repeat(MAX + 1), 'too_long')
    allowed('pizza '.repeat(10).trim())
    assert.equal(filterAnswer('abc', 2).ok, false)
  })

  test('too long is measured in characters, not UTF-16 units', () => {
    const text = 'Pizza\u{1F355}\u{1F355}'
    assert.equal(filterAnswer(text, 7).ok, true)
    assert.equal(filterAnswer(text, 6).ok, false)
  })
})

describe('filterAnswer: ordinary answers pass', () => {
  test('Scunthorpe-style words are allowed', () => {
    for (const w of [
      'Scunthorpe',
      'class',
      'assassin',
      'cocktail',
      'Dickens',
      'grape',
      'Essex',
      'cucumber',
      'shiitake mushrooms',
      'Japan',
      'raccoon',
      'analysis',
      'title',
      'cum laude',
      'pussy willow',
      'Sussex',
      'therapist',
      'spice',
      'spices',
      'spiced',
      'pen is mightier',
      'skyscraper',
    ])
      allowed(w)
  })

  test('mild words are allowed', () => {
    allowed('damn good coffee')
    allowed('hell yes')
    allowed('crap weather')
  })

  test('ordinary answers are allowed', () => {
    for (const w of [
      'pizza',
      'my grandma',
      'Sunday mornings',
      'the smell of rain',
      'tacos al pastor',
      'cats',
      '221B Baker Street',
      'the year 2000',
      'one million dollars',
      'Pi is 3.1415926',
      "I don't know",
    ])
      allowed(w)
  })

  test('clean form is returned with collapsed whitespace and capital', () => {
    const r = filterAnswer('  hot   chocolate ', MAX)
    assert.deepEqual(r, {ok: true, clean: 'Hot chocolate'})
  })
})

describe('filterGuess', () => {
  test('accepts ordinary guesses and returns clean form', () => {
    assert.deepEqual(filterGuess('  pizza  ', MAX), {ok: true, clean: 'Pizza'})
  })

  test('rejects empty and too long', () => {
    assert.deepEqual(filterGuess('', MAX), {ok: false})
    assert.deepEqual(filterGuess('   ', MAX), {ok: false})
    assert.deepEqual(filterGuess('x'.repeat(MAX + 1), MAX), {ok: false})
  })

  test('only checks length, not content', () => {
    assert.equal(filterGuess('someone@example.com', MAX).ok, true)
  })
})
