// Feature "prompt-search": a "Search past questions" hub panel. Finds past questions and their
// revealed answers by keyword, highlights the matches and links each board to archive practice.
// Server: src/server/features/prompt-search.ts.
import {toArchiveDay} from '../../shared/features/on-this-day.ts'
import {
  highlightParts,
  PROMPT_SEARCH_ID,
  PromptSearchEndpoint,
  SEARCH_QUERY_MAX,
  type SearchResult,
  type SearchRsp,
  searchTokens,
} from '../../shared/features/prompt-search.ts'
import {clear, h} from '../dom.ts'
import {openArchivePractice} from './archive.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = PROMPT_SEARCH_ID
const C = 'f-prompt-search'
/** Answers shown per result besides the matched ones. */
const TOP_SHOWN = 3

/** Incremented per search so a slow, older response never overwrites a newer one. */
let seq = 0
let lastQuery = ''

function marked(text: string, tokens: readonly string[]): HTMLElement {
  const span = h('span')
  for (const part of highlightParts(text, tokens)) {
    span.append(
      part.hit ? h('mark', {class: `${C}-mark`, text: part.text}) : part.text,
    )
  }
  return span
}

function resultEl(
  ctx: FeatureCtx,
  r: SearchResult,
  tokens: readonly string[],
  close: () => void,
): HTMLElement {
  const shown = r.tiles.filter(t => t.hit || t.rank <= TOP_SHOWN)
  const tiles = h('ul', {
    class: `${C}-tiles`,
    attrs: {'aria-label': 'Answers'},
  })
  for (const t of shown) {
    tiles.append(
      h(
        'li',
        {class: `${C}-tile${t.hit ? ' is-hit' : ''}`},
        h('span', {class: `${C}-rank`, text: `#${t.rank}`}),
        marked(t.label, tokens),
        h('span', {class: `${C}-share`, text: `${t.share}%`}),
      ),
    )
  }
  return h(
    'li',
    {class: `${C}-result`},
    h(
      'p',
      {class: `${C}-meta muted`},
      `Day ${r.day}`,
      r.seeded
        ? ' · example answers'
        : ` · ${r.totalAnswers.toLocaleString('en-US')} answers`,
    ),
    h('p', {class: `${C}-prompt`}, marked(r.prompt, tokens)),
    tiles,
    h('button', {
      class: `btn btn-ghost ${C}-practice`,
      text: 'Practice',
      attrs: {
        type: 'button',
        'aria-label': `Practice the board from Day ${r.day}: ${r.prompt}`,
      },
      on: {
        click: () => {
          close()
          openArchivePractice(ctx, toArchiveDay(r))
        },
      },
    }),
  )
}

function open(ctx: FeatureCtx): void {
  const input = h('input', {
    class: `${C}-input`,
    attrs: {
      id: `${C}-q`,
      type: 'search',
      maxlength: String(SEARCH_QUERY_MAX),
      autocomplete: 'off',
      enterkeyhint: 'search',
      placeholder: 'pizza, airport, cat...',
    },
  })
  input.value = lastQuery
  const status = h('p', {
    class: `${C}-status muted`,
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const list = h('ol', {class: `${C}-results`})
  const button = h('button', {
    class: 'btn btn-primary',
    text: 'Search',
    attrs: {type: 'submit'},
  })
  let close: () => void = () => {}

  async function run(): Promise<void> {
    const q = input.value.trim()
    lastQuery = q
    const tokens = searchTokens(q)
    if (tokens.length === 0) {
      // Drop any search still in flight so its results don't replace this hint.
      ++seq
      button.disabled = false
      status.textContent = 'Type a word from a question or an answer.'
      clear(list)
      return
    }
    const mine = ++seq
    status.textContent = 'Searching...'
    button.disabled = true
    const rsp = await ctx.get<SearchRsp>(
      `${PromptSearchEndpoint.Search}?q=${encodeURIComponent(q)}`,
    )
    if (mine !== seq) return
    button.disabled = false
    clear(list)
    if (!rsp.ok) {
      status.textContent = rsp.error.error
      return
    }
    const d = rsp.data
    if (d.newestDay < 0) {
      status.textContent =
        'No boards archived yet. Past questions appear a few days after they’re played.'
      return
    }
    for (const r of d.results)
      list.append(resultEl(ctx, r, tokens, () => close()))
    const n = d.results.length
    const notes = [
      n === 0
        ? `No past questions match "${d.query}".`
        : `${n}${d.more ? '+' : ''} board${n === 1 ? '' : 's'} found.`,
    ]
    if (d.partial)
      notes.push(
        'Older boards are still being added. Search again to include them.',
      )
    status.textContent = notes.join(' ')
  }

  const form = h(
    'form',
    {
      class: `${C}-form`,
      attrs: {role: 'search'},
      on: {
        submit: ev => {
          ev.preventDefault()
          void run()
        },
      },
    },
    h('label', {
      class: `${C}-label`,
      text: 'Search questions and answers',
      attrs: {for: `${C}-q`},
    }),
    h('div', {class: `${C}-row`}, input, button),
  )
  const body = h(
    'div',
    {class: `${C}-body stack`},
    form,
    h('p', {
      class: `${C}-hint muted`,
      text: 'Boards become searchable once they are archived and no longer count for the leaderboards.',
    }),
    status,
    list,
  )
  close = ctx.openModal('Search past questions', body, {wide: true})
  input.focus()
  if (lastQuery) void run()
}

registerHubItem({
  id: ID,
  category: 'play',
  icon: '🔎',
  label: 'Search past questions',
  description: 'Find old boards by keyword',
  open,
})

registerFeature({id: ID})
