// Feature "share-image": a card under the results with a preview of a spoiler-free PNG of the
// player's result (prompt, found/missed board ranks, hit/miss grid, score, rank, subreddit, Agora
// branding) and two buttons: "Download image" and "Copy image" (ClipboardItem when available,
// falling back to a download). Also reachable from the "✦ More" hub. Layout is pure and lives in
// src/shared/features/share-image.ts; this module replays the draw ops on a <canvas>.
// Server (rank + trusted final score): src/server/features/share-image.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  buildShareImageModel,
  type DrawOp,
  type FontSpec,
  layoutShareImage,
  SHARE_IMAGE_ID,
  type ShareImageExtras,
  type ShareImageModel,
  shareImageAltText,
  shareImageFileName,
  shareImagePalette,
} from '../../shared/features/share-image.ts'
import {announceIn, clear, h} from '../dom.ts'
import {getPrefs, onPrefsChange} from '../prefs.ts'
import {displayScore} from '../results.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = SHARE_IMAGE_ID

let root: HTMLElement | null = null
let ctxRef: FeatureCtx | null = null
/** Latest server numbers, keyed to the post day they belong to. */
let extras: ShareImageExtras | null = null
let busy: 'download' | 'copy' | null = null
/** Cached render: key -> object URL of the PNG + its blob. */
let cache: Rendered | null = null
let pending: {key: string; promise: Promise<Rendered | null>} | null = null

type Rendered = {key: string; url: string; blob: Blob; alt: string}

// ------------------------------------------------------------------ model from state

function currentTheme(): 'light' | 'dark' {
  const t = getPrefs().theme
  if (t === 'light' || t === 'dark') return t
  return typeof matchMedia === 'function' &&
    matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'
}

function isExtras(v: unknown): v is ShareImageExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as ShareImageExtras).day === 'number' &&
    typeof (v as ShareImageExtras).players === 'number'
  )
}

function modelOf(s: StateRsp): ShareImageModel | null {
  const view = s.guess
  if (!view || view.status === 'playing' || view.tiles.length === 0) return null
  const x = extras && extras.day === s.day ? extras : null
  return buildShareImageModel({
    subreddit: s.subreddit,
    day: s.day,
    prompt: view.prompt,
    tiles: view.tiles,
    history: view.history,
    status: view.status,
    score: x?.finalScore ?? displayScore(view, s.day),
    boardScore: view.score,
    seeded: view.seeded,
    streak: s.streak.current,
    rank: x?.rank ?? null,
    players: x?.players ?? 0,
  })
}

// ------------------------------------------------------------------ canvas

function cssFont(name: '--serif' | '--sans', fallback: string): string {
  try {
    const v = getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim()
    return v || fallback
  } catch {
    return fallback
  }
}

function fontString(
  f: FontSpec,
  families: {serif: string; sans: string},
): string {
  return `${f.italic ? 'italic ' : ''}${f.weight} ${f.size}px ${families[f.family]}`
}

function roundRect(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  hgt: number,
  r: number,
): void {
  const rr = Math.max(0, Math.min(r, w / 2, hgt / 2))
  g.beginPath()
  g.moveTo(x + rr, y)
  g.arcTo(x + w, y, x + w, y + hgt, rr)
  g.arcTo(x + w, y + hgt, x, y + hgt, rr)
  g.arcTo(x, y + hgt, x, y, rr)
  g.arcTo(x, y, x + w, y, rr)
  g.closePath()
}

function drawOps(
  g: CanvasRenderingContext2D,
  ops: readonly DrawOp[],
  families: {serif: string; sans: string},
): void {
  for (const o of ops) {
    if (o.op === 'rect') {
      roundRect(g, o.x, o.y, o.w, o.h, o.r)
      if (o.fill) {
        g.fillStyle = o.fill
        g.fill()
      }
      if (o.stroke) {
        g.strokeStyle = o.stroke
        g.lineWidth = o.lineWidth ?? 2
        g.stroke()
      }
    } else {
      g.font = fontString(o.font, families)
      g.fillStyle = o.fill
      g.textAlign = o.align
      g.textBaseline = 'alphabetic'
      g.fillText(o.text, o.x, o.y)
    }
  }
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(b => {
      if (b) resolve(b)
      else reject(Error('canvas.toBlob returned null'))
    }, 'image/png')
  })
}

async function renderPng(
  model: ShareImageModel,
  key: string,
): Promise<Rendered> {
  if (document.fonts?.ready) {
    try {
      await document.fonts.ready
    } catch {
      // Fonts failing to load only changes the look.
    }
  }
  const families = {
    serif: cssFont('--serif', 'Georgia, serif'),
    sans: cssFont('--sans', 'system-ui, sans-serif'),
  }
  const canvas = document.createElement('canvas')
  const g = canvas.getContext('2d')
  if (!g) throw Error('2d canvas unavailable')
  const measure = (text: string, f: FontSpec) => {
    g.font = fontString(f, families)
    return g.measureText(text).width
  }
  const pal = shareImagePalette(currentTheme(), getPrefs().colorblind === true)
  const layout = layoutShareImage(model, pal, measure)
  canvas.width = layout.width
  canvas.height = layout.height
  drawOps(g, layout.ops, families)
  const blob = await toBlob(canvas)
  return {
    key,
    url: URL.createObjectURL(blob),
    blob,
    alt: shareImageAltText(model),
  }
}

function renderKey(model: ShareImageModel): string {
  return JSON.stringify([model, currentTheme(), getPrefs().colorblind === true])
}

/** The PNG for the current state, rendered once per distinct model/theme. */
function currentImage(): Promise<Rendered | null> {
  const s = ctxRef?.state() ?? null
  const model = s ? modelOf(s) : null
  if (!model) return Promise.resolve(null)
  const key = renderKey(model)
  if (cache?.key === key) return Promise.resolve(cache)
  if (pending?.key === key) return pending.promise
  const promise = renderPng(model, key)
    .then(r => {
      if (cache) URL.revokeObjectURL(cache.url)
      cache = r
      return r
    })
    .catch(err => {
      console.error('share-image: render failed', err)
      return null
    })
    .finally(() => {
      if (pending?.key === key) pending = null
    })
  pending = {key, promise}
  return promise
}

// ------------------------------------------------------------------ actions

function announce(text: string): void {
  announceIn(root?.querySelector<HTMLElement>('.f-share-image-status'), text)
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to share your result.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('share-image: showLoginPrompt failed', err)
  }
}

/** Saves via an <a download>; returns false when the browser refused. */
function triggerDownload(url: string, name: string): boolean {
  try {
    const a = h('a', {attrs: {href: url, download: name}})
    a.style.display = 'none'
    document.body.append(a)
    a.click()
    a.remove()
    return true
  } catch (err) {
    console.error('share-image: download failed', err)
    return false
  }
}

function fileName(): string {
  const s = ctxRef?.state()
  return shareImageFileName(s?.subreddit ?? '', s?.day ?? 0)
}

/** Full-size view for webviews that block downloads: long-press / right-click to save. */
function openViewer(ctx: FeatureCtx, img: Rendered): void {
  const body = h(
    'div',
    {class: 'stack f-share-image-viewer'},
    h('img', {
      class: 'f-share-image-full',
      attrs: {src: img.url, alt: img.alt},
    }),
    h('p', {
      class: 'muted',
      text: 'Long-press or right-click the image to save or share it.',
    }),
  )
  ctx.openModal('Your result image', body, {wide: true})
}

async function download(ctx: FeatureCtx): Promise<void> {
  if (busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  busy = 'download'
  render(ctx)
  try {
    const img = await currentImage()
    if (!img) {
      ctx.toast('Couldn’t create the image.')
      return
    }
    if (triggerDownload(img.url, fileName())) {
      announce('Image downloaded.')
      ctx.toast('Image saved')
    } else {
      openViewer(ctx, img)
    }
  } finally {
    busy = null
    render(ctx)
  }
}

function canCopyImage(): boolean {
  return (
    typeof ClipboardItem === 'function' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function'
  )
}

async function copy(ctx: FeatureCtx): Promise<void> {
  if (busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  busy = 'copy'
  render(ctx)
  try {
    if (canCopyImage()) {
      // Hand ClipboardItem a promise straight away: Safari requires write() to be called
      // synchronously within the click, before the PNG is ready.
      const blob = currentImage().then(img => {
        if (!img) throw Error('no image')
        return img.blob
      })
      try {
        await navigator.clipboard.write([
          new ClipboardItem({'image/png': blob}),
        ])
        announce('Image copied to the clipboard.')
        ctx.toast('Image copied')
        return
      } catch (err) {
        console.warn('share-image: clipboard write failed; downloading', err)
      }
    }
    const img = await currentImage()
    if (!img) {
      ctx.toast('Couldn’t create the image.')
      return
    }
    if (triggerDownload(img.url, fileName())) {
      announce(
        'Copying images is not supported here, so the image was downloaded.',
      )
      ctx.toast('Copy not supported here. Image downloaded instead.')
    } else {
      openViewer(ctx, img)
    }
  } finally {
    busy = null
    render(ctx)
  }
}

// ------------------------------------------------------------------ rendering

function actions(ctx: FeatureCtx, cls: string): HTMLElement {
  const btn = (
    kind: 'download' | 'copy',
    label: string,
    busyLabel: string,
    run: (c: FeatureCtx) => Promise<void>,
  ) => {
    const b = h('button', {
      class: `btn ${kind === 'download' ? 'btn-primary' : 'btn-ghost'} f-share-image-btn`,
      text: busy === kind ? busyLabel : label,
      attrs: {type: 'button', 'data-focus': kind},
      on: {click: () => void run(ctx)},
    })
    if (busy) b.setAttribute('aria-disabled', 'true')
    return b
  }
  return h(
    'div',
    {class: `row f-share-image-actions ${cls}`},
    btn('download', 'Download image', 'Preparing…', download),
    btn('copy', 'Copy image', 'Copying…', copy),
  )
}

/** Fills `img` with the current PNG once ready (ignores stale renders). */
function fillPreview(img: HTMLImageElement, wrap: HTMLElement): void {
  void currentImage().then(r => {
    if (!img.isConnected && !wrap.isConnected) return
    if (!r) {
      wrap.classList.add('is-failed')
      wrap.setAttribute('aria-busy', 'false')
      return
    }
    img.src = r.url
    img.alt = r.alt
    img.hidden = false
    wrap.setAttribute('aria-busy', 'false')
  })
}

function preview(ctx: FeatureCtx): HTMLElement {
  const img = h('img', {class: 'f-share-image-img', attrs: {alt: ''}})
  img.hidden = true
  const wrap = h(
    'button',
    {
      class: 'f-share-image-preview',
      attrs: {
        type: 'button',
        'aria-label': 'View the result image full size',
        'aria-busy': 'true',
        'data-focus': 'preview',
      },
      on: {
        click: () => {
          void currentImage().then(r => {
            if (r) openViewer(ctx, r)
          })
        },
      },
    },
    img,
  )
  fillPreview(img, wrap)
  return wrap
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  const active = document.activeElement
  const key =
    active instanceof HTMLElement && root.contains(active)
      ? (active.dataset.focus ?? '')
      : null
  const s = ctx.state()
  const model = s ? modelOf(s) : null
  clear(root)
  if (!model) {
    root.hidden = true
    return
  }
  root.hidden = false
  root.append(
    h('h2', {class: 'card-title', text: 'Share an image'}),
    h('p', {
      class: 'muted f-share-image-help',
      text: 'A spoiler-free picture of your result: ranks found, your guesses and score.',
    }),
    preview(ctx),
    actions(ctx, ''),
    h('p', {
      class: 'f-share-image-status visually-hidden',
      attrs: {role: 'status', 'aria-live': 'polite'},
    }),
  )
  if (key) root.querySelector<HTMLElement>(`[data-focus="${key}"]`)?.focus()
}

function openPanel(ctx: FeatureCtx): void {
  const s = ctx.state()
  const model = s ? modelOf(s) : null
  if (!model) {
    ctx.toast('Finish today’s game to share an image.')
    return
  }
  const img = h('img', {class: 'f-share-image-full', attrs: {alt: ''}})
  img.hidden = true
  const wrap = h(
    'div',
    {class: 'f-share-image-viewer', attrs: {'aria-busy': 'true'}},
    img,
  )
  fillPreview(img, wrap)
  const body = h(
    'div',
    {class: 'stack'},
    wrap,
    actions(ctx, 'f-share-image-modal-actions'),
  )
  ctx.openModal('Share an image', body, {wide: true})
}

registerHubItem({
  id: ID,
  category: 'community',
  icon: '',
  label: 'Share image',
  description: 'Save or copy a picture of your result',
  visible: ctx => {
    const g = ctx.state()?.guess
    return !!g && g.status !== 'playing'
  },
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    root = h('section', {
      class: 'card stack f-share-image',
      attrs: {'aria-label': 'Share your result as an image'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
    onPrefsChange(() => render(ctx))
  },
  onState(state, ctx) {
    ctxRef = ctx
    const v = ctx.extras<unknown>(ID)
    if (isExtras(v) && v.day === state.day) extras = v
    else if (extras && extras.day !== state.day) extras = null
    render(ctx)
  },
  onGuess(rsp, ctx) {
    if (rsp.state.status !== 'playing') render(ctx)
  },
  onFinish(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID]
    const day = ctx.state()?.day
    if (isExtras(v)) extras = v
    else if (day !== undefined && typeof rsp.finalScore === 'number') {
      extras = {day, finalScore: rsp.finalScore, rank: null, players: 0}
    }
    render(ctx)
  },
})
