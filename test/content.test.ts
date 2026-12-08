// Content checks for config/prompts.json (feature "content"): 91 seed prompts (p00 prologue +
// p01–p90) with unique ids, valid categories, short labels that pass the answer filter, and
// seed boards whose every label groups onto its own tile.
import assert from 'node:assert/strict'
import {describe, it} from 'node:test'
import {answerKey, matchGuess, seedBoard} from '../src/cluster/index.ts'
import {limits, prompts, type SeedPrompt} from '../src/server/config.ts'
import {categoryFor} from '../src/server/features/content.ts'
import {filterAnswer} from '../src/server/moderation.ts'
import {
  CATEGORIES,
  CATEGORY_META,
  isCategory,
  themeOf,
} from '../src/shared/features/content.ts'

const all: readonly SeedPrompt[] = [prompts.prologue, ...prompts.prompts]

function categoryOf(p: SeedPrompt): unknown {
  return (p as SeedPrompt & {category?: unknown}).category
}

describe('prompts.json shape', () => {
  it('has 91 prompts: the prologue plus 90 rotating prompts', () => {
    assert.equal(all.length, 91)
    assert.equal(prompts.prompts.length, 90)
  })

  it('ids are unique and stable (p00 prologue, p01..p90 in order)', () => {
    const ids = all.map(p => p.id)
    assert.equal(new Set(ids).size, ids.length, 'duplicate prompt id')
    assert.equal(prompts.prologue.id, 'p00')
    for (const [i, p] of prompts.prompts.entries()) {
      assert.equal(p.id, `p${String(i + 1).padStart(2, '0')}`)
    }
  })

  it('prompt texts are unique, non-empty and reasonably short', () => {
    const texts = all.map(p => p.prompt.trim().toLowerCase())
    assert.equal(new Set(texts).size, texts.length, 'duplicate prompt text')
    for (const p of all) {
      assert.ok(p.prompt.trim().length > 10, p.id)
      assert.ok(p.prompt.length <= 120, p.id)
    }
  })

  it('every prompt has a known category and every category is used', () => {
    const used = new Set<string>()
    for (const p of all) {
      const c = categoryOf(p)
      assert.ok(isCategory(c), `${p.id} category ${String(c)}`)
      used.add(c)
    }
    assert.deepEqual([...used].sort(), [...CATEGORIES].sort())
    for (const c of CATEGORIES) {
      const meta = CATEGORY_META[c]
      assert.ok(meta.emoji && meta.label && meta.blurb, c)
      assert.equal(themeOf(c).category, c)
    }
  })

  it('categoryFor resolves by id, then by exact prompt text; unknown -> null', () => {
    for (const p of all) {
      assert.equal(categoryFor(p.id, null), categoryOf(p))
      assert.equal(
        categoryFor(null, `  ${p.prompt.toUpperCase()}  `),
        categoryOf(p),
      )
    }
    assert.equal(categoryFor('', 'A mod-queued question?'), null)
    assert.equal(categoryFor(null, null), null)
    assert.equal(categoryFor('p999', null), null)
  })
})

describe('seed boards', () => {
  it('each seed has 10+ entries with positive integer counts, sorted descending', () => {
    for (const p of all) {
      assert.ok(p.seed.length >= limits.boardSize + 2, p.id)
      for (const [i, [label, count]] of p.seed.entries()) {
        assert.equal(typeof label, 'string', p.id)
        assert.ok(Number.isInteger(count) && count > 0, `${p.id} ${label}`)
        const prev = p.seed[i - 1]
        if (prev) assert.ok(prev[1] >= count, `${p.id} order at ${label}`)
      }
    }
  })

  it(`labels are <= ${limits.answerMaxLength} chars and pass filterAnswer`, () => {
    assert.equal(limits.answerMaxLength, 30)
    for (const p of all) {
      for (const [label] of p.seed) {
        assert.ok(
          [...label].length <= limits.answerMaxLength,
          `${p.id} "${label}" too long`,
        )
        const f = filterAnswer(label, limits.answerMaxLength)
        assert.ok(f.ok, `${p.id} "${label}" rejected: ${f.ok ? '' : f.reason}`)
        // cleanDisplay may only capitalise the first letter ("iPods" -> "IPods").
        assert.equal(
          f.clean.toLowerCase(),
          label.toLowerCase(),
          `${p.id} "${label}" not clean`,
        )
      }
    }
  })

  it('labels within one seed never group together (distinct answer keys)', () => {
    for (const p of all) {
      const keys = p.seed.map(([l]) => answerKey(l))
      for (const [i, k] of keys.entries())
        assert.ok(k, `${p.id} "${p.seed[i]?.[0]}" has an empty key`)
      assert.equal(
        new Set(keys).size,
        keys.length,
        `${p.id} has labels sharing a key: ${keys.join(', ')}`,
      )
    }
  })

  it('a seeded board always fills every tile', () => {
    for (const p of all) {
      const built = seedBoard(p.seed, limits.boardSize)
      assert.equal(built.tiles.length, limits.boardSize, p.id)
      const shares = built.tiles.map(t => t.share)
      assert.ok(
        shares.every(s => s > 0),
        `${p.id} has a 0% tile: ${shares.join(',')}`,
      )
    }
  })

  it('every seed label matches its own tile via matchGuess (full seed board)', () => {
    for (const p of all) {
      const {tiles} = seedBoard(p.seed, p.seed.length)
      assert.equal(tiles.length, p.seed.length, p.id)
      for (const [label] of p.seed) {
        const own = tiles.findIndex(t => t.key === answerKey(label))
        assert.ok(own >= 0, `${p.id} "${label}" has no tile`)
        assert.equal(
          matchGuess(label, tiles),
          own,
          `${p.id} "${label}" matched ${tiles[matchGuess(label, tiles)]?.label}`,
        )
        // Case and spacing variants of the label land on the same tile.
        assert.equal(matchGuess(`  ${label.toUpperCase()} `, tiles), own)
        assert.equal(matchGuess(label.toLowerCase(), tiles), own)
      }
    }
  })

  it('every top-8 label matches its tile on the actual 8-tile seeded board', () => {
    for (const p of all) {
      const {tiles} = seedBoard(p.seed, limits.boardSize)
      for (const [i, t] of tiles.entries()) {
        assert.equal(matchGuess(t.label, tiles), i, `${p.id} "${t.label}"`)
      }
    }
  })
})
