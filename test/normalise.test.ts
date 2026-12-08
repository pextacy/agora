import assert from 'node:assert/strict'
import {describe, it} from 'node:test'
import {
  cleanDisplay,
  normalise,
  singularise,
  tokens,
} from '../src/cluster/normalise.ts'
import {canonical, SYNONYMS} from '../src/cluster/synonyms.ts'

describe('normalise', () => {
  it('lowercases, strips punctuation and collapses whitespace', () => {
    assert.equal(normalise('  Pizza!!  '), 'pizza')
    assert.equal(normalise('ICE   CREAM'), 'ice cream')
    assert.equal(normalise('hot-dog'), 'hot dog')
    assert.equal(normalise('🍕 Pizza 🍕'), 'pizza')
  })

  it('strips diacritics', () => {
    assert.equal(normalise('Café'), 'cafe')
    assert.equal(normalise('Jalapeño'), 'jalapeno')
    assert.equal(normalise('crème brûlée'), 'creme brulee')
  })

  it('turns & into "and" and removes apostrophes', () => {
    assert.equal(normalise('Rock & Roll'), 'rock and roll')
    assert.equal(normalise('Mac&Cheese'), 'mac and cheese')
    assert.equal(normalise("Mom's car"), 'mom car')
    assert.equal(normalise('Mom’s car'), 'mom car')
    assert.equal(normalise("don't"), 'dont')
  })

  it('drops leading articles and possessives', () => {
    assert.equal(normalise('The Keys!'), 'key')
    assert.equal(normalise('my phone'), 'phone')
    assert.equal(normalise('a sandwich'), 'sandwich')
    assert.equal(normalise('an apple'), 'apple')
    assert.equal(normalise('Your wallet'), 'wallet')
    assert.equal(normalise('our dog'), 'dog')
    assert.equal(normalise('some cookies'), 'cookie')
    assert.equal(normalise('the my phone'), 'phone')
  })

  it('keeps articles that are not leading', () => {
    assert.equal(normalise('Staring at the wall'), 'stare at the wall')
  })

  it('singularises every word', () => {
    assert.equal(normalise('French Fries'), 'french fry')
    assert.equal(normalise('car keys'), 'car key')
    assert.equal(normalise('Sunglasses'), 'sunglass')
  })

  it('returns empty string when nothing is left', () => {
    assert.equal(normalise(''), '')
    assert.equal(normalise('   '), '')
    assert.equal(normalise('!!!'), '')
    assert.equal(normalise('🎉🎉'), '')
    assert.equal(normalise('the'), '')
    assert.equal(normalise('A'), '')
  })

  it('is idempotent on typical answers', () => {
    for (const raw of [
      'The Keys!',
      'French Fries',
      'Café au lait',
      'Mac & Cheese',
      'my phone charger',
      'Sunglasses',
      'children',
    ]) {
      const once = normalise(raw)
      assert.equal(normalise(once), once, raw)
    }
  })
})

describe('singularise', () => {
  it('handles -ies', () => {
    assert.equal(singularise('babies'), 'baby')
    assert.equal(singularise('fries'), 'fry')
    assert.equal(singularise('puppies'), 'puppy')
    assert.equal(singularise('cookies'), 'cookie')
  })

  it('handles -es after s/x/z/ch/sh', () => {
    assert.equal(singularise('boxes'), 'box')
    assert.equal(singularise('churches'), 'church')
    assert.equal(singularise('dishes'), 'dish')
    assert.equal(singularise('buses'), 'bus')
    assert.equal(singularise('glasses'), 'glass')
  })

  it('handles -ves for common words', () => {
    assert.equal(singularise('knives'), 'knife')
    assert.equal(singularise('leaves'), 'leaf')
    assert.equal(singularise('wolves'), 'wolf')
  })

  it('strips a trailing s', () => {
    assert.equal(singularise('cats'), 'cat')
    assert.equal(singularise('keys'), 'key')
    assert.equal(singularise('phones'), 'phone')
  })

  it('keeps words ending in ss/us/is and short words', () => {
    assert.equal(singularise('glass'), 'glass')
    assert.equal(singularise('bus'), 'bus')
    assert.equal(singularise('virus'), 'virus')
    assert.equal(singularise('cactus'), 'cactus')
    assert.equal(singularise('tennis'), 'tennis')
    assert.equal(singularise('gas'), 'gas')
    assert.equal(singularise('yes'), 'yes')
  })

  it('maps irregular plurals', () => {
    assert.equal(singularise('children'), 'child')
    assert.equal(singularise('people'), 'person')
    assert.equal(singularise('men'), 'man')
    assert.equal(singularise('women'), 'woman')
    assert.equal(singularise('mice'), 'mouse')
    assert.equal(singularise('feet'), 'foot')
    assert.equal(singularise('teeth'), 'tooth')
    assert.equal(singularise('geese'), 'goose')
  })

  it('leaves singular words alone', () => {
    for (const w of ['pizza', 'dog', 'phone', 'key', 'news']) {
      assert.equal(singularise(w), w)
    }
  })
})

describe('tokens', () => {
  it('splits on spaces and drops empties', () => {
    assert.deepEqual(tokens('mac and cheese'), ['mac', 'and', 'cheese'])
    assert.deepEqual(tokens(''), [])
    assert.deepEqual(tokens('  a  b '), ['a', 'b'])
  })
})

describe('cleanDisplay', () => {
  it('trims, collapses spaces and capitalises the first letter', () => {
    assert.equal(cleanDisplay('  pizza   rolls '), 'Pizza rolls')
    assert.equal(cleanDisplay('iPhone'), 'IPhone')
    assert.equal(cleanDisplay(''), '')
  })
})

describe('synonyms', () => {
  it('maps whole phrases', () => {
    assert.equal(canonical('cell phone'), 'phone')
    assert.equal(canonical('cellphone'), 'phone')
    assert.equal(canonical('iphone'), 'phone')
    assert.equal(canonical('television'), 'tv')
    assert.equal(canonical('refrigerator'), 'fridge')
    assert.equal(canonical('mum'), 'mom')
    assert.equal(canonical('puppy'), 'dog')
    assert.equal(canonical('car key'), 'key')
  })

  it('maps phrase-safe tokens inside longer phrases', () => {
    assert.equal(canonical('mum car'), 'mom car')
    assert.equal(canonical('sofa cushion'), 'couch cushion')
  })

  it('does not rewrite meaning-changing words inside phrases', () => {
    assert.equal(canonical('dish washer'), 'dish washer')
    assert.equal(canonical('mobile home'), 'mobile home')
  })

  it('returns unknown input unchanged', () => {
    assert.equal(canonical('pizza'), 'pizza')
    assert.equal(canonical(''), '')
    assert.equal(canonical('constructor'), 'constructor')
    assert.equal(canonical('to string'), 'to string')
  })

  it('xmas and christmas meet', () => {
    assert.equal(
      canonical(normalise('Xmas')),
      canonical(normalise('Christmas')),
    )
  })

  it('is idempotent for every entry', () => {
    for (const [k, v] of Object.entries(SYNONYMS)) {
      assert.equal(canonical(canonical(k)), canonical(k), k)
      assert.equal(canonical(v), v, `value of ${k}`)
    }
  })

  it('keys are already in normalised form', () => {
    for (const k of Object.keys(SYNONYMS)) {
      assert.equal(normalise(k), k, k)
    }
  })
})
