// Feature "ask-polish": feeds the player's answer record (#46) to the ask card in src/client/ask.ts.
// The live grouping preview (#45) lives entirely in ask.ts.

import {
  ASK_POLISH_ID,
  ASK_POLISH_ME_PATH,
  type AskPolishExtras,
} from '../../shared/features/ask-polish.ts'
import {ordinal, setAskExtras} from '../ask.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

function isExtras(v: unknown): v is AskPolishExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<AskPolishExtras>
  return (
    typeof x.day === 'number' &&
    typeof x.answered === 'boolean' &&
    typeof x.streak === 'number' &&
    typeof x.base === 'number' &&
    typeof x.best === 'number' &&
    (x.position === null || typeof x.position === 'number')
  )
}

const TOAST_DELAY_MS = 2800

/** Bumped on every state load so a slow /me response never overwrites newer data. */
let generation = 0

async function refetch(ctx: FeatureCtx): Promise<void> {
  const mine = ++generation
  const rsp = await ctx.get<AskPolishExtras>(ASK_POLISH_ME_PATH)
  if (mine !== generation) return
  if (!rsp.ok) {
    console.warn(`${ASK_POLISH_ID}: could not load answer record`, rsp.error)
    return
  }
  if (!isExtras(rsp.data)) return
  setAskExtras(rsp.data)
  const x = rsp.data
  let msg: string | null = null
  if (x.answered && x.live && x.streak >= 2 && x.streak === x.best) {
    msg = `${x.streak}-day answer streak, your best yet.`
  } else if (x.answered && x.position !== null && x.position <= 3) {
    msg = `You were the ${ordinal(x.position)} person to answer.`
  }
  // Let the core "Answer recorded" toast be read first.
  if (msg) {
    const text = msg
    setTimeout(() => {
      if (mine === generation) ctx.toast(text)
    }, TOAST_DELAY_MS)
  }
}

registerFeature({
  id: ASK_POLISH_ID,
  onState(state, ctx) {
    generation++
    const x = ctx.extras<unknown>(ASK_POLISH_ID)
    setAskExtras(state.username !== null && isExtras(x) ? x : null)
  },
  onAnswer(_rsp, ctx) {
    // AnswerRsp carries no extras: fetch the new position + streak.
    void refetch(ctx)
  },
})
