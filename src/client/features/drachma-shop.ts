// Feature "drachma-shop": finished games earn drachmas (granted by the server only). A "Shop"
// hub panel shows the purse and sells cosmetic board skins (marble, papyrus, olive grove, night
// sky); the equipped skin is reflected on <html> as data-drachma-shop-skin and styled by
// drachma-shop.css. A small card under the results shows what this game earned.
// Server: src/server/features/drachma-shop.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  DEFAULT_SKIN,
  DRACHMA_PERFECT_BONUS,
  DRACHMA_POINTS_PER_COIN,
  DRACHMA_SKIN_ATTR,
  type DrachmaAward,
  type DrachmaBuyReq,
  type DrachmaBuyRsp,
  type DrachmaEquipReq,
  type DrachmaEquipRsp,
  type DrachmaFinishExtras,
  DrachmaShopEndpoint,
  type DrachmaShopRsp,
  type DrachmaStateExtras,
  type DrachmaWallet,
  isSkinId,
  SKINS,
  type SkinDef,
  type SkinId,
} from '../../shared/features/drachma-shop.ts'
import {announce, clear, h} from '../dom.ts'
import {loadLocal, reduceMotion, saveLocal} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'drachma-shop'
/** localStorage key (prefixed 'agora:' by prefs.ts): last equipped skin, applied before state loads. */
const SKIN_CACHE = 'drachma-shop:skin'

let wallet: DrachmaWallet | null = null
let award: DrachmaAward | null = null
/** Post day `award` belongs to. */
let awardDay: number | null = null
/** Award received on this view: highlight the card once. */
let freshAward = false
let card: HTMLElement | null = null
/** Body of the open shop modal (re-rendered in place), or null when closed. */
let panel: HTMLElement | null = null
/** Skin id with a buy/equip request in flight. */
let pending: SkinId | null = null
let opening = false

// ------------------------------------------------------------------ helpers

function coins(n: number): string {
  return `${n} drachma${n === 1 ? '' : 's'}`
}

function promptLogin(ctx: FeatureCtx, what: string): void {
  ctx.toast(`Log in to ${what}.`)
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('drachma-shop: showLoginPrompt failed', err)
  }
}

const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v)

function isWallet(v: unknown): v is DrachmaWallet {
  const w = v as Partial<DrachmaWallet> | null | undefined
  return (
    !!w &&
    typeof w === 'object' &&
    isNum(w.balance) &&
    isNum(w.earned) &&
    Array.isArray(w.owned) &&
    isSkinId(w.equipped)
  )
}

function isAward(v: unknown): v is DrachmaAward {
  const a = v as Partial<DrachmaAward> | null | undefined
  return (
    !!a &&
    typeof a === 'object' &&
    isNum(a.postDay) &&
    isNum(a.gained) &&
    isNum(a.balance) &&
    !!a.parts &&
    isNum(a.parts.score) &&
    isNum(a.parts.perfect)
  )
}

/** Reflects the skin on <html> and caches it per device so the next load has no flash. */
function applySkin(id: SkinId): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (id === DEFAULT_SKIN) root.removeAttribute(DRACHMA_SKIN_ATTR)
  else root.setAttribute(DRACHMA_SKIN_ATTR, id)
  saveLocal(SKIN_CACHE, id)
}

function setWallet(w: DrachmaWallet): void {
  wallet = w
  applySkin(w.equipped)
}

// Apply the cached skin as early as possible (module load), before the first state arrives.
try {
  const cached = loadLocal<unknown>(SKIN_CACHE, DEFAULT_SKIN)
  if (isSkinId(cached) && typeof document !== 'undefined') {
    const root = document.documentElement
    if (cached !== DEFAULT_SKIN) root?.setAttribute?.(DRACHMA_SKIN_ATTR, cached)
  }
} catch (err) {
  console.error('drachma-shop: applying cached skin failed', err)
}

// ------------------------------------------------------------------ results card

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  clear(card)
  const st = ctx.state()
  const over = !!st?.guess && st.guess.status !== 'playing'
  const a = award && awardDay === st?.day ? award : null
  if (!over || !a || !wallet) {
    card.hidden = true
    return
  }
  card.hidden = false
  const parts: string[] = [
    `${a.parts.score} from your score`,
    ...(a.parts.perfect > 0 ? [`${a.parts.perfect} perfect-board bonus`] : []),
  ]
  card.className = `card stack f-drachma-shop-card${freshAward && !reduceMotion() ? ' f-drachma-shop-fresh' : ''}`
  freshAward = false
  card.append(
    h(
      'div',
      {class: 'f-drachma-shop-head'},
      h(
        'h2',
        {class: 'card-title'},
        h('span', {text: '🪙 ', attrs: {'aria-hidden': 'true'}}),
        `+${coins(a.gained)}`,
      ),
      h('span', {
        class: 'badge f-drachma-shop-purse',
        text: `Purse: ${wallet.balance} ₯`,
        attrs: {'aria-label': `Purse: ${coins(wallet.balance)}`},
      }),
    ),
    h('p', {
      class: 'muted f-drachma-shop-help',
      text:
        a.gained > 0
          ? `${parts.join(' + ')}.`
          : 'Score 10+ points to earn drachmas.',
    }),
    h(
      'div',
      {class: 'row'},
      h('button', {
        class: 'btn btn-ghost f-drachma-shop-open',
        text: 'Visit the shop',
        attrs: {type: 'button', 'aria-haspopup': 'dialog'},
        on: {click: () => void openShop(ctx)},
      }),
    ),
  )
}

// ------------------------------------------------------------------ shop panel

function swatch(skin: SkinDef): HTMLElement {
  return h(
    'span',
    {
      class: 'f-drachma-shop-swatch',
      attrs: {'data-skin': skin.id, 'aria-hidden': 'true'},
    },
    h('span', {class: 'f-drachma-shop-swatch-num', text: 'I'}),
    h('span', {class: 'f-drachma-shop-swatch-num', text: 'II'}),
  )
}

function skinAction(
  ctx: FeatureCtx,
  skin: SkinDef,
  w: DrachmaWallet,
): HTMLElement {
  const owned = w.owned.includes(skin.id)
  const equipped = w.equipped === skin.id
  const busy = pending === skin.id
  if (equipped) {
    return h('span', {
      class: 'badge f-drachma-shop-equipped',
      text: '✓ Equipped',
    })
  }
  const short = skin.price - w.balance
  const label = busy
    ? owned
      ? 'Equipping…'
      : 'Buying…'
    : owned
      ? 'Equip'
      : `Buy · ${skin.price} ₯`
  const b = h('button', {
    class: `btn ${owned ? 'btn-ghost' : 'btn-primary'} f-drachma-shop-act`,
    text: label,
    attrs: {
      type: 'button',
      'data-skin': skin.id,
      'aria-label': owned
        ? `Equip ${skin.name}`
        : `Buy and equip ${skin.name} for ${coins(skin.price)}`,
      ...(busy ? {'aria-disabled': 'true'} : {}),
    },
    on: {
      click: () => void (owned ? equip(ctx, skin) : buy(ctx, skin)),
    },
  })
  if (!owned && short > 0) {
    b.disabled = true
    b.title = `${coins(short)} short`
  }
  return b
}

function renderPanel(ctx: FeatureCtx): void {
  if (!panel || !wallet) return
  const w = wallet
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.skin
  clear(panel)
  panel.append(
    h(
      'div',
      {
        class: 'f-drachma-shop-balance',
        attrs: {role: 'status', 'aria-live': 'polite'},
      },
      h('span', {
        class: 'f-drachma-shop-coin',
        text: '₯',
        attrs: {'aria-hidden': 'true'},
      }),
      h(
        'span',
        {class: 'f-drachma-shop-amount'},
        h('strong', {text: String(w.balance)}),
        ` ${w.balance === 1 ? 'drachma' : 'drachmas'} in your purse`,
      ),
    ),
    h('p', {
      class: 'muted f-drachma-shop-help',
      text: `Finish a board to earn 1 drachma per ${DRACHMA_POINTS_PER_COIN} points, +${DRACHMA_PERFECT_BONUS} for finding every answer. Skins are cosmetic and change how the board’s plaques look.`,
    }),
    h(
      'ul',
      {class: 'f-drachma-shop-list', attrs: {'aria-label': 'Board skins'}},
      ...SKINS.map(skin => {
        const owned = w.owned.includes(skin.id)
        const equipped = w.equipped === skin.id
        const state = equipped
          ? 'equipped'
          : owned
            ? 'owned'
            : `${coins(skin.price)}`
        return h(
          'li',
          {
            class: `f-drachma-shop-item${equipped ? ' is-equipped' : ''}`,
            attrs: {'aria-label': `${skin.name}, ${state}`},
          },
          swatch(skin),
          h(
            'div',
            {class: 'f-drachma-shop-info'},
            h(
              'span',
              {class: 'f-drachma-shop-name'},
              h('span', {
                text: `${skin.icon} `,
                attrs: {'aria-hidden': 'true'},
              }),
              skin.name,
            ),
            h('span', {class: 'f-drachma-shop-blurb muted', text: skin.blurb}),
          ),
          skinAction(ctx, skin, w),
        )
      }),
    ),
  )
  if (focused) {
    const next =
      panel.querySelector<HTMLElement>(
        `.f-drachma-shop-act[data-skin="${focused}"]`,
      ) ??
      panel.querySelector<HTMLElement>('.f-drachma-shop-act:not(:disabled)')
    next?.focus()
  }
}

function handleError(
  ctx: FeatureCtx,
  error: {code?: string; error: string},
  what: string,
): void {
  if (error.code === 'login_required') promptLogin(ctx, what)
  else ctx.toast(error.error)
}

async function buy(ctx: FeatureCtx, skin: SkinDef): Promise<void> {
  if (pending) return
  if (loggedOut(ctx)) {
    promptLogin(ctx, 'buy skins')
    return
  }
  pending = skin.id
  renderPanel(ctx)
  const body: DrachmaBuyReq = {skin: skin.id, equip: true}
  const rsp = await ctx.post<DrachmaBuyRsp>(DrachmaShopEndpoint.Buy, body)
  pending = null
  if (!rsp.ok) {
    handleError(ctx, rsp.error, 'buy skins')
    await reloadShop(ctx)
    return
  }
  if (isWallet(rsp.data.wallet)) setWallet(rsp.data.wallet)
  renderPanel(ctx)
  renderCard(ctx)
  const msg = `${skin.name} bought and equipped. ${coins(wallet?.balance ?? 0)} left.`
  announce(msg)
  ctx.toast(`${skin.icon} ${skin.name} equipped`)
}

async function equip(ctx: FeatureCtx, skin: SkinDef): Promise<void> {
  if (pending) return
  if (loggedOut(ctx)) {
    promptLogin(ctx, 'equip skins')
    return
  }
  pending = skin.id
  renderPanel(ctx)
  const body: DrachmaEquipReq = {skin: skin.id}
  const rsp = await ctx.post<DrachmaEquipRsp>(DrachmaShopEndpoint.Equip, body)
  pending = null
  if (!rsp.ok) {
    handleError(ctx, rsp.error, 'equip skins')
    await reloadShop(ctx)
    return
  }
  if (isWallet(rsp.data.wallet)) setWallet(rsp.data.wallet)
  renderPanel(ctx)
  announce(`${skin.name} equipped.`)
}

/** Re-reads the wallet after a failed write so the panel shows the server's truth. */
async function reloadShop(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.get<DrachmaShopRsp>(DrachmaShopEndpoint.Shop)
  if (rsp.ok && isWallet(rsp.data.wallet)) setWallet(rsp.data.wallet)
  renderPanel(ctx)
}

async function openShop(ctx: FeatureCtx): Promise<void> {
  if (opening) return
  if (loggedOut(ctx)) {
    promptLogin(ctx, 'open the shop')
    return
  }
  opening = true
  try {
    const rsp = await ctx.get<DrachmaShopRsp>(DrachmaShopEndpoint.Shop)
    if (!rsp.ok) {
      handleError(ctx, rsp.error, 'open the shop')
      if (!wallet) return
    } else if (isWallet(rsp.data.wallet)) {
      setWallet(rsp.data.wallet)
    }
  } finally {
    opening = false
  }
  if (!wallet) return
  const body = h('div', {class: 'f-drachma-shop-panel stack'})
  panel = body
  pending = null
  renderPanel(ctx)
  ctx.openModal('Drachma shop', body, {
    wide: true,
    onClose: () => {
      if (panel === body) panel = null
    },
  })
}

// ------------------------------------------------------------------ registration

function readState(state: StateRsp): void {
  const x = state.extras?.[ID] as DrachmaStateExtras | undefined
  if (!x || !isWallet(x.wallet)) return
  setWallet(x.wallet)
  if (isAward(x.today)) {
    award = x.today
    awardDay = state.day
  } else if (awardDay !== state.day || !award) {
    award = null
    awardDay = state.day
  }
}

registerHubItem({
  id: ID,
  category: 'progress',
  icon: '🪙',
  label: 'Shop',
  description: 'Spend drachmas on board skins',
  open: ctx => void openShop(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    if (card) return
    card = h('section', {
      class: 'card stack f-drachma-shop-card',
      attrs: {'aria-label': 'Drachmas earned'},
    })
    card.hidden = true
    ctx.slots.resultsExtra.append(card)
  },
  onState(state, ctx) {
    readState(state)
    renderCard(ctx)
    if (panel) renderPanel(ctx)
  },
  onFinish(rsp: GuessRsp, ctx) {
    const x = rsp.extras?.[ID] as DrachmaFinishExtras | undefined
    if (!x || !isAward(x.award) || !isWallet(x.wallet)) return
    setWallet(x.wallet)
    award = x.award
    awardDay = ctx.state()?.day ?? null
    freshAward = true
    renderCard(ctx)
    if (x.award.gained > 0) {
      ctx.toast(`🪙 +${coins(x.award.gained)} · purse ${x.wallet.balance}`)
    }
  },
})
