// Feature "content" (#49): themed days. Every seed prompt in config/prompts.json carries a
// category; StateRsp.extras.content names the theme of the post's question (and of the board
// being played), and GET api/f/content/themes lists every theme for the "Themes" modal.

export const CONTENT_ID = 'content'

export const ContentEndpoint = {
  Themes: 'api/f/content/themes',
} as const

export const CATEGORIES = [
  'home',
  'food',
  'internet',
  'work',
  'school',
  'travel',
  'hobbies',
  'reddit',
  'nostalgia',
  'weekend',
] as const

export type Category = (typeof CATEGORIES)[number]

export type CategoryMeta = {emoji: string; label: string; blurb: string}

export const CATEGORY_META: Readonly<Record<Category, CategoryMeta>> = {
  home: {
    emoji: '🏠',
    label: 'Home',
    blurb:
      'Junk drawers, lost remotes and the little rituals of everyday life.',
  },
  food: {
    emoji: '🍕',
    label: 'Food',
    blurb: 'Snacks, toppings and the great breakfast debates.',
  },
  internet: {
    emoji: '🌐',
    label: 'Internet',
    blurb: 'Apps, group chats, pop-ups and everything we scroll past.',
  },
  work: {
    emoji: '💼',
    label: 'Work',
    blurb: 'Meetings, lunch breaks and the office printer.',
  },
  school: {
    emoji: '🎒',
    label: 'School',
    blurb: 'Homework excuses, cafeteria trays and the last day of class.',
  },
  travel: {
    emoji: '✈️',
    label: 'Travel',
    blurb: 'Packing lists, airports, road trips and souvenirs.',
  },
  hobbies: {
    emoji: '🎨',
    label: 'Hobbies',
    blurb: 'Board games, gardens, instruments and things we collect.',
  },
  reddit: {
    emoji: '👽',
    label: 'Reddit',
    blurb: 'Upvotes, threads, subreddit rules and cake days.',
  },
  nostalgia: {
    emoji: '📼',
    label: 'Nostalgia',
    blurb: 'Toys, snacks, shows and sounds from back in the day.',
  },
  weekend: {
    emoji: '🛋️',
    label: 'Weekend',
    blurb: 'Lazy Sundays, Friday nights, brunch and the chores we put off.',
  },
}

export function isCategory(v: unknown): v is Category {
  return typeof v === 'string' && (CATEGORIES as readonly string[]).includes(v)
}

/** A category with its display data. */
export type ContentTheme = {category: Category} & CategoryMeta

export function themeOf(category: Category): ContentTheme {
  return {category, ...CATEGORY_META[category]}
}

/** StateRsp.extras.content */
export type ContentExtras = {
  /** Theme of the question asked on this post; null for mod/community-queued questions. */
  ask: ContentTheme | null
  /** Theme of the board played on this post (yesterday's question); null if unknown. */
  board: ContentTheme | null
}

/** One theme in GET api/f/content/themes. */
export type ContentThemeSummary = ContentTheme & {
  /** Number of seed questions with this theme in the rotation. */
  prompts: number
}

/** One recent game day in GET api/f/content/themes. */
export type ContentRecentDay = {
  day: number
  /** null when the day's question was queued by moderators (no theme). */
  category: Category | null
}

/** GET api/f/content/themes */
export type ContentThemesRsp = {
  themes: ContentThemeSummary[]
  /** Seed questions in the rotation. */
  total: number
  /** Theme of the current live day's question, if it has one. */
  today: Category | null
  /** Up to 7 most recent game days, newest first. */
  recent: ContentRecentDay[]
}
