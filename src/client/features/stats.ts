// Feature "stats": toolbar 📊 button opening a modal with lifetime stats, a score
// distribution histogram and a last-10-games sparkline (plain DOM + SVG).
import type {GuessRsp} from '../../shared/api.ts'
import {
  STATS_BUCKETS,
  StatsEndpoint,
  type StatsFinishExtras,
  type StatsGame,
  type StatsMeRsp,
  statsBucketLabel,
  statsBucketOf,
} from '../../shared/features/stats.ts'
import {clear, h} from '../dom.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'

const ID = 'stats'
const SVG_NS = 'http://www.w3.org/2000/svg'

type SignedIn = Extract<StatsMeRsp, {signedIn: true}>

/** Formatted number, or null when there is no value yet. */
function fmt(n: number | null, suffix = ''): string | null {
  return n === null ? null : `${n.toLocaleString('en-US')}${suffix}`
}

/** A stat tile. A missing value reads "No data" and drops its unit line. */
function tile(label: string, value: string | null, sub?: string): HTMLElement {
  return h(
    'div',
    {class: 'f-stats-tile'},
    h('span', {class: 'f-stats-tile-value', text: value ?? 'No data'}),
    h('span', {class: 'f-stats-tile-label', text: label}),
    sub && value !== null
      ? h('span', {class: 'f-stats-tile-sub', text: sub})
      : null,
  )
}

function tiles(s: SignedIn): HTMLElement {
  return h(
    'div',
    {class: 'f-stats-tiles', attrs: {role: 'list'}},
    ...[
      tile(
        'Played',
        fmt(s.played),
        s.since !== null ? `since Day ${s.since}` : undefined,
      ),
      tile('Win %', fmt(s.winPct, '%'), `${s.won.toLocaleString('en-US')} won`),
      tile('Current streak', fmt(s.currentStreak), 'days in a row'),
      tile('Best streak', fmt(s.bestStreak), 'days'),
      tile('Average score', fmt(s.avgScore), 'pts per game'),
      tile(
        'Best score',
        fmt(s.bestScore),
        s.bestScoreDay !== null ? `Day ${s.bestScoreDay}` : undefined,
      ),
      tile('Flawless wins', fmt(s.perfect), 'cleared, no strikes'),
      tile(
        'Tiles found',
        fmt(s.tilesFound),
        s.tilesTotal > 0
          ? `of ${s.tilesTotal.toLocaleString('en-US')}`
          : undefined,
      ),
      tile(
        'Guess accuracy',
        fmt(s.accuracy, '%'),
        `${s.hits.toLocaleString('en-US')} hits · ${s.misses.toLocaleString('en-US')} misses`,
      ),
    ].map(t => {
      t.setAttribute('role', 'listitem')
      return t
    }),
  )
}

function histogram(s: SignedIn): HTMLElement {
  const max = Math.max(1, ...s.distribution)
  const last = s.recent[s.recent.length - 1]
  const lastBucket = last ? statsBucketOf(last.score) : -1
  const rows: HTMLElement[] = []
  for (let i = STATS_BUCKETS - 1; i >= 0; i--) {
    const n = s.distribution[i] ?? 0
    const fill = h('span', {
      class: `f-stats-bar-fill${i === lastBucket ? ' is-latest' : ''}${n === 0 ? ' is-zero' : ''}`,
    })
    fill.style.width = n === 0 ? '0' : `${Math.max(4, (n / max) * 100)}%`
    rows.push(
      h(
        'li',
        {
          class: 'f-stats-bar-row',
          attrs: {
            'aria-label': `${statsBucketLabel(i)} points: ${n} game${n === 1 ? '' : 's'}${i === lastBucket ? ' (latest game)' : ''}`,
          },
        },
        h('span', {
          class: 'f-stats-bar-label',
          text: statsBucketLabel(i),
          attrs: {'aria-hidden': 'true'},
        }),
        h(
          'span',
          {class: 'f-stats-bar-track', attrs: {'aria-hidden': 'true'}},
          fill,
        ),
        h('span', {
          class: 'f-stats-bar-count',
          text: String(n),
          attrs: {'aria-hidden': 'true'},
        }),
      ),
    )
  }
  return h(
    'section',
    {class: 'f-stats-section', attrs: {'aria-label': 'Score distribution'}},
    h('h3', {class: 'f-stats-h', text: 'Score distribution'}),
    h('ol', {class: 'f-stats-bars'}, ...rows),
    lastBucket >= 0
      ? h('p', {
          class: 'f-stats-note muted',
          text: 'Highlighted: your latest game.',
        })
      : null,
  )
}

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}

function gameText(g: StatsGame): string {
  const result = g.won ? (g.perfect ? 'won flawlessly' : 'won') : 'lost'
  return `Day ${g.day}: ${g.score} pts, ${result}, ${g.found}/${g.tiles} tiles${g.seeded ? ' (seeded board)' : ''}`
}

function sparkline(recent: StatsGame[]): HTMLElement {
  const W = 300
  const H = 90
  const PX = 12
  const PY = 12
  const top = Math.max(100, ...recent.map(g => g.score))
  const n = recent.length
  const x = (i: number): number =>
    n === 1 ? W / 2 : PX + (i * (W - 2 * PX)) / (n - 1)
  const y = (v: number): number => H - PY - (v / top) * (H - 2 * PY)

  const label = `Last ${n} game${n === 1 ? '' : 's'}, oldest first: ${recent.map(gameText).join('; ')}`
  const root = svg('svg', {
    class: 'f-stats-spark',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': label,
  })
  for (const v of [0, 50, 100]) {
    root.append(
      svg('line', {
        class: 'f-stats-spark-grid',
        x1: PX,
        x2: W - PX,
        y1: y(v),
        y2: y(v),
      }),
    )
  }
  if (n > 1) {
    const pts = recent.map((g, i) => `${x(i)},${y(g.score)}`).join(' ')
    root.append(
      svg('polygon', {
        class: 'f-stats-spark-area',
        points: `${x(0)},${y(0)} ${pts} ${x(n - 1)},${y(0)}`,
      }),
      svg('polyline', {class: 'f-stats-spark-line', points: pts}),
    )
  }
  recent.forEach((g, i) => {
    const c = svg('circle', {
      class: `f-stats-spark-dot ${g.won ? 'is-won' : 'is-lost'}`,
      cx: x(i),
      cy: y(g.score),
      r: i === n - 1 ? 5 : 3.5,
    })
    const t = svg('title', {})
    t.textContent = gameText(g)
    c.append(t)
    root.append(c)
  })

  const first = recent[0]
  const last = recent[n - 1]
  return h(
    'section',
    {class: 'f-stats-section', attrs: {'aria-label': 'Recent games'}},
    h('h3', {class: 'f-stats-h', text: `Last ${n} game${n === 1 ? '' : 's'}`}),
    h('div', {class: 'f-stats-spark-wrap'}, root),
    first && last
      ? h(
          'div',
          {class: 'f-stats-spark-axis muted', attrs: {'aria-hidden': 'true'}},
          h('span', {text: `Day ${first.day}`}),
          n > 1
            ? h('span', {text: `Day ${last.day} · ${last.score} pts`})
            : null,
        )
      : null,
    h(
      'div',
      {class: 'f-stats-legend muted', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-stats-key is-won', text: 'Won'}),
      h('span', {class: 'f-stats-key is-lost', text: 'Lost'}),
    ),
  )
}

function emptyView(s: SignedIn): HTMLElement {
  return h(
    'div',
    {class: 'f-stats-empty'},
    h('p', {class: 'f-stats-empty-title', text: 'No finished games yet'}),
    h('p', {
      class: 'muted',
      text: 'Finish a board (find every tile or use up your strikes) and your stats, score distribution and recent form will appear here.',
    }),
    s.bestStreak > 0
      ? h('p', {
          class: 'f-stats-note muted',
          text: `Current streak ${s.currentStreak} · best ${s.bestStreak}`,
        })
      : null,
  )
}

function statsView(s: SignedIn): HTMLElement {
  if (s.played === 0) return emptyView(s)
  return h(
    'div',
    {class: 'f-stats stack'},
    tiles(s),
    histogram(s),
    s.recent.length > 0 ? sparkline(s.recent) : null,
    s.seededPlayed > 0
      ? h('p', {
          class: 'f-stats-note muted',
          text: `Includes ${s.seededPlayed} game${s.seededPlayed === 1 ? '' : 's'} on seeded boards (built from example answers, not real ones).`,
        })
      : null,
    h('p', {
      class: 'f-stats-note muted',
      text: 'Stats count the first finish of each board. Inactive for 30 days? Your stats are cleared.',
    }),
  )
}

function loadingView(): HTMLElement {
  return h(
    'div',
    {
      class: 'f-stats-loading',
      attrs: {role: 'status', 'aria-label': 'Loading your stats'},
    },
    h(
      'div',
      {class: 'f-stats-tiles'},
      ...Array.from({length: 6}, () =>
        h(
          'div',
          {class: 'f-stats-tile'},
          h('span', {class: 'skeleton'}),
          h('span', {class: 'skeleton is-short'}),
        ),
      ),
    ),
    h('span', {class: 'skeleton'}),
    h('span', {class: 'skeleton is-short'}),
  )
}

async function fill(body: HTMLElement, ctx: FeatureCtx): Promise<void> {
  clear(body)
  body.append(loadingView())
  const rsp = await ctx.get<StatsMeRsp>(StatsEndpoint.Me)
  if (!body.isConnected) return
  clear(body)
  if (!rsp.ok) {
    const retry = h('button', {
      class: 'btn btn-ghost',
      text: 'Try again',
      attrs: {type: 'button'},
    })
    retry.addEventListener('click', () => void fill(body, ctx))
    body.append(
      h(
        'div',
        {class: 'f-stats-empty', attrs: {role: 'alert'}},
        h('p', {text: `Couldn’t load your stats. ${rsp.error.error}`}),
        retry,
      ),
    )
    return
  }
  const s = rsp.data
  if (!s.signedIn) {
    body.append(
      h(
        'div',
        {class: 'f-stats-empty'},
        h('p', {class: 'f-stats-empty-title', text: 'Log in to keep stats'}),
        h('p', {
          class: 'muted',
          text: 'Your games, streaks and score history are saved to your Reddit account. Log in and finish a board to start tracking.',
        }),
      ),
    )
    return
  }
  body.append(statsView(s))
}

function openStats(ctx: FeatureCtx): void {
  const body = h('div', {class: 'f-stats-body', attrs: {'aria-live': 'polite'}})
  ctx.openModal('Your stats', body)
  void fill(body, ctx)
}

registerFeature({
  id: ID,
  mount(ctx) {
    ctx.slots.toolbar.append(
      toolbarButton('Stats', 'Your stats', () => openStats(ctx)),
    )
  },
  onFinish(rsp: GuessRsp, ctx) {
    const x = rsp.extras?.[ID] as StatsFinishExtras | undefined
    if (x?.newBest) ctx.toast(`New personal best: ${x.score} pts.`)
  },
})
