import { watch, type Directive, type Ref, type WatchStopHandle } from 'vue'

/**
 * Two-way binding for a chat composer's textarea that the parent template
 * never reads. `v-model="input"` makes the whole chat component depend on the
 * draft, so every keystroke re-rendered the entire conversation above it.
 * Pass a stable `{ text: input }` holder: the template only sees the holder,
 * and the textarea is synced here.
 *
 * Like `v-model`, the ref is not updated while an IME composition is open.
 */
export interface DraftHolder { text: Ref<string> }

type DraftElement = (HTMLTextAreaElement | HTMLInputElement) & {
  _draftStop?: WatchStopHandle
  _draftListeners?: [string, EventListener][]
}

export const vDraft: Directive<DraftElement, DraftHolder> = {
  mounted(el, { value }) {
    let composing = false
    const pull = () => { if (!composing && value.text.value !== el.value) value.text.value = el.value }
    const listeners: [string, EventListener][] = [
      ['compositionstart', () => { composing = true }],
      ['compositionend', () => { composing = false; pull() }],
      ['input', pull],
      ['change', pull],
    ]
    for (const [name, fn] of listeners) el.addEventListener(name, fn)
    el._draftListeners = listeners
    el.value = value.text.value
    el._draftStop = watch(value.text, text => { if (el.value !== text) el.value = text ?? '' }, { flush: 'sync' })
  },
  unmounted(el) {
    el._draftStop?.()
    for (const [name, fn] of el._draftListeners ?? []) el.removeEventListener(name, fn)
    el._draftListeners = undefined
  },
}
