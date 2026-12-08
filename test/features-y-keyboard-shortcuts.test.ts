// Feature tests: keyboard-shortcuts. The key map is a pure function of the key event fields.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {
  actionFor,
  isTypingTarget,
  SHORTCUTS,
} from '../src/shared/features/keyboard-shortcuts.ts'

test('each mapped key triggers its action', () => {
  assert.equal(actionFor({key: '/'}), 'focus-input')
  assert.equal(actionFor({key: '?'}), 'sheet')
  assert.equal(actionFor({key: 'm'}), 'hub')
  assert.equal(actionFor({key: 'M'}), 'hub')
  assert.equal(actionFor({key: 'l'}), 'leaderboard')
  assert.equal(actionFor({key: 's'}), 'settings')
  assert.equal(actionFor({key: 'h'}), 'help')
  assert.equal(actionFor({key: 'x'}), null)
  assert.equal(actionFor({key: 'Escape'}), null)
  assert.equal(actionFor({key: 'Enter'}), null)
})

test('modifiers and auto-repeat never trigger', () => {
  assert.equal(actionFor({key: 'm', ctrlKey: true}), null)
  assert.equal(actionFor({key: 'm', metaKey: true}), null)
  assert.equal(actionFor({key: 'm', altKey: true}), null)
  assert.equal(actionFor({key: 'm', repeat: true}), null)
})

test('nothing fires while typing', () => {
  for (const type of ['text', 'search', '', 'email', 'number'])
    assert.equal(
      actionFor({key: 'm', targetTag: 'INPUT', targetType: type}),
      null,
      type,
    )
  assert.equal(actionFor({key: '/', targetTag: 'TEXTAREA'}), null)
  assert.equal(actionFor({key: 'l', targetTag: 'SELECT'}), null)
  assert.equal(
    actionFor({key: 'l', targetTag: 'DIV', targetEditable: true}),
    null,
  )
})

test('focus on a button, checkbox or radio does not block shortcuts', () => {
  assert.equal(isTypingTarget({key: 'm', targetTag: 'BUTTON'}), false)
  assert.equal(
    isTypingTarget({key: 'm', targetTag: 'INPUT', targetType: 'checkbox'}),
    false,
  )
  assert.equal(
    actionFor({key: 'm', targetTag: 'INPUT', targetType: 'RADIO'}),
    'hub',
  )
})

test('the sheet lists every mapped key once, in plain copy', () => {
  const keys = SHORTCUTS.flatMap(s => s.keys)
  assert.equal(new Set(keys).size, keys.length)
  for (const k of ['/', '?', 'm', 'l', 's', 'h', 'Esc'])
    assert.ok(keys.includes(k), k)
  for (const s of SHORTCUTS) {
    assert.doesNotMatch(s.label, /—|!/)
    if (s.action && s.keys[0])
      assert.equal(actionFor({key: s.keys[0]}), s.action)
  }
})
