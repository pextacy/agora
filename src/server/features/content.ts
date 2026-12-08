// Feature "content" (#49 themed days). Seed prompts (config/prompts.json) carry a category;
// - onStateExtras: theme of the post's question (day meta promptId, else exact prompt text)
//   and of the board being played (prompt text; seeded fallback boards use the seed's text).
// - GET api/f/content/themes: every theme with its number of seed questions, today's theme and
//   the themes of the last 7 game days (7 bounded hash reads). No user data, no writes.
// Mod- or community-queued questions have no category and get no theme.

import {
  CATEGORIES,
  type Category,
  CONTENT_ID,
  ContentEndpoint,
  type ContentExtras,
  type ContentRecentDay,
  type ContentThemesRsp,
  isCategory,
  themeOf,
} from '../../shared/features/content.ts'
import {allSeedPrompts, prompts, type SeedPrompt} from '../config.ts'
import {getCurrentDay, getDayMeta} from '../days.ts'
import {onStateExtras, registerRoute} from '../hooks.ts'

const RECENT_DAYS = 7

/** `category` is optional in SeedPrompt until config.ts declares it; read it defensively. */
function categoryOf(p: SeedPrompt): Category | null {
  const c = (p as SeedPrompt & {category?: unknown}).category
  return isCategory(c) ? c : null
}

const textKey = (prompt: string): string =>
  prompt.trim().replace(/\s+/g, ' ').toLowerCase()

const byId = new Map<string, Category>()
const byText = new Map<string, Category>()
for (const p of allSeedPrompts) {
  const c = categoryOf(p)
  if (!c) continue
  byId.set(p.id, c)
  byText.set(textKey(p.prompt), c)
}

/** Category of a seed prompt id, else of an exact (case/space-insensitive) seed prompt text. */
export function categoryFor(
  promptId: string | null | undefined,
  prompt: string | null | undefined,
): Category | null {
  if (promptId) {
    const c = byId.get(promptId)
    if (c) return c
  }
  if (prompt) return byText.get(textKey(prompt)) ?? null
  return null
}

async function dayCategory(day: number): Promise<Category | null> {
  if (!Number.isInteger(day) || day < 1) return null
  const meta = await getDayMeta(day)
  return meta ? categoryFor(meta.promptId, meta.prompt) : null
}

onStateExtras(CONTENT_ID, async c => {
  const askCat = await dayCategory(c.postDay)
  const boardPrompt = c.board?.prompt ?? c.guess?.prompt ?? null
  const boardCat = categoryFor(null, boardPrompt)
  const out: ContentExtras = {
    ask: askCat ? themeOf(askCat) : null,
    board: boardCat ? themeOf(boardCat) : null,
  }
  return out
})

registerRoute(ContentEndpoint.Themes, 'GET', async req => {
  const counts = new Map<Category, number>()
  for (const p of prompts.prompts) {
    const c = categoryOf(p)
    if (c) counts.set(c, (counts.get(c) ?? 0) + 1)
  }
  const current = req.currentDay > 0 ? req.currentDay : await getCurrentDay()
  const days: number[] = []
  for (let d = current; d >= 1 && days.length < RECENT_DAYS; d--) days.push(d)
  const recent: ContentRecentDay[] = await Promise.all(
    days.map(async day => ({day, category: await dayCategory(day)})),
  )
  const rsp: ContentThemesRsp = {
    themes: CATEGORIES.map(c => ({...themeOf(c), prompts: counts.get(c) ?? 0})),
    total: prompts.prompts.length,
    today: recent[0]?.day === current ? (recent[0]?.category ?? null) : null,
    recent,
  }
  return rsp
})
