// Feature "weekly-recap": pure builders for the week's recap (card data, personality traits,
// highlights and the Reddit post body). No I/O here: weekly-recap.ts gathers the inputs.
import type {
  RecapConsensus,
  RecapDay,
  RecapTrait,
  WeeklyRecapRsp,
} from '../../shared/features/weekly-recap.ts'
import {recapWeekday} from '../../shared/features/weekly-recap.ts'

/** #1 share at or above this is a unanimous day. */
const UNANIMOUS_TOP1 = 40
/** Top-3 combined share at or above this (without a unanimous #1) is a split day. */
const SPLIT_TOP3 = 45

/** Pure: how concentrated a day's answers were. */
export function consensusOf(top: readonly {share: number}[]): RecapConsensus {
  const s1 = top[0]?.share ?? 0
  const s3 = top.slice(0, 3).reduce((a, t) => a + t.share, 0)
  if (s1 >= UNANIMOUS_TOP1) return 'unanimous'
  if (s3 >= SPLIT_TOP3) return 'split'
  return 'chaotic'
}

/** Pure: the most unanimous and most divisive real days (null with fewer than 2 real days). */
export function highlights(days: readonly RecapDay[]): {
  mostUnanimous: number | null
  mostDivisive: number | null
} {
  const real = days.filter(d => !d.seeded && d.top.length > 0)
  if (real.length < 2) return {mostUnanimous: null, mostDivisive: null}
  const top1 = (d: RecapDay) => d.top[0]?.share ?? 0
  const top3 = (d: RecapDay) => d.top.reduce((a, t) => a + t.share, 0)
  const byUnanimous = [...real].sort(
    (a, b) =>
      top1(b) - top1(a) || (b.answers ?? 0) - (a.answers ?? 0) || b.day - a.day,
  )
  const byDivisive = [...real].sort(
    (a, b) => top1(a) - top1(b) || top3(a) - top3(b) || b.day - a.day,
  )
  const u = byUnanimous[0]
  const d = byDivisive[0]
  if (!u || !d || u.day === d.day)
    return {mostUnanimous: null, mostDivisive: null}
  return {mostUnanimous: u.day, mostDivisive: d.day}
}

// ------------------------------------------------------------ personality traits

type Theme = {
  id: string
  emoji: string
  name: string
  words: readonly string[]
}

/** Answer-label themes (whole lowercase words). Deterministic, no AI. */
const THEMES: readonly Theme[] = [
  {
    id: 'food',
    emoji: '🍕',
    name: 'Foodies',
    words: [
      'pizza',
      'coffee',
      'tea',
      'snack',
      'snacks',
      'chocolate',
      'food',
      'cake',
      'cookies',
      'cookie',
      'burger',
      'fries',
      'pasta',
      'tacos',
      'taco',
      'cheese',
      'bread',
      'ice',
      'cream',
      'chips',
      'sandwich',
      'breakfast',
      'lunch',
      'dinner',
      'sushi',
      'soup',
      'candy',
      'beer',
      'wine',
      'popcorn',
      'eat',
      'eating',
      'cook',
      'cooking',
      'bacon',
      'donut',
      'donuts',
      'noodles',
      'ramen',
      'fruit',
      'water',
    ],
  },
  {
    id: 'online',
    emoji: '📱',
    name: 'Extremely Online',
    words: [
      'phone',
      'internet',
      'wifi',
      'reddit',
      'scroll',
      'scrolling',
      'tiktok',
      'youtube',
      'memes',
      'meme',
      'computer',
      'laptop',
      'charger',
      'email',
      'texting',
      'text',
      'social',
      'media',
      'app',
      'apps',
      'online',
      'netflix',
      'instagram',
      'twitter',
      'discord',
      'google',
      'screen',
      'tablet',
    ],
  },
  {
    id: 'rest',
    emoji: '😴',
    name: 'Professional Nappers',
    words: [
      'sleep',
      'sleeping',
      'nap',
      'naps',
      'bed',
      'pillow',
      'blanket',
      'rest',
      'tired',
      'couch',
      'sofa',
      'pajamas',
      'relax',
      'relaxing',
      'lazy',
    ],
  },
  {
    id: 'pets',
    emoji: '🐾',
    name: 'Pet People',
    words: [
      'dog',
      'dogs',
      'cat',
      'cats',
      'pet',
      'pets',
      'puppy',
      'kitten',
      'bird',
      'fish',
      'hamster',
      'animals',
      'animal',
    ],
  },
  {
    id: 'money',
    emoji: '💸',
    name: 'Budget Watchers',
    words: [
      'money',
      'wallet',
      'cash',
      'rent',
      'bills',
      'bill',
      'taxes',
      'tax',
      'salary',
      'savings',
      'debt',
      'pay',
      'paycheck',
      'budget',
      'card',
    ],
  },
  {
    id: 'social',
    emoji: '🫂',
    name: 'People People',
    words: [
      'friends',
      'friend',
      'family',
      'mom',
      'dad',
      'mum',
      'parents',
      'partner',
      'wife',
      'husband',
      'kids',
      'party',
      'hug',
      'hugs',
      'people',
      'love',
    ],
  },
  {
    id: 'outdoors',
    emoji: '🌿',
    name: 'Outdoorsy',
    words: [
      'walk',
      'walking',
      'hike',
      'hiking',
      'beach',
      'sun',
      'park',
      'garden',
      'nature',
      'outside',
      'camping',
      'run',
      'running',
      'bike',
      'swim',
      'swimming',
      'travel',
      'trip',
      'vacation',
    ],
  },
  {
    id: 'fun',
    emoji: '🎮',
    name: 'Fun Seekers',
    words: [
      'games',
      'game',
      'gaming',
      'music',
      'movie',
      'movies',
      'tv',
      'show',
      'shows',
      'books',
      'book',
      'reading',
      'video',
      'videos',
      'anime',
      'podcast',
      'podcasts',
      'concert',
      'dance',
      'dancing',
      'sing',
      'singing',
    ],
  },
]

/** Seed prompt categories (content feature) -> trait. */
const CATEGORY_TRAITS: Record<
  string,
  {emoji: string; name: string; what: string}
> = {
  home: {emoji: '🏠', name: 'Homebodies', what: 'home life'},
  food: {emoji: '🍕', name: 'Foodies', what: 'food'},
  internet: {emoji: '📱', name: 'Extremely Online', what: 'the internet'},
  work: {emoji: '💼', name: 'Hard Workers', what: 'work'},
  school: {emoji: '📚', name: 'Eternal Students', what: 'school'},
  travel: {emoji: '🧳', name: 'Wanderers', what: 'travel'},
  hobbies: {emoji: '🎨', name: 'Hobbyists', what: 'hobbies'},
  reddit: {emoji: '👽', name: 'True Redditors', what: 'Reddit itself'},
  nostalgia: {emoji: '📼', name: 'Nostalgic Souls', what: 'nostalgia'},
  weekend: {emoji: '🛋️', name: 'Weekend Warriors', what: 'weekends'},
}

function words(label: string): string[] {
  return label
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

/** Pure: theme of an answer label, or null. */
export function themeOf(label: string): Theme | null {
  const ws = new Set(words(label))
  for (const t of THEMES) {
    if (t.words.some(w => ws.has(w))) return t
  }
  return null
}

const avg = (xs: readonly number[]) =>
  xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length

function quoteList(labels: readonly string[]): string {
  const q = labels.map(l => `“${l}”`)
  if (q.length <= 1) return q.join('')
  return `${q.slice(0, -1).join(', ')} and ${q[q.length - 1]}`
}

type Scored = RecapTrait & {score: number}

/**
 * Pure: up to 3 personality traits for the week, strongest first, from a fixed template
 * table. Every number in a blurb comes from the days passed in.
 */
export function personality(
  days: readonly RecapDay[],
  subreddit: string,
): RecapTrait[] {
  const real = days.filter(d => !d.seeded && d.top.length > 0)
  const sub = `r/${subreddit}`
  if (real.length === 0) {
    return days.length === 0
      ? []
      : [
          {
            id: 'quiet',
            emoji: '🌱',
            name: 'Finding Its Voice',
            blurb: `No day had enough answers for a real board yet. Answer the daily question to shape ${sub}'s personality.`,
          },
        ]
  }
  const out: Scored[] = []
  const top1s = real.map(d => d.top[0]?.share ?? 0)
  const avgTop1 = Math.round(avg(top1s))
  const covs = real.map(d => d.coverage ?? 0)
  const avgCov = Math.round(avg(covs))
  const avgAnswers = Math.round(avg(real.map(d => d.answers ?? 0)))
  const count = (c: RecapConsensus) =>
    real.filter(d => d.consensus === c).length
  const unanimous = count('unanimous')
  const split = count('split')
  const chaotic = count('chaotic')

  // Theme of the #1 answers.
  const themeHits = new Map<string, {theme: Theme; labels: string[]}>()
  for (const d of real) {
    const label = d.top[0]?.label
    if (!label) continue
    const t = themeOf(label)
    if (!t) continue
    const e = themeHits.get(t.id) ?? {theme: t, labels: []}
    if (!e.labels.includes(label)) e.labels.push(label)
    themeHits.set(t.id, e)
  }
  const bestTheme = [...themeHits.values()].sort(
    (a, b) =>
      b.labels.length - a.labels.length || a.theme.id.localeCompare(b.theme.id),
  )[0]
  if (bestTheme && bestTheme.labels.length >= 2) {
    out.push({
      id: `theme-${bestTheme.theme.id}`,
      emoji: bestTheme.theme.emoji,
      name: bestTheme.theme.name,
      blurb: `${quoteList(bestTheme.labels.slice(0, 3))} topped the board this week.`,
      score: 60 + bestTheme.labels.length * 10,
    })
  }

  // Prompt categories (seeded prompts carry one once the content feature adds it).
  const cats = new Map<string, number>()
  for (const d of real) {
    if (d.category && CATEGORY_TRAITS[d.category])
      cats.set(d.category, (cats.get(d.category) ?? 0) + 1)
  }
  const bestCat = [...cats.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  )[0]
  if (bestCat && bestCat[1] >= 2) {
    const t = CATEGORY_TRAITS[bestCat[0]]
    if (t && !out.some(o => o.name === t.name)) {
      out.push({
        id: `category-${bestCat[0]}`,
        emoji: t.emoji,
        name: t.name,
        blurb: `${bestCat[1]} of this week's ${real.length} real boards were about ${t.what}.`,
        score: 50 + bestCat[1] * 8,
      })
    }
  }

  if (avgTop1 >= 35) {
    out.push({
      id: 'hive-mind',
      emoji: '🐝',
      name: 'Hive Mind',
      blurb: `When ${sub} agrees, it agrees: the #1 answer took ${avgTop1}% on average.`,
      score: 70 + avgTop1 - 35,
    })
  } else if (avgTop1 < 18) {
    out.push({
      id: 'free-thinkers',
      emoji: '🦉',
      name: 'Free Thinkers',
      blurb: `No groupthink here: the #1 answer averaged just ${avgTop1}%.`,
      score: 70 + (18 - avgTop1),
    })
  }

  if (unanimous >= 1 && chaotic >= 1) {
    const hi = Math.max(...top1s)
    const lo = Math.min(...top1s)
    out.push({
      id: 'unpredictable',
      emoji: '🎢',
      name: 'Unpredictable',
      blurb: `Unanimous one day (${hi}% for #1), all over the place another (${lo}%).`,
      score: 55 + (hi - lo) / 2,
    })
  }

  if (split >= 2) {
    out.push({
      id: 'debate-club',
      emoji: '🏛️',
      name: 'Debate Club',
      blurb: `${split} of ${real.length} days split their votes between a few strong favorites.`,
      score: 50 + split * 6,
    })
  }

  if (avgCov > 0 && avgCov < 55) {
    out.push({
      id: 'wildcards',
      emoji: '🃏',
      name: 'Wildcards',
      blurb: `Only ${avgCov}% of answers made it onto the boards. The rest went their own way.`,
      score: 45 + (55 - avgCov),
    })
  } else if (avgCov >= 85) {
    out.push({
      id: 'crowd-pleasers',
      emoji: '🎯',
      name: 'Crowd Pleasers',
      blurb: `${avgCov}% of all answers fit on the boards: a very predictable crowd.`,
      score: 45 + (avgCov - 85),
    })
  }

  if (avgAnswers >= 100) {
    out.push({
      id: 'bustling',
      emoji: '📣',
      name: 'Bustling Agora',
      blurb: `${avgAnswers.toLocaleString('en-US')} answers a day on average.`,
      score: 40 + Math.min(20, avgAnswers / 50),
    })
  } else if (avgAnswers < 25) {
    out.push({
      id: 'cozy',
      emoji: '🕯️',
      name: 'Cozy Circle',
      blurb: `A close-knit crowd of about ${avgAnswers} answers a day.`,
      score: 30,
    })
  }

  if (real.length >= 6) {
    out.push({
      id: 'regulars',
      emoji: '📅',
      name: 'Regulars',
      blurb: `Real boards on ${real.length} of ${days.length} days, and ${sub} showed up.`,
      score: 35,
    })
  }

  if (out.length === 0) {
    out.push({
      id: 'balanced',
      emoji: '⚖️',
      name: 'Golden Mean',
      blurb: `Neither herd nor hermits: the #1 answer averaged ${avgTop1}% across ${real.length} real board${real.length === 1 ? '' : 's'}.`,
      score: 1,
    })
  }

  return out
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 3)
    .map(({score: _s, ...t}) => t)
}

// ------------------------------------------------------------ Reddit post body

/** Escapes Reddit markdown in one-line user/mod text. */
export function md(s: string): string {
  return s
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_{}[\]#|>~^<]/g, c => `\\${c}`)
}

export function recapTitle(subreddit: string, r: WeeklyRecapRsp): string {
  const range =
    r.fromDay === r.toDay ? `Day ${r.toDay}` : `Days ${r.fromDay} to ${r.toDay}`
  return `This week in r/${subreddit} · Agora recap (${range})`.slice(0, 300)
}

/** Pure: markdown body of the weekly recap post. */
export function recapBody(r: WeeklyRecapRsp, playUrl: string | null): string {
  const lines: string[] = []
  lines.push(`Here's how r/${r.subreddit} answered Agora this week.`, '')
  lines.push('| Day | Question | #1 answer | Share | Answers |')
  lines.push('|:--|:--|:--|--:|--:|')
  for (const d of r.days) {
    const wd = recapWeekday(d.date)
    const dayCell = wd ? `${d.day} (${wd})` : String(d.day)
    const top = d.top[0]
    if (d.seeded || !top) {
      lines.push(
        `| ${dayCell} | ${md(d.prompt)} | *Seeded board (too few answers)* | No data | No data |`,
      )
    } else {
      lines.push(
        `| ${dayCell} | ${md(d.prompt)} | **${md(top.label)}** | ${top.share}% | ${(d.answers ?? 0).toLocaleString('en-US')} |`,
      )
    }
  }
  lines.push('')
  const u = r.days.find(d => d.day === r.mostUnanimous)
  const v = r.days.find(d => d.day === r.mostDivisive)
  if (u?.top[0]) {
    lines.push(
      `**Most unanimous:** Day ${u.day}, “${md(u.prompt)}”: ${u.top[0].share}% said **${md(u.top[0].label)}**.`,
      '',
    )
  }
  if (v?.top[0]) {
    const second = v.top[1]
    lines.push(
      `**Most divisive:** Day ${v.day}, “${md(v.prompt)}”: the top answer, **${md(v.top[0].label)}**, got just ${v.top[0].share}%${second ? ` (next: ${md(second.label)} with ${second.share}%)` : ''}.`,
      '',
    )
  }
  if (r.traits.length > 0) {
    lines.push(`**Our personality this week:**`, '')
    for (const t of r.traits) lines.push(`* **${md(t.name)}**: ${md(t.blurb)}`)
    lines.push('')
  }
  lines.push(
    `${r.totals.answers.toLocaleString('en-US')} answers on real boards · ${r.totals.plays.toLocaleString('en-US')} games played.`,
    '',
  )
  if (playUrl) lines.push(`[Play today's Agora](${playUrl})`, '')
  lines.push(
    '^(Shares are the percentage of valid answers in each group. Seeded boards use illustrative example answers on days with too few answers and are not counted in the highlights.)',
  )
  return lines.join('\n')
}
