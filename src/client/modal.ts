// Accessible modal dialog used by features (help, stats, settings, archive...).
import {h, prefersReducedMotion} from './dom.ts'

let open: {close: () => void} | null = null

export function openModal(
  title: string,
  content: HTMLElement,
  opts: {wide?: boolean; onClose?: () => void} = {},
): () => void {
  open?.close()
  const root = document.getElementById('modal-root') ?? document.body
  const previous = document.activeElement as HTMLElement | null
  const titleId = `modal-title-${Math.random().toString(36).slice(2, 8)}`
  const closeBtn = h('button', {
    class: 'modal-close',
    text: '✕',
    attrs: {type: 'button', 'aria-label': 'Close'},
  })
  const dialog = h(
    'div',
    {
      class: `modal${opts.wide ? ' modal-wide' : ''}`,
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        tabindex: '-1',
      },
    },
    h(
      'div',
      {class: 'modal-head'},
      h('h2', {class: 'modal-title', text: title, attrs: {id: titleId}}),
      closeBtn,
    ),
    h('div', {class: 'modal-body'}, content),
  )
  const backdrop = h('div', {class: 'modal-backdrop'}, dialog)
  if (prefersReducedMotion()) backdrop.classList.add('no-anim')

  /** Tabbable, enabled, rendered elements inside the dialog, in DOM order. */
  const focusables = (): HTMLElement[] =>
    Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(
      el =>
        !el.hasAttribute('disabled') &&
        !el.hidden &&
        el.closest('[hidden], [inert]') === null &&
        el.getAttribute('tabindex') !== '-1' &&
        !(el instanceof HTMLInputElement && el.type === 'hidden') &&
        el.getClientRects().length > 0,
    )
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      close()
      return
    }
    if (ev.key !== 'Tab') return
    const list = focusables()
    const first = list[0]
    const last = list[list.length - 1]
    const active = document.activeElement
    if (!first || !last) {
      ev.preventDefault()
      dialog.focus()
      return
    }
    // Focus fell outside (e.g. the focused button was removed by a re-render): pull it back.
    if (!(active instanceof Node) || !dialog.contains(active)) {
      ev.preventDefault()
      ;(ev.shiftKey ? last : first).focus()
      return
    }
    if (ev.shiftKey && (active === first || active === dialog)) {
      ev.preventDefault()
      last.focus()
    } else if (!ev.shiftKey && active === last) {
      ev.preventDefault()
      first.focus()
    }
  }
  /** Any focus that lands outside the open dialog is pulled back into it. */
  const onFocusIn = (ev: FocusEvent): void => {
    const target = ev.target
    if (target instanceof Node && dialog.contains(target)) return
    const first = focusables()[0]
    ;(first ?? dialog).focus()
  }
  function close(): void {
    if (!backdrop.isConnected) return
    backdrop.remove()
    document.removeEventListener('keydown', onKey)
    document.removeEventListener('focusin', onFocusIn)
    document.body.classList.remove('modal-open')
    open = null
    previous?.focus?.()
    opts.onClose?.()
  }
  closeBtn.addEventListener('click', close)
  backdrop.addEventListener('click', ev => {
    if (ev.target === backdrop) close()
  })
  document.addEventListener('keydown', onKey)
  document.addEventListener('focusin', onFocusIn)
  document.body.classList.add('modal-open')
  root.append(backdrop)
  dialog.focus()
  open = {close}
  return close
}
