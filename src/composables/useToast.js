import { ref } from 'vue'

const toast = ref(null)
const pendingUndos = ref([])
const undoTimers = new Map()
let timer
let nextUndoId = 0

/** Show a toast. `action` is optional: { label, icon?, run }. */
function show(message, action = null, duration = 5000) {
  clearTimeout(timer)
  toast.value = { id: Date.now(), message, action }
  timer = setTimeout(() => (toast.value = null), duration)
}

function dismiss() {
  clearTimeout(timer)
  toast.value = null
}

function runAction() {
  toast.value?.action?.run?.()
  dismiss()
}

// Clear All has an independent lifetime, unaffected by ordinary toasts.
function showPendingUndo(message, action, duration = 5000) {
  const id = ++nextUndoId
  pendingUndos.value.push({ id, message, action })
  undoTimers.set(id, setTimeout(() => dismissUndo(id), duration))
}

function dismissUndo(id) {
  clearTimeout(undoTimers.get(id))
  undoTimers.delete(id)
  pendingUndos.value = pendingUndos.value.filter((item) => item.id !== id)
}

function runUndo(id) {
  const item = pendingUndos.value.find((entry) => entry.id === id)
  if (!item) return
  item.action.run()
  dismissUndo(id)
}

export function useToast() {
  return { toast, show, dismiss, runAction, pendingUndos, showPendingUndo, dismissUndo, runUndo }
}
