// Feature "board-difficulty": a small Easy / Medium / Hard / Brutal chip on the guess card, from
// the players who finished the board. Hidden until enough players finished.
// Server: src/server/features/board-difficulty.ts.
import type {GuessRsp} from '../../shared/api.ts'
import {
  type BoardDifficultyExtras,
  DIFFICULTY_LABELS,
} from '../../shared/features/board-difficulty.ts'
import {h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'board-difficulty'
const CHIP_CLASS = 'f-board-difficulty-chip'

let data: BoardDifficultyExtras | null = null
let dataDay: number | null = null

function isExtras(v: unknown): v is BoardDifficultyExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    'level' in v &&
    typeof (v as BoardDifficultyExtras).finishers === 'number'
  )
}

function chip(d: BoardDifficultyExtras): HTMLElement | null {
  if (!d.level) return null
  const label = DIFFICULTY_LABELS[d.level]
  if (!label) return null
  const players = d.finishers === 1 ? 'player' : 'players'
  const detail = `From ${d.finishers} ${players} who finished: average ${d.avgPct ?? 0}% of the best score, ${d.winRate ?? 0}% found every answer.`
  return h('span', {
    class: `badge ${CHIP_CLASS} f-board-difficulty-${d.level}`,
    text: label,
    attrs: {
      role: 'note',
      title: detail,
      'aria-label': `Board difficulty: ${label}. ${detail}`,
    },
  })
}

/** Puts the chip next to the guess card's subtitle (re-applied after each core render). */
function place(ctx: FeatureCtx): void {
  for (const old of document.querySelectorAll(`.${CHIP_CLASS}`)) old.remove()
  const s = ctx.state()
  if (!s?.guess || !data || dataDay !== s.day) return
  const c = chip(data)
  if (!c) return
  const sub = document.querySelector('#guess .card-sub')
  if (sub) sub.append(' ', c)
  else ctx.slots.guessExtra.append(c)
}

registerFeature({
  id: ID,
  onState(state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isExtras(v)) {
      data = v
      dataDay = state.day
    } else if (dataDay !== state.day) {
      data = null
      dataDay = null
    }
    place(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isExtras(v)) {
      data = v
      dataDay = ctx.state()?.day ?? null
    }
    place(ctx)
  },
})
