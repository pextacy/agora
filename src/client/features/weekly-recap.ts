// Feature "weekly-recap": toolbar "Our Agora": the subreddit's week as a personality card
// (top answers per day, deterministic traits, highlights) with shareable text and a link to the
// weekly recap post.
import {navigateTo, showShareSheet} from '@devvit/web/client'
import {
  consensusLabel,
  type RecapDay,
  recapWeekday,
  WeeklyRecapEndpoint,
  type WeeklyRecapExtras,
  type WeeklyRecapRsp,
} from '../../shared/features/weekly-recap.ts'
import {clear, h, prefersReducedMotion} from '../dom.ts'
import {loadLocal, saveLocal} from '../prefs.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'

const ID = 'weekly-recap'
const SHARE_MAX = 1000

function dayName(d: RecapDay): string {
  const wd = recapWeekday(d.date)
  return wd ? `${wd} · Day ${d.day}` : `Day ${d.day}`
}

/** Plain-text summary for sharing; every number comes from the server data. */
export function recapShareText(r: WeeklyRecapRsp): string {
  const range =
    r.fromDay === r.toDay ? `Day ${r.toDay}` : `Days ${r.fromDay} to ${r.toDay}`
  const lines = [`Our Agora · r/${r.subreddit} · ${range}`]
  if (r.traits.length > 0) lines.push(r.traits.map(t => t.name).join(' · '))
  lines.push('')
  for (const d of r.days) {
    const top = d.top[0]
    const wd = recapWeekday(d.date)
    const tag = wd ? `${wd}` : `Day ${d.day}`
    lines.push(
      d.seeded || !top
        ? `${tag}: (seeded board)`
        : `${tag}: ${top.label} ${top.share}%`,
    )
  }
  if (r.realDays > 0) {
    lines.push(
      '',
      `${r.totals.answers.toLocaleString('en-US')} answers · ${r.totals.plays.toLocaleString('en-US')} games`,
    )
  }
  let text = lines.join('\n')
  if ([...text].length > SHARE_MAX)
    text = `${[...text].slice(0, SHARE_MAX - 1).join('')}…`
  return text
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Clipboard blocked in this frame; fall back below.
  }
  const area = h('textarea', {attrs: {readonly: '', 'aria-hidden': 'true'}})
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  area.remove()
  return ok
}

function shareBar(share: number, lead: boolean): HTMLElement {
  const fill = h('span', {
    class: `f-weekly-recap-bar-fill${lead ? ' is-lead' : ''}`,
  })
  fill.style.width = `${Math.max(2, Math.min(100, share))}%`
  return h(
    'span',
    {class: 'f-weekly-recap-bar', attrs: {'aria-hidden': 'true'}},
    fill,
  )
}

function dayRow(d: RecapDay, r: WeeklyRecapRsp): HTMLElement {
  const marks: HTMLElement[] = []
  if (d.day === r.mostUnanimous)
    marks.push(
      h('span', {
        class: 'f-weekly-recap-mark is-unanimous',
        text: 'Most unanimous',
      }),
    )
  if (d.day === r.mostDivisive)
    marks.push(
      h('span', {
        class: 'f-weekly-recap-mark is-divisive',
        text: 'Most divisive',
      }),
    )
  const head = h(
    'div',
    {class: 'f-weekly-recap-day-head'},
    h('span', {class: 'f-weekly-recap-day-name', text: dayName(d)}),
    d.seeded
      ? h('span', {class: 'badge f-weekly-recap-chip', text: 'Seeded'})
      : d.consensus
        ? h('span', {
            class: `badge f-weekly-recap-chip is-${d.consensus}`,
            text: consensusLabel[d.consensus],
          })
        : null,
    ...marks,
  )
  const prompt = h('p', {class: 'f-weekly-recap-prompt', text: d.prompt})
  let body: HTMLElement
  if (d.seeded || d.top.length === 0) {
    body = h('p', {
      class: 'muted f-weekly-recap-seeded',
      text: 'Too few answers that day, so the board used illustrative example answers.',
    })
  } else {
    body = h(
      'ol',
      {class: 'f-weekly-recap-answers'},
      ...d.top.map((a, i) =>
        h(
          'li',
          {class: `f-weekly-recap-answer${i === 0 ? ' is-lead' : ''}`},
          h('span', {class: 'f-weekly-recap-answer-rank', text: `#${i + 1}`}),
          h('span', {class: 'f-weekly-recap-answer-label', text: a.label}),
          shareBar(a.share, i === 0),
          h('span', {
            class: 'f-weekly-recap-answer-share',
            text: `${a.share}%`,
          }),
        ),
      ),
    )
  }
  const meta = h('p', {
    class: 'muted f-weekly-recap-day-meta',
    text: [
      d.answers !== null
        ? `${d.answers.toLocaleString('en-US')} answers`
        : null,
      `${d.players.toLocaleString('en-US')} ${d.players === 1 ? 'player' : 'players'}`,
    ]
      .filter(Boolean)
      .join(' · '),
  })
  return h(
    'li',
    {class: `f-weekly-recap-day${d.seeded ? ' is-seeded' : ''}`},
    head,
    prompt,
    body,
    meta,
  )
}

function hero(r: WeeklyRecapRsp): HTMLElement {
  const lead = r.traits[0]
  const range =
    r.fromDay === r.toDay ? `Day ${r.toDay}` : `Days ${r.fromDay} to ${r.toDay}`
  const card = h(
    'section',
    {
      class: 'f-weekly-recap-hero',
      attrs: {'aria-label': 'Community personality'},
    },
    h('p', {
      class: 'f-weekly-recap-kicker',
      text: `r/${r.subreddit} · ${range}`,
    }),
    lead
      ? h(
          'div',
          {class: 'f-weekly-recap-archetype'},
          h(
            'div',
            {},
            h('p', {class: 'f-weekly-recap-label', text: 'This week we were'}),
            h('h3', {class: 'f-weekly-recap-name', text: lead.name}),
          ),
        )
      : null,
  )
  if (r.traits.length > 0) {
    card.append(
      h(
        'ul',
        {class: 'f-weekly-recap-traits'},
        ...r.traits.map(t =>
          h(
            'li',
            {class: 'f-weekly-recap-trait'},
            h(
              'span',
              {},
              h('strong', {text: t.name}),
              h('span', {
                class: 'f-weekly-recap-trait-blurb',
                text: `: ${t.blurb}`,
              }),
            ),
          ),
        ),
      ),
    )
  }
  const stats = h(
    'div',
    {class: 'f-weekly-recap-stats'},
    stat(String(r.realDays), r.realDays === 1 ? 'real board' : 'real boards'),
    stat(r.totals.answers.toLocaleString('en-US'), 'answers'),
    stat(r.totals.plays.toLocaleString('en-US'), 'games played'),
  )
  card.append(stats)
  if (!prefersReducedMotion()) card.classList.add('is-animated')
  return card
}

function stat(value: string, label: string): HTMLElement {
  return h(
    'div',
    {class: 'f-weekly-recap-stat'},
    h('span', {class: 'f-weekly-recap-stat-value', text: value}),
    h('span', {class: 'f-weekly-recap-stat-label', text: label}),
  )
}

function actions(r: WeeklyRecapRsp, ctx: FeatureCtx): HTMLElement {
  const text = recapShareText(r)
  const share = h('button', {
    class: 'btn btn-primary',
    text: 'Share our week',
    attrs: {type: 'button'},
    on: {
      click: () => {
        void (async () => {
          try {
            await showShareSheet({title: 'Our Agora', text})
          } catch {
            const ok = await copyText(text)
            ctx.toast(
              ok
                ? 'Copied. Paste it anywhere.'
                : 'Couldn’t share. Copy the text below instead.',
            )
          }
        })()
      },
    },
  })
  const copy = h('button', {
    class: 'btn btn-ghost',
    text: 'Copy text',
    attrs: {type: 'button'},
    on: {
      click: () => {
        void copyText(text).then(ok =>
          ctx.toast(
            ok ? 'Copied.' : 'Couldn’t copy. Select the text below instead.',
          ),
        )
      },
    },
  })
  const preview = h(
    'details',
    {class: 'f-weekly-recap-share'},
    h('summary', {text: 'Preview share text'}),
    h('pre', {class: 'f-weekly-recap-share-text', text}),
  )
  return h(
    'div',
    {class: 'stack'},
    h('div', {class: 'row f-weekly-recap-actions'}, share, copy),
    preview,
  )
}

function postLink(r: WeeklyRecapRsp): HTMLElement | null {
  const p = r.latestPost
  if (!p) return null
  const url = p.url
  return h(
    'p',
    {class: 'f-weekly-recap-post'},
    h('span', {
      class: 'muted',
      text: `Weekly recap post for Days ${p.fromDay} to ${p.toDay}: `,
    }),
    h('button', {
      class: 'btn btn-ghost f-weekly-recap-link',
      text: 'Read it on Reddit',
      attrs: {type: 'button'},
      on: {
        click: () => {
          try {
            navigateTo(url)
          } catch {
            window.open(url, '_blank', 'noopener')
          }
        },
      },
    }),
  )
}

function nav(
  r: WeeklyRecapRsp,
  load: (end: number | null) => void,
): HTMLElement | null {
  if (!r.hasPrev && !r.hasNext) return null
  const prev = h('button', {
    class: 'btn btn-ghost',
    text: 'Earlier week',
    attrs: {type: 'button'},
    on: {click: () => load(r.fromDay - 1)},
  })
  const next = h('button', {
    class: 'btn btn-ghost',
    text: 'Later week',
    attrs: {type: 'button'},
    on: {click: () => load(r.toDay + 7)},
  })
  prev.disabled = !r.hasPrev
  next.disabled = !r.hasNext
  return h(
    'nav',
    {class: 'row f-weekly-recap-nav', attrs: {'aria-label': 'Choose week'}},
    prev,
    next,
  )
}

function render(
  root: HTMLElement,
  r: WeeklyRecapRsp,
  ctx: FeatureCtx,
  load: (end: number | null) => void,
): void {
  clear(root)
  if (r.days.length === 0) {
    root.append(
      h(
        'div',
        {class: 'f-weekly-recap-empty'},
        h('p', {
          text: 'No boards to recap yet. Answer today’s question and tomorrow it becomes the first board of our week.',
        }),
      ),
      postLink(r) ?? '',
    )
    return
  }
  const list = h(
    'ol',
    {
      class: 'f-weekly-recap-days',
      attrs: {'aria-label': 'The week in answers'},
    },
    ...[...r.days].reverse().map(d => dayRow(d, r)),
  )
  const parts: (HTMLElement | null)[] = [
    hero(r),
    actions(r, ctx),
    h('h3', {class: 'f-weekly-recap-h', text: 'The week in answers'}),
    list,
    h('p', {
      class: 'muted f-weekly-recap-note',
      text: 'Shares are the percentage of valid answers in each group. Traits are picked from a fixed table using these numbers. Seeded boards are not counted.',
    }),
    postLink(r),
    nav(r, load),
  ]
  for (const p of parts) if (p) root.append(p)
}

function openCard(ctx: FeatureCtx): void {
  const root = h('div', {
    class: 'f-weekly-recap-body stack',
    attrs: {'aria-live': 'polite'},
  })
  let seq = 0
  const load = (end: number | null): void => {
    const mine = ++seq
    clear(root)
    root.setAttribute('aria-busy', 'true')
    root.append(
      h(
        'div',
        {class: 'f-weekly-recap-loading', attrs: {role: 'status'}},
        h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
        h('span', {class: 'muted', text: 'Loading the recap…'}),
      ),
    )
    const path =
      end === null
        ? WeeklyRecapEndpoint.Card
        : `${WeeklyRecapEndpoint.Card}?end=${encodeURIComponent(String(end))}`
    void ctx.get<WeeklyRecapRsp>(path).then(res => {
      if (mine !== seq || !root.isConnected) return
      root.removeAttribute('aria-busy')
      if (res.ok) {
        render(root, res.data, ctx, load)
        return
      }
      clear(root)
      const retry = h('button', {
        class: 'btn btn-ghost',
        text: 'Try again',
        attrs: {type: 'button'},
        on: {click: () => load(end)},
      })
      root.append(
        h(
          'div',
          {class: 'error-box', attrs: {role: 'alert'}},
          h('p', {text: res.error.error || 'Couldn’t load the recap.'}),
          retry,
        ),
      )
    })
  }
  ctx.openModal('Our Agora', root, {wide: true})
  load(null)
}

const SEEN_KEY = 'weekly-recap:seen'
const LABEL = 'Our Agora: this week’s recap'
let button: HTMLButtonElement | null = null
let latestPostedAt = 0

/** Marks the toolbar button while a recap post this device has not opened yet exists. */
function updateBadge(): void {
  if (!button) return
  const fresh = latestPostedAt > loadLocal<number>(SEEN_KEY, 0)
  button.classList.toggle('f-weekly-recap-new', fresh)
  button.setAttribute('aria-label', fresh ? `${LABEL} (new recap)` : LABEL)
}

registerFeature({
  id: ID,
  mount(ctx) {
    button = toolbarButton('Recap', LABEL, () => {
      if (latestPostedAt > 0) saveLocal(SEEN_KEY, latestPostedAt)
      updateBadge()
      openCard(ctx)
    })
    ctx.slots.toolbar.append(button)
    updateBadge()
  },
  onState(_state, ctx) {
    const ex = ctx.extras<WeeklyRecapExtras>(ID)
    const at = ex?.latestPost?.postedAt
    latestPostedAt = typeof at === 'number' && Number.isFinite(at) ? at : 0
    updateBadge()
  },
})
