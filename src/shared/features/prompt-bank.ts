// Prompt bank (feature "prompt-bank"): moderators paste many prompts at once (one per line), see
// each line checked (length, answer filter, custom blocklist, duplicates against the seed list,
// the queue and past days) and queue the accepted ones in order into the core prompt queue.

export const PROMPT_BANK_ID = 'prompt-bank'

export const PromptBankEndpoint = {
  /** POST PromptBankReq -> PromptBankCheckRsp (mods only, nothing is written). */
  Check: 'api/f/prompt-bank/check',
  /** POST PromptBankReq -> PromptBankQueueRsp (mods only). */
  Queue: 'api/f/prompt-bank/queue',
} as const

/** Same limit as the core "Queue an Agora prompt" form. */
export const PROMPT_BANK_MAX = 80
export const PROMPT_BANK_MIN = 10
/** Non-empty lines accepted per paste. */
export const PROMPT_BANK_LINES_MAX = 30
/** Raw paste size cap (characters). */
export const PROMPT_BANK_RAW_MAX = 6000
/** The bank will not grow the queue past this many prompts. */
export const PROMPT_QUEUE_MAX = 200

export type PromptLineStatus =
  | 'ok'
  | 'too_short'
  | 'too_long'
  | 'blocked'
  | 'custom_blocked'
  | 'dup_paste'
  | 'dup_seed'
  | 'dup_queue'
  | 'dup_history'
  | 'queue_full'

export type PromptLineResult = {
  /** 1-based line number in the paste. */
  line: number
  /** Cleaned text (what would be queued). */
  text: string
  status: PromptLineStatus
  /** Plain-language reason; '' for ok lines. */
  reason: string
  /** Queue position after queueing (Queue route only, ok lines). */
  position?: number
}

export type PromptBankReq = {text: string}
export type PromptBankCheckRsp = {
  lines: PromptLineResult[]
  accepted: number
  queueSize: number
}
export type PromptBankQueueRsp = PromptBankCheckRsp & {queued: number}

/** stateExtras: UI hint only; routes re-check. */
export type PromptBankExtras = {isMod: boolean; queueSize: number}

/**
 * Splits a paste into numbered candidate lines, dropping blank lines and list markers
 * ("1.", "2)", "-", "*", "•") that come along when copying from a doc.
 */
export function splitPromptLines(raw: string): {line: number; text: string}[] {
  const out: {line: number; text: string}[] = []
  raw
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .forEach((l, i) => {
      const text = l
        .replace(/^\s*(?:\d{1,3}[.)]|[-*•])\s+/u, '')
        .replace(/\s+/gu, ' ')
        .trim()
      if (text) out.push({line: i + 1, text})
    })
  return out
}

/** Lowercase letters/digits, single spaces: the duplicate key (same as community-prompts). */
export function promptKey(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export function isPromptBankExtras(v: unknown): v is PromptBankExtras {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return typeof o.isMod === 'boolean' && typeof o.queueSize === 'number'
}
