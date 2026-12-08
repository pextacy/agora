import assert from 'node:assert/strict'
import {describe, it} from 'node:test'
import {buildBoard, clusterAnswers, seedBoard} from '../src/cluster/cluster.ts'
import {isRepeatMiss, matchGuess} from '../src/cluster/match.ts'

const TILES = [
  {key: 'key', aliases: ['key']},
  {key: 'phone', aliases: ['phone']},
  {key: 'wallet', aliases: ['wallet', 'walet']},
  {key: 'sunglass', aliases: ['sunglass']},
  {key: 'umbrella', aliases: ['umbrella']},
  {key: 'lunch', aliases: ['lunch']},
  {key: 'water bottle', aliases: ['water bottle', 'waterbottle']},
  {key: 'mac and cheese', aliases: ['mac and cheese']},
] as const

function m(guess: string): number {
  return matchGuess(guess, TILES)
}

describe('matchGuess: exact and normalised', () => {
  it('matches exact keys', () => {
    assert.equal(m('key'), 0)
    assert.equal(m('phone'), 1)
    assert.equal(m('lunch'), 5)
  })

  it('ignores case, punctuation, articles and plurals', () => {
    assert.equal(m('The Keys!'), 0)
    assert.equal(m('KEYS'), 0)
    assert.equal(m('my phone'), 1)
    assert.equal(m('phones'), 1)
    assert.equal(m('Wallets'), 2)
    assert.equal(m('Sunglasses'), 3)
    assert.equal(m('umbrellas'), 4)
    assert.equal(m('  lunch?? '), 5)
  })

  it('matches stored variants', () => {
    assert.equal(m('walet'), 2)
    assert.equal(m('waterbottle'), 6)
  })

  it('matches spacing variants', () => {
    assert.equal(m('sun glasses'), 3)
    assert.equal(m('Water Bottles'), 6)
    assert.equal(m('water-bottle'), 6)
  })
})

describe('matchGuess: synonyms', () => {
  it('maps synonyms onto the canonical tile', () => {
    assert.equal(m('cell phone'), 1)
    assert.equal(m('Cellphone'), 1)
    assert.equal(m('iPhone'), 1)
    assert.equal(m('smartphone'), 1)
    assert.equal(m('car keys'), 0)
    assert.equal(m('house key'), 0)
    assert.equal(m('Mac & Cheese'), 7)
    assert.equal(m('macaroni and cheese'), 7)
    assert.equal(m('mac n cheese'), 7)
  })

  it('matches synonyms against boards built from raw answers', () => {
    const b = buildBoard(
      clusterAnswers([
        'TV',
        'tv',
        'Fridge',
        'fridge',
        'Mom',
        'mom',
        'Dog',
        'dogs',
      ]),
      {size: 8, minCount: 2},
    )
    const at = (g: string): string | undefined =>
      b.tiles[matchGuess(g, b.tiles)]?.key
    assert.equal(at('television'), 'tv')
    assert.equal(at('Telly'), 'tv')
    assert.equal(at('refrigerator'), 'fridge')
    assert.equal(at('Mum'), 'mom')
    assert.equal(at('mother'), 'mom')
    assert.equal(at('puppy'), 'dog')
    assert.equal(at('doggo'), 'dog')
  })
})

describe('matchGuess: typos', () => {
  it('accepts small typos on longer words', () => {
    assert.equal(m('umbrela'), 4)
    assert.equal(m('umbrellla'), 4)
    assert.equal(m('umbrlela'), 4)
    assert.equal(m('wallett'), 2)
    assert.equal(m('sunglases'), 3)
    assert.equal(m('water botle'), 6)
  })

  it('prefers the closest alias, then the lower index', () => {
    const tiles = [
      {key: 'marshmallow', aliases: ['marshmallow']},
      {key: 'marshmellow', aliases: ['marshmellow']},
    ]
    assert.equal(matchGuess('marshmelow', tiles), 1)
    assert.equal(matchGuess('marshmalow', tiles), 0)
    const dup = [
      {key: 'sandwich', aliases: ['sandwich']},
      {key: 'sandwich', aliases: ['sandwich']},
    ]
    assert.equal(matchGuess('sandwhich', dup), 0)
  })
})

describe('matchGuess: token containment', () => {
  it('matches a single content word inside a multi-word answer', () => {
    assert.equal(m('bottle'), 6)
    assert.equal(m('bottle of water'), 6)
    assert.equal(m('cold water bottle'), 6)
    assert.equal(m('cheese'), 7)
  })

  it('matches a multi-word guess containing a one-word answer with a modifier', () => {
    assert.equal(m('my lunch'), 5)
    assert.equal(m('big umbrella'), 4)
  })

  it('does not let a guess test two answers at once', () => {
    assert.equal(m('phone wallet'), -1)
    assert.equal(m('keys and phone'), -1)
  })
})

describe('matchGuess: no false positives', () => {
  it('returns -1 for empty and stop-word guesses', () => {
    assert.equal(m(''), -1)
    assert.equal(m('   '), -1)
    assert.equal(m('!!!'), -1)
    assert.equal(m('the'), -1)
    assert.equal(m('a'), -1)
    assert.equal(m('my'), -1)
    assert.equal(m('and'), -1)
    assert.equal(m('the and'), -1)
  })

  it('does not match short fragments or near-miss short words', () => {
    assert.equal(m('wa'), -1)
    assert.equal(m('ke'), -1)
    assert.equal(m('keyz'), -1)
    assert.equal(m('kay'), -1)
    assert.equal(m('lunchbox'), -1)
  })

  it('does not match unrelated words', () => {
    assert.equal(m('pizza'), -1)
    assert.equal(m('car'), -1)
    assert.equal(m('glasses'), -1)
    assert.equal(m('key chain'), -1)
    assert.equal(m('dog'), -1)
  })

  it('does not confuse similar-looking everyday words', () => {
    const tiles = [
      {key: 'cake', aliases: ['cake']},
      {key: 'beer', aliases: ['beer']},
      {key: 'pasta', aliases: ['pasta']},
      {key: 'hike', aliases: ['hike']},
      {key: 'coffee', aliases: ['coffee']},
    ]
    assert.equal(matchGuess('coke', tiles), -1)
    assert.equal(matchGuess('bear', tiles), -1)
    assert.equal(matchGuess('paste', tiles), -1)
    assert.equal(matchGuess('bike', tiles), -1)
    assert.equal(matchGuess('toffee', tiles), -1)
    assert.equal(matchGuess('cakes', tiles), 0)
    assert.equal(matchGuess('beers', tiles), 1)
  })

  it('returns -1 with no tiles', () => {
    assert.equal(matchGuess('phone', []), -1)
  })
})

describe('matchGuess: seeded boards', () => {
  const b = seedBoard(
    [
      ['Keys', 40],
      ['Phone', 30],
      ['Water bottle', 10],
      ['Ice cream', 8],
    ],
    8,
  )
  it('matches labels, typos and spacing variants', () => {
    assert.equal(matchGuess('keys', b.tiles), 0)
    assert.equal(matchGuess('smartphone', b.tiles), 1)
    assert.equal(matchGuess('waterbottle', b.tiles), 2)
    assert.equal(matchGuess('icecream', b.tiles), 3)
    assert.equal(matchGuess('ice-cream', b.tiles), 3)
    assert.equal(matchGuess('tacos', b.tiles), -1)
  })
})

describe('isRepeatMiss', () => {
  const misses = ['pizza', 'charger', 'toothbrush']

  it('detects exact and normalised repeats', () => {
    assert.equal(isRepeatMiss('pizza', misses), true)
    assert.equal(isRepeatMiss('Pizzas!', misses), true)
    assert.equal(isRepeatMiss('the charger', misses), true)
    assert.equal(isRepeatMiss('tooth brush', misses), true)
  })

  it('detects typo repeats', () => {
    assert.equal(isRepeatMiss('piza', misses), true)
    assert.equal(isRepeatMiss('chargr', misses), true)
    assert.equal(isRepeatMiss('tootbrush', misses), true)
  })

  it('is false for new guesses, empty guesses and no misses', () => {
    assert.equal(isRepeatMiss('pasta', misses), false)
    assert.equal(isRepeatMiss('keys', misses), false)
    assert.equal(isRepeatMiss('', misses), false)
    assert.equal(isRepeatMiss('the', misses), false)
    assert.equal(isRepeatMiss('pizza', []), false)
  })
})
