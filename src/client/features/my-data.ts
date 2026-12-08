// Feature "my-data": a privacy panel in the hub ("✦ More" → "My data"). Explains what the game
// stores and for how long, downloads the player's own records as JSON (with a copy fallback for
// webviews that block downloads) and resets this device's Agora preferences. Read-only on server
// data. Server: src/server/features/my-data.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  agoraLocalKeys,
  exportFileName,
  MyDataEndpoint,
  type MyDataExport,
  type MyDataInfoRsp,
} from '../../shared/features/my-data.ts'
import {plural} from '../../shared/util.ts'
import {h} from '../dom.ts'
import {type Prefs, setPrefs} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import type {FeatureCtx} from './registry.ts'
import {loggedOut} from './registry.ts'

const ID = 'my-data'
/** Mirrors the defaults in src/client/prefs.ts (not exported there). */
const DEFAULT_PREFS: Prefs = {
  motion: 'system',
  sound: false,
  haptics: true,
  colorblind: false,
  theme: 'system',
  highContrast: false,
}
const PREFS_KEY = 'agora:prefs:v1'

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to download your data.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('my-data: showLoginPrompt failed', err)
  }
}

function localKeys(): string[] {
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k !== null) keys.push(k)
    }
    return agoraLocalKeys(keys)
  } catch {
    return []
  }
}

/** Removes every Agora key from this device and re-applies default prefs. Returns keys removed. */
function resetLocal(): number {
  const keys = localKeys()
  // Reset the in-memory prefs cache (theme, motion...) and notify listeners first.
  setPrefs({...DEFAULT_PREFS})
  let removed = 0
  for (const k of new Set([...keys, PREFS_KEY])) {
    try {
      if (localStorage.getItem(k) !== null) {
        localStorage.removeItem(k)
        if (keys.includes(k)) removed++
      }
    } catch (err) {
      console.error(`my-data: removing ${k} failed`, err)
    }
  }
  return removed
}

function tryDownload(json: string, name: string): boolean {
  try {
    const url = URL.createObjectURL(
      new Blob([json], {type: 'application/json'}),
    )
    const a = h('a', {attrs: {href: url, download: name, hidden: ''}})
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    return true
  } catch (err) {
    console.error('my-data: download failed', err)
    return false
  }
}

async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    return false
  }
}

function infoSection(info: MyDataInfoRsp): HTMLElement {
  return h(
    'section',
    {class: 'f-my-data-section', attrs: {'aria-labelledby': 'f-my-data-what'}},
    h('h3', {
      class: 'f-my-data-h',
      text: 'What is stored',
      attrs: {id: 'f-my-data-what'},
    }),
    h(
      'dl',
      {class: 'f-my-data-list'},
      ...info.categories.flatMap(c => [
        h('dt', {class: 'f-my-data-term', text: c.label}),
        h(
          'dd',
          {class: 'f-my-data-def'},
          h('span', {text: c.description}),
          h('span', {class: 'f-my-data-ret muted', text: c.retention}),
        ),
      ]),
    ),
    h('p', {
      class: 'f-my-data-note muted',
      text: `Records tied to your account expire automatically ${info.retentionDays} days after they were last written. Agora never stores your email, IP address or anything outside this subreddit’s game.`,
    }),
  )
}

function exportSection(
  ctx: FeatureCtx,
  info: MyDataInfoRsp | null,
  status: HTMLElement,
): HTMLElement {
  const out = h('div', {class: 'f-my-data-out'})
  let busy = false
  const btn = h('button', {
    class: 'btn btn-primary f-my-data-btn',
    text: 'Download my data',
    attrs: {type: 'button', 'aria-describedby': 'f-my-data-dl-help'},
  })
  const say = (t: string) => {
    status.textContent = t
  }
  btn.addEventListener('click', async () => {
    if (busy) return
    if (loggedOut(ctx)) {
      promptLogin(ctx)
      return
    }
    busy = true
    btn.setAttribute('aria-disabled', 'true')
    btn.textContent = 'Preparing…'
    say('Preparing your export…')
    const rsp = await ctx.get<MyDataExport>(MyDataEndpoint.Export)
    busy = false
    btn.removeAttribute('aria-disabled')
    btn.textContent = 'Download my data'
    out.replaceChildren()
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') promptLogin(ctx)
      else ctx.toast(rsp.error.error)
      say(rsp.error.error)
      return
    }
    const data = rsp.data
    const json = JSON.stringify(data, null, 2)
    const name = exportFileName(data.subreddit, data.toDay)
    const downloaded = tryDownload(json, name)
    const summary = `${plural(data.answers.length, 'answer', 'answers')} and ${plural(data.games.length, 'game', 'games')} from days ${data.fromDay} to ${data.toDay}.`
    say(
      downloaded
        ? `Export ready: ${summary} If no file appeared, copy it below.`
        : `Export ready: ${summary} Copy it below.`,
    )
    const area = h('textarea', {
      class: 'f-my-data-json',
      attrs: {
        readonly: '',
        rows: '8',
        spellcheck: 'false',
        'aria-label': 'Your data as JSON',
      },
    })
    area.value = json
    const copy = h('button', {
      class: 'btn btn-ghost',
      text: 'Copy JSON',
      attrs: {type: 'button'},
      on: {
        click: async () => {
          if (await copyText(json)) ctx.toast('Copied your data.')
          else {
            area.focus()
            area.select()
            ctx.toast('Select all and copy the text.')
          }
        },
      },
    })
    out.append(
      h(
        'details',
        {class: 'f-my-data-details'},
        h('summary', {text: `Show JSON (${name})`}),
        area,
      ),
      h('div', {class: 'row f-my-data-actions'}, copy),
    )
  })
  const days = info?.windowDays ?? 30
  return h(
    'section',
    {class: 'f-my-data-section', attrs: {'aria-labelledby': 'f-my-data-dl'}},
    h('h3', {
      class: 'f-my-data-h',
      text: 'Export',
      attrs: {id: 'f-my-data-dl'},
    }),
    h('p', {
      class: 'f-my-data-help muted',
      text: `A JSON file with your answers, their results, your guess games, scores and streak from the last ${days} days.`,
      attrs: {id: 'f-my-data-dl-help'},
    }),
    h('div', {class: 'row f-my-data-actions'}, btn),
    out,
  )
}

function resetSection(ctx: FeatureCtx, status: HTMLElement): HTMLElement {
  const body = h('div', {class: 'f-my-data-reset'})
  const render = (confirming: boolean) => {
    const n = localKeys().length
    body.replaceChildren()
    body.append(
      h('p', {
        class: 'f-my-data-help muted',
        text:
          n === 0
            ? 'Nothing from Agora is stored on this device right now.'
            : `${plural(n, 'setting', 'settings')} from Agora ${n === 1 ? 'is' : 'are'} stored on this device (theme, motion, sound, dismissed tips…). Your game records on the server are not affected.`,
        attrs: {id: 'f-my-data-reset-help'},
      }),
    )
    if (!confirming) {
      const b = h('button', {
        class: 'btn btn-ghost f-my-data-btn',
        text: 'Reset my local preferences',
        attrs: {type: 'button', 'aria-describedby': 'f-my-data-reset-help'},
        on: {click: () => render(true)},
      })
      b.disabled = n === 0
      body.append(h('div', {class: 'row f-my-data-actions'}, b))
      return
    }
    const yes = h('button', {
      class: 'btn btn-primary f-my-data-danger',
      text: 'Reset this device',
      attrs: {type: 'button'},
      on: {
        click: () => {
          const removed = resetLocal()
          const msg = `Reset ${plural(removed, 'setting', 'settings')} on this device. Reload to apply everywhere.`
          status.textContent = msg
          ctx.toast('Local preferences reset.')
          render(false)
        },
      },
    })
    const no = h('button', {
      class: 'btn btn-ghost',
      text: 'Cancel',
      attrs: {type: 'button'},
      on: {click: () => render(false)},
    })
    body.append(
      h(
        'div',
        {
          class: 'f-my-data-confirm',
          attrs: {role: 'group', 'aria-label': 'Confirm reset'},
        },
        h('p', {
          class: 'f-my-data-warn',
          text: 'Reset theme, sound, motion and every other Agora setting on this device to the defaults?',
        }),
        h('div', {class: 'row f-my-data-actions'}, yes, no),
      ),
    )
    yes.focus()
  }
  render(false)
  return h(
    'section',
    {class: 'f-my-data-section', attrs: {'aria-labelledby': 'f-my-data-rs'}},
    h('h3', {
      class: 'f-my-data-h',
      text: 'This device',
      attrs: {id: 'f-my-data-rs'},
    }),
    body,
  )
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  const status = h('p', {
    class: 'f-my-data-status',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const infoSlot = h(
    'div',
    {attrs: {'aria-busy': 'true'}},
    h('p', {class: 'muted', text: 'Loading…'}),
  )
  const exportSlot = h('div')
  const root = h(
    'div',
    {class: 'f-my-data'},
    h('p', {
      class: 'f-my-data-intro',
      text: 'Agora keeps only what it needs to run the daily game, and deletes it automatically.',
    }),
    infoSlot,
    exportSlot,
    resetSection(ctx, status),
    status,
  )
  ctx.openModal('My data', root, {wide: true})
  const rsp = await ctx.get<MyDataInfoRsp>(MyDataEndpoint.Info)
  infoSlot.removeAttribute('aria-busy')
  if (rsp.ok) {
    infoSlot.replaceChildren(infoSection(rsp.data))
    exportSlot.replaceChildren(exportSection(ctx, rsp.data, status))
  } else {
    infoSlot.replaceChildren(
      h('p', {
        class: 'muted',
        text: `Couldn’t load the details (${rsp.error.error}).`,
      }),
    )
    exportSlot.replaceChildren(exportSection(ctx, null, status))
  }
}

registerHubItem({
  id: ID,
  category: 'settings',
  icon: '🔒',
  label: 'My data',
  description: 'What is stored, download it, reset this device',
  open(ctx) {
    void openPanel(ctx).catch(err => {
      console.error('my-data: panel failed', err)
      ctx.toast('Couldn’t open your data panel.')
    })
  },
})
