// Feature tests: hub-organise. Grouping, search and favourites are pure helpers; a source scan
// checks that the hub items are spread over the categories (uncategorised ones land in "More").
import assert from 'node:assert/strict'
import {readdirSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {
  foldText,
  groupHubItems,
  HUB_CATEGORIES,
  HUB_FAVOURITES_MAX,
  type HubTileInfo,
  isHubCategory,
  matchesQuery,
  parseFavourites,
  resultsLabel,
  toggleFavourite,
} from '../src/shared/features/hub-organise.ts'

const items: HubTileInfo[] = [
  {
    id: 'duels',
    label: 'Duels',
    description: 'Challenge a friend',
    category: 'play',
  },
  {
    id: 'quests',
    label: 'Quests',
    description: 'Daily goals',
    category: 'progress',
  },
  {id: 'polls', label: 'Polls', category: 'mod'},
  {
    id: 'speedrun',
    label: 'Speedrun',
    description: 'Beat the clock',
    category: 'play',
  },
  {id: 'loose', label: 'Café menu'},
]

test('foldText lowercases, strips accents and collapses spaces', () => {
  assert.equal(foldText('  Café   Ménu '), 'cafe menu')
})

test('isHubCategory', () => {
  assert.equal(isHubCategory('play'), true)
  assert.equal(isHubCategory('more'), true)
  assert.equal(isHubCategory('pinned'), false)
  assert.equal(isHubCategory(undefined), false)
})

test('matchesQuery: every word must match label, description or category', () => {
  const duels = items[0] as HubTileInfo
  assert.equal(matchesQuery(duels, ''), true)
  assert.equal(matchesQuery(duels, '   '), true)
  assert.equal(matchesQuery(duels, 'DUEL'), true)
  assert.equal(matchesQuery(duels, 'friend'), true)
  assert.equal(matchesQuery(duels, 'play'), true)
  assert.equal(matchesQuery(duels, 'duel friend'), true)
  assert.equal(matchesQuery(duels, 'duel clock'), false)
  assert.equal(matchesQuery(items[4] as HubTileInfo, 'cafe'), true)
  assert.equal(matchesQuery(items[4] as HubTileInfo, 'more'), true)
})

test('groupHubItems: category order, uncategorised under More, empty groups dropped', () => {
  const groups = groupHubItems(items, [])
  assert.deepEqual(
    groups.map(g => [g.id, g.items.map(i => i.id)]),
    [
      ['play', ['duels', 'speedrun']],
      ['progress', ['quests']],
      ['mod', ['polls']],
      ['more', ['loose']],
    ],
  )
  assert.equal(groups[0]?.label, 'Play')
})

test('groupHubItems: pinned first in pin order, not repeated, unknown pins ignored', () => {
  const groups = groupHubItems(items, ['speedrun', 'gone', 'polls'])
  assert.deepEqual(
    groups.map(g => [g.id, g.items.map(i => i.id)]),
    [
      ['pinned', ['speedrun', 'polls']],
      ['play', ['duels']],
      ['progress', ['quests']],
      ['more', ['loose']],
    ],
  )
})

test('groupHubItems: search filters pinned and grouped tiles alike', () => {
  const groups = groupHubItems(items, ['speedrun'], 'clock')
  assert.deepEqual(
    groups.map(g => [g.id, g.items.map(i => i.id)]),
    [['pinned', ['speedrun']]],
  )
  assert.deepEqual(groupHubItems(items, [], 'zzz'), [])
})

test('parseFavourites / toggleFavourite', () => {
  assert.deepEqual(parseFavourites(null), [])
  assert.deepEqual(parseFavourites({}), [])
  assert.deepEqual(parseFavourites(['a', 'a', 7, 'Bad', 'b']), ['a', 'b'])
  const many = Array.from({length: 20}, (_, i) => `f${i}`)
  assert.equal(parseFavourites(many).length, HUB_FAVOURITES_MAX)
  assert.deepEqual(toggleFavourite([], 'a'), ['a'])
  assert.deepEqual(toggleFavourite(['a', 'b'], 'a'), ['b'])
  assert.deepEqual(toggleFavourite(['a'], 'Not Valid'), ['a'])
  const full = many.slice(0, HUB_FAVOURITES_MAX)
  const next = toggleFavourite(full, 'new')
  assert.equal(next.length, HUB_FAVOURITES_MAX)
  assert.equal(next[0], 'f1')
  assert.equal(next.at(-1), 'new')
})

test('resultsLabel', () => {
  assert.equal(resultsLabel(0), 'No matches')
  assert.equal(resultsLabel(1), '1 result')
  assert.equal(resultsLabel(4), '4 results')
})

test('every category has a label and categories are unique', () => {
  const ids = HUB_CATEGORIES.map(c => c.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const c of HUB_CATEGORIES) assert.ok(c.label.length > 0)
  assert.equal(ids.at(-1), 'more')
})

test('hub items in the source use known categories and fill several groups', () => {
  const dir = 'src/client/features'
  const used = new Map<string, number>()
  let calls = 0
  for (const f of readdirSync(dir).filter(n => n.endsWith('.ts'))) {
    if (f === 'hub.ts') continue
    const src = readFileSync(join(dir, f), 'utf8')
    for (const m of src.matchAll(/registerHubItem\(\{([\s\S]*?)\n\}\)/g)) {
      calls++
      const cat = /\n\s+category: '([a-z]+)'/.exec(m[1] ?? '')?.[1] ?? 'more'
      assert.ok(isHubCategory(cat), `${f}: unknown category ${cat}`)
      used.set(cat, (used.get(cat) ?? 0) + 1)
    }
  }
  assert.ok(calls >= 40, `found ${calls} hub items`)
  for (const c of ['play', 'progress', 'community', 'stats', 'settings', 'mod'])
    assert.ok((used.get(c) ?? 0) > 0, `no items in ${c}`)
})
