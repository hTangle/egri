import { useRef, type KeyboardEvent } from 'react'

// Snapshot on the first Up so incoming messages or a queue transition cannot
// move the cursor. Editing, moving the caret or leaving the field ends recall.
export function useInputHistory(sent: () => string[], write: (value: string) => void) {
  const cursor = useRef<{ items: string[]; index: number }>(null)
  const reset = () => {
    cursor.current = null
  }
  function navigate(e: KeyboardEvent<HTMLTextAreaElement>) {
    const el = e.currentTarget
    if (
      !['ArrowUp', 'ArrowDown'].includes(e.key) ||
      e.defaultPrevented ||
      e.altKey ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.nativeEvent.isComposing ||
      e.nativeEvent.keyCode === 229 ||
      el.readOnly ||
      el.disabled ||
      el.selectionStart !== el.value.length ||
      el.selectionEnd !== el.value.length
    ) {
      reset()
      return false
    }
    let state = cursor.current
    if (!el.value && e.key === 'ArrowUp') {
      const items = sent()
        .filter((s) => s.trim() && (el.maxLength < 0 || s.length <= el.maxLength))
        .filter((s, i, list) => s !== list[i - 1])
      if (!items.length) return false
      state = { items, index: items.length }
    }
    if (!state || (state.items[state.index] ?? '') !== el.value) {
      reset()
      return false
    }
    e.preventDefault()
    state.index = Math.max(0, state.index + (e.key === 'ArrowUp' ? -1 : 1))
    cursor.current = state.index < state.items.length ? state : null
    write(state.items[state.index] ?? '')
    return true
  }
  return { navigate, reset }
}
