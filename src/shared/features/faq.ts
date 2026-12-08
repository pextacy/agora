// FAQ and house rules (feature "faq"): a short list of questions and answers players open from
// the hub. Moderators can replace the defaults with their own (plain text, length-limited).
// Contract for api/f/faq/*.

export const FaqEndpoint = {
  List: 'api/f/faq/list',
  Save: 'api/f/faq/save',
  Reset: 'api/f/faq/reset',
} as const

export const FAQ_MAX_ENTRIES = 12
export const FAQ_Q_MAX = 100
export const FAQ_A_MAX = 600
/** Line breaks kept inside one answer (more are joined). */
export const FAQ_A_MAX_LINES = 8

export type FaqEntry = {q: string; a: string}

/** GET api/f/faq/list, and the response of save / reset. */
export type FaqRsp = {
  entries: FaqEntry[]
  /** True when moderators replaced the defaults. */
  custom: boolean
  /** UI hint only: every write route re-checks. */
  isMod: boolean
  /** Epoch ms of the last moderator edit; null for the defaults. */
  updatedAt: number | null
}

/** POST api/f/faq/save body. */
export type FaqSaveReq = {entries: FaqEntry[]}

export const DEFAULT_FAQ: readonly FaqEntry[] = [
  {
    q: 'How is the board built?',
    a: 'Each day the subreddit answers one question. At the daily rollover the answers are grouped, and the most common groups become the next day’s board, ranked by how many people gave them.',
  },
  {
    q: 'Why was my answer grouped with others?',
    a: 'Answers that mean the same thing count together. Case, plurals, small typos and common synonyms are folded, so "Keys" and "key" land in one group. Moderators can merge or reject groups before the board is built.',
  },
  {
    q: 'How do strikes work?',
    a: 'A guess that matches no answer on the board is a strike. Three strikes end the game, unless the moderators or hard mode set a different number. Repeats and guesses that do not count are free.',
  },
  {
    q: 'How is my score worked out?',
    a: 'Each answer on the board is worth its share of the crowd, in percent. Your score is the sum of the shares you found. Hints and hard mode can change the final score.',
  },
  {
    q: 'What is a seeded day?',
    a: 'When too few people answered the day before, the board uses pre-written sample answers instead. Seeded boards are labelled on the board, and their counts are samples, not real players.',
  },
]

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f​-‏‪-‮⁦-⁩]/g

/** Plain-text clean-up: no control or direction characters, spaces collapsed, length capped. */
export function cleanFaqText(
  v: unknown,
  max: number,
  multiline: boolean,
): string {
  if (typeof v !== 'string') return ''
  const lines = v
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_RE, '')
    .split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim())
  let text: string
  if (multiline) {
    const kept = lines.filter((l, i) => l !== '' || lines[i - 1] !== '')
    const head = kept.slice(0, FAQ_A_MAX_LINES)
    const tail = kept.slice(FAQ_A_MAX_LINES).filter(l => l !== '')
    text = [...head, ...(tail.length ? [tail.join(' ')] : [])].join('\n').trim()
  } else {
    text = lines.filter(l => l !== '').join(' ')
  }
  return Array.from(text).slice(0, max).join('').trim()
}

export type FaqValidation =
  | {ok: true; entries: FaqEntry[]}
  | {ok: false; error: string}

/** Validates a moderator's list: 1..FAQ_MAX_ENTRIES entries, each with a question and an answer. */
export function validateFaq(input: unknown): FaqValidation {
  if (!Array.isArray(input))
    return {ok: false, error: 'Send a list of entries.'}
  if (input.length === 0) return {ok: false, error: 'Add at least one entry.'}
  if (input.length > FAQ_MAX_ENTRIES) {
    return {ok: false, error: `Use at most ${FAQ_MAX_ENTRIES} entries.`}
  }
  const entries: FaqEntry[] = []
  for (const [i, raw] of input.entries()) {
    const r = raw && typeof raw === 'object' ? (raw as Partial<FaqEntry>) : {}
    if (typeof r.q !== 'string' || typeof r.a !== 'string') {
      return {
        ok: false,
        error: `Entry ${i + 1} needs a question and an answer.`,
      }
    }
    if (Array.from(r.q.trim()).length > FAQ_Q_MAX) {
      return {
        ok: false,
        error: `Question ${i + 1} is too long (max ${FAQ_Q_MAX}).`,
      }
    }
    if (Array.from(r.a.trim()).length > FAQ_A_MAX) {
      return {
        ok: false,
        error: `Answer ${i + 1} is too long (max ${FAQ_A_MAX}).`,
      }
    }
    const q = cleanFaqText(r.q, FAQ_Q_MAX, false)
    const a = cleanFaqText(r.a, FAQ_A_MAX, true)
    if (!q || !a) {
      return {
        ok: false,
        error: `Entry ${i + 1} needs a question and an answer.`,
      }
    }
    entries.push({q, a})
  }
  return {ok: true, entries}
}
