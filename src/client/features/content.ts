// Feature "content" (#49 themed days): a theme chip under the ask card ("Food day") that
// opens a "Themes" modal (every theme, how many questions it has, the last 7 days' themes).
// Mod/community-queued questions have no theme: the chip is hidden for them.
import {
  CATEGORY_META,
  CONTENT_ID,
  ContentEndpoint,
  type ContentExtras,
  type ContentRecentDay,
  type ContentThemesRsp,
} from '../../shared/features/content.ts'
import {clear, h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

let box: HTMLElement | null = null
let lastKey = ''
/** True while a themes request is in flight (ignores double taps). */
let loading = false

function render(ctx: FeatureCtx): void {
  const e = ctx.extras<ContentExtras>(CONTENT_ID)
  const ask = e?.ask ?? null
  const state = ctx.state()
  const open = state?.ask.open ?? false
  const key = ask ? `${ask.category}|${open}|${state?.day ?? 0}` : ''
  if (!box) {
    box = h('div', {class: 'f-content-box'})
    ctx.slots.askExtra.prepend(box)
  }
  if (!box.isConnected) ctx.slots.askExtra.prepend(box)
  if (key === lastKey) return
  lastKey = key
  clear(box)
  box.hidden = ask === null
  if (!ask) return
  const lead = open ? 'Today’s theme' : 'Theme'
  box.append(
    h(
      'button',
      {
        class: `f-content-chip f-content-cat-${ask.category}`,
        attrs: {
          type: 'button',
          'aria-haspopup': 'dialog',
          'aria-label': `${lead}: ${ask.label}. Show all themes`,
          title: ask.blurb,
        },
        on: {click: () => void openThemes(ctx)},
      },
      h('span', {class: 'f-content-lead', text: `${lead}:`}),
      h('strong', {text: `${ask.label} day`}),
    ),
  )
}

function recentStrip(recent: ContentRecentDay[]): HTMLElement {
  const days = [...recent].reverse()
  const list = h('ol', {
    class: 'f-content-recent',
    attrs: {'aria-label': 'Themes of the last game days, oldest first'},
  })
  for (const d of days) {
    const meta = d.category ? CATEGORY_META[d.category] : null
    list.append(
      h(
        'li',
        {
          class: 'f-content-recent-day',
          attrs: {
            'aria-label': `Day ${d.day}: ${meta ? meta.label : 'community question'}`,
          },
        },
        h('span', {
          class: 'f-content-recent-theme',
          text: meta ? meta.label : 'Community',
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {
          class: 'f-content-recent-label',
          text: `Day ${d.day}`,
          attrs: {'aria-hidden': 'true'},
        }),
      ),
    )
  }
  return list
}

function themesBody(
  data: ContentThemesRsp,
  current: string | null,
): HTMLElement {
  const body = h('div', {class: 'f-content-body'})
  body.append(
    h(
      'p',
      {class: 'f-content-intro'},
      `Every daily question belongs to one of ${data.themes.length} themes, so the board changes flavour from day to day. `,
      `${data.total} questions are in the rotation; questions picked by moderators or the community have no theme.`,
    ),
  )
  if (data.recent.length > 0) {
    body.append(
      h('h3', {class: 'f-content-h', text: 'Recent days'}),
      recentStrip(data.recent),
    )
  }
  const list = h('ul', {class: 'f-content-list'})
  for (const t of data.themes) {
    const isToday = t.category === data.today
    const isThis = t.category === current
    list.append(
      h(
        'li',
        {
          class: `f-content-item${isThis ? ' is-current' : ''}`,
          attrs: isThis ? {'aria-current': 'true'} : {},
        },
        h(
          'div',
          {class: 'f-content-item-text'},
          h(
            'div',
            {class: 'f-content-item-head'},
            h('strong', {text: t.label}),
            isToday
              ? h('span', {class: 'badge f-content-today', text: 'Today'})
              : null,
            h('span', {
              class: 'muted f-content-count',
              text: `${t.prompts} question${t.prompts === 1 ? '' : 's'}`,
            }),
          ),
          h('p', {class: 'f-content-blurb', text: t.blurb}),
        ),
      ),
    )
  }
  body.append(h('h3', {class: 'f-content-h', text: 'All themes'}), list)
  return body
}

async function openThemes(ctx: FeatureCtx): Promise<void> {
  if (loading) return
  loading = true
  const content = h('div', {
    class: 'f-content-modal',
    attrs: {'aria-busy': 'true'},
  })
  content.append(
    h('p', {
      class: 'f-content-loading muted',
      attrs: {role: 'status'},
      text: 'Loading themes…',
    }),
  )
  ctx.openModal('Themes', content)
  try {
    const rsp = await ctx.get<ContentThemesRsp>(ContentEndpoint.Themes)
    clear(content)
    content.removeAttribute('aria-busy')
    if (!rsp.ok) {
      content.append(
        h(
          'div',
          {class: 'f-content-error', attrs: {role: 'alert'}},
          h('p', {text: rsp.error.error || 'Couldn’t load the themes.'}),
          h('button', {
            class: 'btn btn-ghost',
            text: 'Try again',
            attrs: {type: 'button'},
            on: {
              click: () => {
                clear(content)
                content.append(
                  h('p', {class: 'muted', text: 'Loading themes…'}),
                )
                void ctx
                  .get<ContentThemesRsp>(ContentEndpoint.Themes)
                  .then(r => {
                    clear(content)
                    if (r.ok)
                      content.append(themesBody(r.data, currentCategory(ctx)))
                    else
                      content.append(
                        h('p', {
                          class: 'f-content-error',
                          text: r.error.error || 'Couldn’t load the themes.',
                        }),
                      )
                  })
              },
            },
          }),
        ),
      )
      return
    }
    content.append(themesBody(rsp.data, currentCategory(ctx)))
  } finally {
    loading = false
  }
}

function currentCategory(ctx: FeatureCtx): string | null {
  return ctx.extras<ContentExtras>(CONTENT_ID)?.ask?.category ?? null
}

registerFeature({
  id: CONTENT_ID,
  onState(_state, ctx) {
    render(ctx)
  },
})
