// Draft saver (feature "draft-saver"): unsent guess / answer text is kept in sessionStorage per
// post, so a web view reload does not lose typing. Client only; these helpers are pure.

export const DRAFT_SAVER_ID = 'draft-saver'
/** Longest draft kept (inputs cap at 30-40 characters; this is a safety margin). */
export const DRAFT_MAX = 120

export type DraftKind = 'guess' | 'answer'

const POST_ID_RE = /^t3_[a-z0-9]{1,16}$/i

/** Storage scope: the post id when known, else the post's day. */
export function draftScope(
  postId: string | null | undefined,
  day: number,
): string {
  if (typeof postId === 'string' && POST_ID_RE.test(postId)) return postId
  return Number.isInteger(day) && day >= 0 ? `day${day}` : 'unknown'
}

export function draftKey(scope: string, kind: DraftKind): string {
  return `agora:f:${DRAFT_SAVER_ID}:${scope}:${kind}`
}

/** Cleans a stored or typed draft: drops control characters, caps length; null when blank. */
export function cleanDraft(v: unknown): string | null {
  if (typeof v !== 'string') return null
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  const s = Array.from(v.replace(/[\u0000-\u001f\u007f]/g, ''))
    .slice(0, DRAFT_MAX)
    .join('')
  return s.trim() === '' ? null : s
}
