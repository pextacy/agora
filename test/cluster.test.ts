import assert from 'node:assert/strict'
import {describe, it} from 'node:test'
import {
  answerKey,
  applyModDecisions,
  buildBoard,
  clusterAnswers,
  rankOf,
  seedBoard,
} from '../src/cluster/index.ts'
import type {Cluster} from '../src/cluster/types.ts'

function rep(answer: string, n: number): string[] {
  return Array.from({length: n}, () => answer)
}

/** Deterministic shuffle (LCG) so tests never depend on Math.random. */
function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items]
  let s = seed
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648
    const j = s % (i + 1)
    const a = out[i] as T
    out[i] = out[j] as T
    out[j] = a
  }
  return out
}

/** A messy "Name something you always forget at home" day. */
const MESSY: readonly string[] = [
  ...rep('Keys', 9),
  ...rep('keys', 4),
  'my keys',
  'The keys!',
  'KEYS',
  'car keys',
  'house key',
  'keyss',
  ...rep('Phone', 6),
  'phone',
  'my phone',
  'iPhone',
  'cell phone',
  'Cellphone',
  'smartphone',
  ...rep('Wallet', 5),
  'wallet',
  'walet',
  'Wallett',
  ...rep('Phone charger', 2),
  'charger',
  'Charger',
  ...rep('Umbrella', 3),
  'umbrela',
  'Sunglasses',
  'sun glasses',
  'sunglasses',
  'Water bottle',
  'waterbottle',
  'water bottle',
  'Lunch',
  'my lunch',
  'Headphones',
  'earbuds',
  'AirPods',
  'Mac & cheese',
  'macaroni and cheese',
  'the stove on',
  '!!!',
  '   ',
  'the',
  'Toothbrush',
]

function find(clusters: readonly Cluster[], key: string): Cluster {
  const c = clusters.find(x => x.key === key)
  assert.ok(
    c,
    `cluster ${key} missing in ${clusters.map(x => x.key).join(',')}`,
  )
  return c
}

describe('answerKey', () => {
  it('normalises and canonicalises', () => {
    assert.equal(answerKey('The Keys!'), 'key')
    assert.equal(answerKey('Cell Phone'), 'phone')
    assert.equal(answerKey('iPhone'), 'phone')
    assert.equal(answerKey('French Fries'), 'fry')
    assert.equal(answerKey('Mac & Cheese'), 'mac and cheese')
    assert.equal(answerKey('macaroni and cheese'), 'mac and cheese')
    assert.equal(answerKey('   '), '')
  })
})

describe('clusterAnswers', () => {
  const clusters = clusterAnswers(MESSY)

  it('groups case, article, plural, synonym and typo variants', () => {
    const key = find(clusters, 'key')
    assert.equal(key.count, 18)
    assert.equal(key.label, 'Keys')
    assert.equal(key.variants.keyss, undefined)

    const phone = find(clusters, 'phone')
    assert.equal(phone.count, 12)
    assert.equal(phone.label, 'Phone')

    const wallet = find(clusters, 'wallet')
    assert.equal(wallet.count, 8)
    assert.equal(wallet.label, 'Wallet')
    assert.deepEqual(Object.keys(wallet.variants).sort(), [
      'walet',
      'wallet',
      'wallett',
    ])

    const umbrella = find(clusters, 'umbrella')
    assert.equal(umbrella.count, 4)
  })

  it('groups spacing variants', () => {
    assert.equal(find(clusters, 'sunglass').count, 3)
    const bottle = find(clusters, 'water bottle')
    assert.equal(bottle.count, 3)
    assert.equal(bottle.variants.waterbottle, 1)
  })

  it('keeps distinct answers apart', () => {
    assert.equal(find(clusters, 'charger').count, 4)
    assert.equal(find(clusters, 'headphone').count, 3)
    assert.equal(find(clusters, 'mac and cheese').count, 2)
    assert.equal(find(clusters, 'lunch').count, 2)
    assert.equal(find(clusters, 'toothbrush').count, 1)
  })

  it('skips empty answers and conserves the total', () => {
    const total = clusters.reduce((s, c) => s + c.count, 0)
    assert.equal(total, MESSY.length - 3)
    for (const c of clusters) {
      const sum = Object.values(c.variants).reduce((s, n) => s + n, 0)
      assert.equal(sum, c.count, c.key)
      assert.ok(c.key.length > 0)
      assert.ok(c.variants[c.key] !== undefined, `key ${c.key} is a variant`)
    }
  })

  it('sorts by count desc then key asc', () => {
    for (let i = 1; i < clusters.length; i++) {
      const a = clusters[i - 1] as Cluster
      const b = clusters[i] as Cluster
      assert.ok(
        a.count > b.count || (a.count === b.count && a.key < b.key),
        `${a.key}(${a.count}) before ${b.key}(${b.count})`,
      )
    }
    assert.equal(clusters[0]?.key, 'key')
    assert.equal(clusters[1]?.key, 'phone')
  })

  it('is deterministic regardless of input order', () => {
    const expected = JSON.stringify(clusters)
    for (const seed of [1, 7, 42, 1234]) {
      assert.equal(
        JSON.stringify(clusterAnswers(shuffle(MESSY, seed))),
        expected,
      )
    }
    assert.equal(JSON.stringify(clusterAnswers([...MESSY].reverse())), expected)
  })

  it('label ties break by shortest then alphabetical', () => {
    const [c] = clusterAnswers(['pizza rolls', 'Pizza roll'])
    assert.equal(c?.count, 2)
    assert.equal(c?.label, 'Pizza roll')
    const [d] = clusterAnswers(['Tacos', 'tacos', 'taco'])
    assert.equal(d?.label, 'Tacos')
    const [e] = clusterAnswers(['donutS', 'Donuts'])
    assert.equal(e?.label, 'DonutS')
  })

  it('groups multi-word answers with the same token set', () => {
    const res = clusterAnswers([
      'cheese and mac',
      'mac and cheese',
      'mac and cheese',
    ])
    assert.equal(res.length, 1)
    assert.equal(res[0]?.count, 3)
    assert.equal(res[0]?.key, 'mac and cheese')
  })

  it('returns an empty list for no valid answers', () => {
    assert.deepEqual(clusterAnswers([]), [])
    assert.deepEqual(clusterAnswers(['', '  ', '?!', 'the']), [])
  })

  it('does not merge short look-alike words', () => {
    const res = clusterAnswers([
      'cake',
      'cake',
      'coke',
      'coke',
      'beer',
      'bear',
      'cat',
      'car',
    ])
    assert.equal(res.length, 6)
  })
})

describe('applyModDecisions', () => {
  const base = clusterAnswers(MESSY)

  it('returns a sorted copy for null decisions without mutating input', () => {
    const before = JSON.stringify(base)
    const out = applyModDecisions(base, null)
    assert.deepEqual(out, base)
    assert.notEqual(out, base)
    const first = out[0]
    assert.ok(first)
    first.variants.zzz = 1
    assert.equal(JSON.stringify(base), before)
  })

  it('merges clusters, keeping the target label and key', () => {
    const out = applyModDecisions(base, {
      rejected: [],
      merges: [['charger', 'phone']],
    })
    const phone = find(out, 'phone')
    assert.equal(phone.count, 16)
    assert.equal(phone.label, 'Phone')
    assert.equal(phone.variants.charger, 4)
    assert.equal(
      out.find(c => c.key === 'charger'),
      undefined,
    )
    assert.equal(
      out.reduce((s, c) => s + c.count, 0),
      base.reduce((s, c) => s + c.count, 0),
    )
  })

  it('resolves merge chains', () => {
    const out = applyModDecisions(base, {
      rejected: [],
      merges: [
        ['headphone', 'charger'],
        ['charger', 'phone'],
      ],
    })
    const phone = find(out, 'phone')
    assert.equal(phone.count, 12 + 4 + 3)
    assert.equal(phone.variants.headphone, 3)
    assert.equal(
      out.some(c => c.key === 'charger' || c.key === 'headphone'),
      false,
    )
  })

  it('ignores unknown keys, self merges and cycles', () => {
    const out = applyModDecisions(base, {
      rejected: ['nope'],
      merges: [
        ['phone', 'phone'],
        ['ghost', 'phone'],
        ['phone', 'ghost'],
        ['lunch', 'umbrella'],
        ['umbrella', 'lunch'],
      ],
    })
    assert.equal(find(out, 'phone').count, 12)
    assert.equal(find(out, 'umbrella').count, 6)
    assert.equal(
      out.some(c => c.key === 'lunch'),
      false,
    )
    assert.equal(out.length, base.length - 1)
  })

  it('drops rejected clusters and re-sorts', () => {
    const out = applyModDecisions(base, {
      rejected: ['key', 'stove on'],
      merges: [],
    })
    assert.equal(
      out.some(c => c.key === 'key'),
      false,
    )
    assert.equal(out[0]?.key, 'phone')
    assert.equal(out.length, base.length - 2)
  })

  it('merges before rejecting', () => {
    const out = applyModDecisions(base, {
      rejected: ['phone'],
      merges: [['charger', 'phone']],
    })
    assert.equal(
      out.some(c => c.key === 'phone' || c.key === 'charger'),
      false,
    )
  })

  it('re-sorts after a merge changes the order', () => {
    const out = applyModDecisions(base, {
      rejected: [],
      merges: [
        ['wallet', 'umbrella'],
        ['charger', 'umbrella'],
      ],
    })
    assert.equal(out[0]?.key, 'key')
    assert.equal(out[1]?.key, 'umbrella')
    assert.equal(out[1]?.count, 16)
  })
})

describe('buildBoard', () => {
  const clusters = clusterAnswers(MESSY)
  const total = MESSY.length - 3

  it('computes shares against the total of all given clusters', () => {
    const b = buildBoard(clusters, {size: 8, minCount: 2})
    assert.equal(b.total, total)
    assert.equal(b.tiles.length, 8)
    for (const t of b.tiles) {
      assert.equal(t.share, Math.round((t.count / total) * 100), t.key)
      assert.ok(t.count >= 2)
    }
    assert.equal(b.tiles[0]?.key, 'key')
    assert.equal(b.tiles[0]?.label, 'Keys')
    assert.deepEqual(b.ranked, clusters)
  })

  it('keeps the cluster order and includes key + variants as aliases', () => {
    const b = buildBoard(clusters, {size: 8, minCount: 2})
    assert.deepEqual(
      b.tiles.map(t => t.key),
      clusters.slice(0, 8).map(c => c.key),
    )
    const bottle = b.tiles.find(t => t.key === 'water bottle')
    assert.ok(bottle)
    assert.deepEqual([...bottle.aliases].sort(), [
      'water bottle',
      'waterbottle',
    ])
    for (const t of b.tiles) {
      assert.equal(t.aliases[0], t.key)
      assert.equal(new Set(t.aliases).size, t.aliases.length)
    }
  })

  it('applies minCount so rare answers never surface', () => {
    const b = buildBoard(clusters, {size: 100, minCount: 2})
    assert.ok(b.tiles.every(t => t.count >= 2))
    assert.equal(
      b.tiles.some(t => t.key === 'toothbrush'),
      false,
    )
    const all = buildBoard(clusters, {size: 100, minCount: 1})
    assert.equal(all.tiles.length, clusters.length)
  })

  it('allows fewer tiles than size', () => {
    const small = clusterAnswers(['a dog', 'dogs', 'cat', 'Cats', 'fish'])
    const b = buildBoard(small, {size: 8, minCount: 2})
    assert.equal(b.tiles.length, 2)
    assert.equal(b.total, 5)
    assert.deepEqual(
      b.tiles.map(t => t.share),
      [40, 40],
    )
  })

  it('handles an empty cluster list', () => {
    const b = buildBoard([], {size: 8, minCount: 2})
    assert.deepEqual(b, {tiles: [], total: 0, ranked: []})
  })

  it('total excludes mod-rejected clusters', () => {
    const decided = applyModDecisions(clusters, {rejected: ['key'], merges: []})
    const b = buildBoard(decided, {size: 8, minCount: 2})
    assert.equal(b.total, total - 18)
    assert.equal(b.tiles[0]?.key, 'phone')
    assert.equal(b.tiles[0]?.share, Math.round((12 / (total - 18)) * 100))
  })

  it('shares give 0 when total is 0', () => {
    const zero: Cluster[] = [{key: 'x', label: 'X', count: 0, variants: {x: 0}}]
    const b = buildBoard(zero, {size: 8, minCount: 0})
    assert.equal(b.tiles[0]?.share, 0)
  })
})

describe('seedBoard', () => {
  const seed: [string, number][] = [
    ['Keys', 40],
    ['Phone', 30],
    ['Wallet', 15],
    ['Water bottle', 10],
    ['Lunch', 5],
  ]

  it('turns [label, count] pairs into tiles with shares', () => {
    const b = seedBoard(seed, 8)
    assert.equal(b.total, 100)
    assert.deepEqual(
      b.tiles.map(t => [t.key, t.label, t.count, t.share]),
      [
        ['key', 'Keys', 40, 40],
        ['phone', 'Phone', 30, 30],
        ['wallet', 'Wallet', 15, 15],
        ['water bottle', 'Water bottle', 10, 10],
        ['lunch', 'Lunch', 5, 5],
      ],
    )
  })

  it('adds the no-space alias for multi-word labels', () => {
    const b = seedBoard(seed, 8)
    assert.deepEqual(b.tiles.find(t => t.key === 'key')?.aliases, ['key'])
    assert.deepEqual(b.tiles.find(t => t.key === 'water bottle')?.aliases, [
      'water bottle',
      'waterbottle',
    ])
  })

  it('limits tiles to size but keeps every entry ranked', () => {
    const b = seedBoard(seed, 3)
    assert.equal(b.tiles.length, 3)
    assert.equal(b.total, 100)
    assert.equal(b.ranked.length, 5)
    assert.deepEqual(
      b.ranked.map(c => c.key),
      ['key', 'phone', 'wallet', 'water bottle', 'lunch'],
    )
  })

  it('rounds shares', () => {
    const b = seedBoard(
      [
        ['A dog', 2],
        ['Cat', 1],
      ],
      8,
    )
    assert.deepEqual(
      b.tiles.map(t => t.share),
      [67, 33],
    )
  })

  it('is deterministic', () => {
    assert.deepEqual(seedBoard(seed, 8), seedBoard(seed, 8))
  })
})

describe('rankOf', () => {
  const ranked = clusterAnswers(MESSY)

  it('finds exact key and variant hits', () => {
    assert.equal(rankOf(ranked, 'Keys')?.index, 0)
    assert.equal(rankOf(ranked, 'the keys')?.cluster.key, 'key')
    assert.equal(rankOf(ranked, 'iPhone')?.index, 1)
    assert.equal(rankOf(ranked, 'Wallett')?.cluster.key, 'wallet')
    assert.equal(rankOf(ranked, 'waterbottle')?.cluster.key, 'water bottle')
  })

  it('returns a 0-based index matching the ranked array', () => {
    for (let i = 0; i < ranked.length; i++) {
      const c = ranked[i] as Cluster
      const r = rankOf(ranked, c.key)
      assert.equal(r?.index, i, c.key)
      assert.equal(r?.cluster, c)
    }
  })

  it('finds typo answers by similarity', () => {
    assert.equal(rankOf(ranked, 'umbrellla')?.cluster.key, 'umbrella')
    assert.equal(rankOf(ranked, 'toothbrsh')?.cluster.key, 'toothbrush')
  })

  it('returns null for unknown or empty answers', () => {
    assert.equal(rankOf(ranked, 'spaceship'), null)
    assert.equal(rankOf(ranked, ''), null)
    assert.equal(rankOf(ranked, 'the'), null)
    assert.equal(rankOf([], 'keys'), null)
  })

  it('every original answer finds its own cluster', () => {
    for (const raw of MESSY) {
      if (!answerKey(raw)) continue
      const r = rankOf(ranked, raw)
      assert.ok(r, raw)
      assert.ok(r.cluster.variants[answerKey(raw)] !== undefined, raw)
    }
  })

  it('works on mod-decided rankings', () => {
    const decided = applyModDecisions(ranked, {
      rejected: ['key'],
      merges: [['charger', 'phone']],
    })
    assert.equal(rankOf(decided, 'phone charger')?.index, 0)
    assert.equal(rankOf(decided, 'keys'), null)
  })
})
