// Feature "typo-guard": the duplicate-miss matcher, used by the server to verify reported
// warnings. The client keeps an identical copy in src/client/features/typo-guard.ts (the client
// project cannot import server code); test/features-x-typo-guard.test.ts checks they agree.
import {answerKey} from '../../cluster/cluster.ts'
import {editDistance} from '../../cluster/distance.ts'
import {normalise} from '../../cluster/normalise.ts'
import {
  TYPO_GUARD_MAX_EDITS,
  TYPO_GUARD_MIN_FUZZY_LENGTH,
  type TypoGuardKind,
} from '../../shared/features/typo-guard.ts'

export type TypoMatch = {miss: string; kind: TypoGuardKind}

/** Case / plural / accent / verb-form normalised text with spaces removed. */
export function guardKey(raw: string): string {
  if (typeof raw !== 'string') return ''
  return normalise(raw).replaceAll(' ', '')
}

/**
 * The earlier miss `guess` duplicates, or null. 'same' when both normalise to the same key
 * (or the same synonym-canonical answer key); 'close' when the keys are one edit apart and
 * long enough for that to look like a typo. An exact duplicate wins over a near one.
 */
export function closestMiss(
  guess: string,
  misses: readonly string[],
): TypoMatch | null {
  const g = guardKey(guess)
  if (!g) return null
  const ga = answerKey(guess)
  let close: TypoMatch | null = null
  for (const miss of misses) {
    if (typeof miss !== 'string') continue
    const k = guardKey(miss)
    if (!k) continue
    if (k === g || (ga !== '' && answerKey(miss) === ga)) {
      return {miss, kind: 'same'}
    }
    if (
      close === null &&
      Math.min(k.length, g.length) >= TYPO_GUARD_MIN_FUZZY_LENGTH &&
      editDistance(k, g, TYPO_GUARD_MAX_EDITS) <= TYPO_GUARD_MAX_EDITS
    ) {
      close = {miss, kind: 'close'}
    }
  }
  return close
}
