import holidayJson from '../../config/holiday-prompts.json' with {type: 'json'}
import limitsJson from '../../config/limits.json' with {type: 'json'}
import promptsJson from '../../config/prompts.json' with {type: 'json'}

export type Limits = typeof limitsJson
export const limits: Readonly<Limits> = limitsJson

/** TTL for user-keyed data (Devvit data-deletion rules: drop user data within 30 days). */
export const userDataTtlSeconds = limits.userDataTtlDays * 24 * 60 * 60

/** A pre-written prompt with seed answer counts used when a day has too few real answers. */
export type SeedPrompt = {
  id: string
  prompt: string
  /** [label, count] pairs, most popular first. Counts are illustrative and boards built from them are labelled seeded. */
  seed: [string, number][]
  /** Theme of the day (home, food, internet, ...); optional, read by the content feature. */
  category?: string
}
export type PromptsFile = {prologue: SeedPrompt; prompts: SeedPrompt[]}
export const prompts: Readonly<PromptsFile> = promptsJson as PromptsFile

/**
 * Dated holiday questions (config/holiday-prompts.json) as seed prompts, for theme lookups and
 * duplicate checks. The holiday-prompts feature owns the date rules and validates the file.
 */
export const holidayPrompts: readonly SeedPrompt[] = (
  ((holidayJson as {holidays?: unknown}).holidays as unknown[] | undefined) ??
  []
).flatMap(x => {
  const h = x as Partial<SeedPrompt>
  return typeof h?.id === 'string' && typeof h.prompt === 'string'
    ? [{id: h.id, prompt: h.prompt, seed: [], category: h.category}]
    : []
})

/** Every pre-written question: the prologue, the rotation and the holiday questions. */
export const allSeedPrompts: readonly SeedPrompt[] = [
  prompts.prologue,
  ...prompts.prompts,
  ...holidayPrompts,
]
