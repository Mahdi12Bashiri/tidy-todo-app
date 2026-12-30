import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { nextTick } from 'vue'

const key = 'tidy-tasks-v1'

async function setup(initial, options = {}) {
  const data = new Map(initial === undefined ? [] : [[key, initial]])
  const listeners = new Map()
  let failRead = !!options.failRead
  let failWrite = !!options.failWrite
  let writes = 0
  globalThis.localStorage = {
    getItem(k) {
      if (failRead) throw Error('read failed')
      return data.get(k) ?? null
    },
    setItem(k, v) {
      writes++
      if (failWrite) throw Error('write failed')
      data.set(k, String(v))
    },
  }
  globalThis.window = {
    addEventListener(type, fn) { listeners.set(type, fn) },
  }
  const server = await createServer({ configFile: options.vue ? undefined : false, appType: 'custom', server: { middlewareMode: true }, logLevel: 'silent' })
  try {
    const module = await server.ssrLoadModule('/src/composables/useTasks.js')
    return {
      store: module.useTasks(), data, server, listeners,
      setFailWrite(v) { failWrite = v },
      setFailRead(v) { failRead = v },
      get writes() { return writes },
      close: () => server.close(),
    }
  } catch (error) {
    await server.close()
    throw error
  }
}

test('unreadable and invalid stored values remain untouched', async () => {
  for (const raw of ['{broken', '{}', '[null]', '[{"title":7}]']) {
    const ctx = await setup(raw)
    try {
      assert.equal(ctx.store.persistenceError.value, 'load')
      ctx.store.addTask({ title: 'Memory task' })
      await nextTick()
      assert.equal(ctx.data.get(key), raw)
      assert.equal(ctx.writes, 0)
      assert.equal(ctx.store.tasks.value.length, 1)
    } finally { await ctx.close() }
  }
})

test('read failure blocks writes even if writes would succeed', async () => {
  const ctx = await setup('[]', { failRead: true })
  try {
    ctx.setFailRead(false)
    ctx.store.addTask({ title: 'Memory task' })
    await nextTick()
    assert.equal(ctx.store.persistenceError.value, 'load')
    assert.equal(ctx.data.get(key), '[]')
    assert.equal(ctx.writes, 0)
  } finally { await ctx.close() }
})

test('write failures retain memory and a later save clears the error', async () => {
  const ctx = await setup('[]', { failWrite: true })
  try {
    assert.equal(ctx.store.persistenceError.value, 'save')
    const task = ctx.store.addTask({ title: 'First' })
    await nextTick()
    assert.equal(ctx.store.tasks.value.length, 1)
    assert.equal(ctx.data.get(key), '[]')
    ctx.setFailWrite(false)
    ctx.store.updateTask(task.id, { title: 'Edited' })
    await nextTick()
    assert.equal(ctx.store.persistenceError.value, null)
    assert.equal(JSON.parse(ctx.data.get(key))[0].title, 'Edited')
  } finally { await ctx.close() }
})

test('normal task lifecycle persists and reloads', async () => {
  const ctx = await setup()
  let saved
  try {
    assert.ok(ctx.store.tasks.value.length > 0)
    ctx.store.clearAll()
    const task = ctx.store.addTask({ title: 'First' })
    ctx.store.updateTask(task.id, { title: 'Edited' })
    ctx.store.setCompleted(task.id, true)
    await nextTick()
    saved = ctx.data.get(key)
    const removed = ctx.store.deleteTask(task.id)
    ctx.store.restoreTask(removed)
    await nextTick()
    assert.equal(ctx.store.tasks.value.length, 1)
    assert.equal(ctx.store.tasks.value[0].completed, true)
    assert.equal(ctx.store.clearAll().length, 1)
    await nextTick()
    assert.equal(ctx.data.get(key), '[]')
  } finally { await ctx.close() }
  const reloaded = await setup(saved)
  try {
    assert.equal(reloaded.store.tasks.value[0].title, 'Edited')
    assert.equal(reloaded.store.tasks.value[0].completed, true)
  } finally { await reloaded.close() }
})

test('clear-all undo preserves newer tasks and avoids duplicate IDs', async () => {
  const ctx = await setup('[]')
  try {
    const { useTaskActions } = await ctx.server.ssrLoadModule('/src/composables/useTaskActions.js')
    const { useToast } = await ctx.server.ssrLoadModule('/src/composables/useToast.js')
    const old = ctx.store.addTask({ title: 'Old' })
    useTaskActions().clearAll()
    const newer = ctx.store.addTask({ title: 'New' })
    ctx.store.restoreTask(old)
    useToast().runUndo(useToast().pendingUndos.value[0].id)
    await nextTick()
    assert.deepEqual(ctx.store.tasks.value.map(t => t.id).sort(), [old.id, newer.id].sort())
  } finally { await ctx.close() }
})

test('invalid cross-tab data does not replace in-memory tasks or get overwritten', async () => {
  const ctx = await setup('[]')
  try {
    ctx.store.addTask({ title: 'Existing' })
    await nextTick()
    ctx.data.set(key, '{broken')
    ctx.listeners.get('storage')({ key })
    ctx.store.addTask({ title: 'New' })
    await nextTick()
    assert.equal(ctx.store.persistenceError.value, 'load')
    assert.equal(ctx.store.tasks.value.length, 2)
    assert.equal(ctx.data.get(key), '{broken')
  } finally { await ctx.close() }
})

test('cross-tab updates preserve unsaved memory after a write failure', async () => {
  const ctx = await setup('[]')
  try {
    ctx.setFailWrite(true)
    ctx.store.addTask({ title: 'Unsaved' })
    await nextTick()
    ctx.data.set(key, '[{"title":"Other tab"}]')
    ctx.listeners.get('storage')({ key })
    ctx.setFailWrite(false)
    ctx.store.addTask({ title: 'Another' })
    await nextTick()
    assert.equal(ctx.store.persistenceError.value, 'conflict')
    assert.equal(ctx.store.tasks.value.length, 2)
    assert.equal(ctx.data.get(key), '[{"title":"Other tab"}]')
  } finally { await ctx.close() }
})

test('lossy normalization preserves the exact raw value for recovery', async () => {
  for (const task of [
    { title: 'x'.repeat(201) },
    { title: 'Task', description: 'x'.repeat(2001) },
    { title: 'Task', category: 'x'.repeat(31) },
    { title: 'Task', extra: { note: 'keep me' } },
    { title: 'Task', priority: 'unexpected' },
  ]) {
    const raw = JSON.stringify([task])
    const ctx = await setup(raw)
    try {
      assert.equal(ctx.store.persistenceError.value, 'load')
      assert.equal(ctx.store.recoveryRaw.value, raw)
      ctx.store.addTask({ title: 'New' })
      await nextTick()
      assert.equal(ctx.data.get(key), raw)
      assert.equal(ctx.writes, 0)
    } finally { await ctx.close() }
  }
})

test('legacy records can gain missing defaults without losing existing fields', async () => {
  const ctx = await setup('[{"title":"Legacy"}]')
  try {
    assert.equal(ctx.store.persistenceError.value, null)
    assert.equal(ctx.store.tasks.value[0].title, 'Legacy')
    assert.ok(JSON.parse(ctx.data.get(key))[0].id)
  } finally { await ctx.close() }
})

test('external writes before event delivery block local persistence', async () => {
  const ctx = await setup('[]')
  try {
    const external = '[{"title":"Other tab"}]'
    ctx.data.set(key, external)
    ctx.store.addTask({ title: 'Local' })
    await nextTick()
    assert.equal(ctx.store.persistenceError.value, 'conflict')
    assert.equal(ctx.store.recoveryRaw.value, external)
    assert.equal(ctx.data.get(key), external)
    assert.equal(ctx.store.tasks.value[0].title, 'Local')
  } finally { await ctx.close() }
})

test('retry after write failure checks storage before clearing the error', async () => {
  const ctx = await setup('[]')
  try {
    ctx.setFailWrite(true)
    ctx.store.addTask({ title: 'Unsaved' })
    await nextTick()
    assert.equal(ctx.store.persistenceError.value, 'save')
    const external = '[{"title":"Remote"}]'
    ctx.data.set(key, external)
    ctx.setFailWrite(false)
    ctx.store.addTask({ title: 'Retry' })
    await nextTick()
    assert.equal(ctx.store.persistenceError.value, 'conflict')
    assert.equal(ctx.data.get(key), external)
    assert.equal(ctx.store.tasks.value.length, 2)
    ctx.listeners.get('storage')({ key })
    assert.equal(ctx.store.tasks.value.length, 2)
  } finally { await ctx.close() }
})

test('incoming events, removal and clear do not write back', async () => {
  const ctx = await setup('[]')
  try {
    const writes = ctx.writes
    ctx.data.set(key, '[{"title":"Remote"}]')
    ctx.listeners.get('storage')({ key })
    await nextTick()
    assert.equal(ctx.store.tasks.value[0].title, 'Remote')
    assert.equal(ctx.writes, writes)
    ctx.data.delete(key)
    ctx.listeners.get('storage')({ key })
    await nextTick()
    assert.equal(ctx.store.tasks.value.length, 0)
    assert.equal(ctx.writes, writes)
    ctx.data.set(key, '[{"title":"Again"}]')
    ctx.listeners.get('storage')({ key })
    await nextTick()
    ctx.data.clear()
    ctx.listeners.get('storage')({ key: null })
    await nextTick()
    assert.equal(ctx.store.tasks.value.length, 0)
    assert.equal(ctx.writes, writes)
  } finally { await ctx.close() }
})

test('storage availability recovers on a later mutation if the value is unchanged', async () => {
  const ctx = await setup('[]')
  try {
    ctx.setFailRead(true)
    ctx.store.addTask({ title: 'Unsaved' })
    await nextTick()
    assert.equal(ctx.store.persistenceError.value, 'save')
    ctx.setFailRead(false)
    ctx.store.addTask({ title: 'Retry' })
    await nextTick()
    assert.equal(ctx.store.persistenceError.value, null)
    assert.equal(JSON.parse(ctx.data.get(key)).length, 2)
  } finally { await ctx.close() }
})

test('Quick Add reports memory-only changes when persistence fails', async () => {
  const ctx = await setup('[]', { vue: true })
  try {
    const { createApp, ssrContextKey } = await import('vue')
    const { routerKey } = await import('vue-router')
    const app = createApp({})
    app.provide(routerKey, { push() {} })
    app.provide(ssrContextKey, {})
    const { default: component } = await ctx.server.ssrLoadModule('/src/components/QuickAdd.vue')
    const { useToast } = await ctx.server.ssrLoadModule('/src/composables/useToast.js')
    const bindings = app.runWithContext(() => component.setup({}, { expose() {} }))
    ctx.setFailWrite(true)
    bindings.title.value = 'Quick task'
    await bindings.submit()
    assert.equal(ctx.store.persistenceError.value, 'save')
    assert.equal(useToast().toast.value.message, 'Task is in memory only')
    assert.equal(ctx.data.get(key), '[]')
    useToast().dismiss()
  } finally { await ctx.close() }
})

test('Clear All undo survives Quick Add in the same tab', async () => {
  const ctx = await setup('[]', { vue: true })
  try {
    const { createApp, ssrContextKey } = await import('vue')
    const { routerKey } = await import('vue-router')
    const app = createApp({})
    app.provide(routerKey, { push() {} })
    app.provide(ssrContextKey, {})
    const { default: component } = await ctx.server.ssrLoadModule('/src/components/QuickAdd.vue')
    const bindings = app.runWithContext(() => component.setup({}, { expose() {} }))
    const { useTaskActions } = await ctx.server.ssrLoadModule('/src/composables/useTaskActions.js')
    const { useToast } = await ctx.server.ssrLoadModule('/src/composables/useToast.js')
    const notifications = useToast()
    const first = ctx.store.addTask({ title: 'Original one' })
    const second = ctx.store.addTask({ title: 'Original two' })
    useTaskActions().clearAll()
    const undoId = notifications.pendingUndos.value[0].id
    bindings.title.value = 'New task'
    await bindings.submit()
    assert.equal(notifications.toast.value.message, 'Task added')
    assert.equal(notifications.pendingUndos.value[0].id, undoId)
    const newer = ctx.store.tasks.value[0]
    notifications.runUndo(undoId)
    await nextTick()
    assert.deepEqual(ctx.store.tasks.value.map(t => t.id).sort(), [first.id, second.id, newer.id].sort())
    assert.equal(ctx.store.tasks.value.find(t => t.id === newer.id).title, 'New task')
    assert.equal(notifications.pendingUndos.value.length, 0)
    assert.equal(JSON.parse(ctx.data.get(key)).length, 3)
    notifications.dismiss()
  } finally { await ctx.close() }
})

test('Clear All undo expires on its original deadline despite later toasts', async (t) => {
  const ctx = await setup('[]')
  try {
    const { useTaskActions } = await ctx.server.ssrLoadModule('/src/composables/useTaskActions.js')
    const { useToast } = await ctx.server.ssrLoadModule('/src/composables/useToast.js')
    const notifications = useToast()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    ctx.store.addTask({ title: 'Original' })
    useTaskActions().clearAll()
    const id = notifications.pendingUndos.value[0].id
    t.mock.timers.tick(4000)
    ctx.store.addTask({ title: 'New task' })
    notifications.show('Task added')
    t.mock.timers.tick(999)
    assert.equal(notifications.pendingUndos.value.length, 1)
    t.mock.timers.tick(1)
    assert.equal(notifications.pendingUndos.value.length, 0)
    notifications.runUndo(id)
    assert.deepEqual(ctx.store.tasks.value.map(task => task.title), ['New task'])
    notifications.dismiss()
  } finally {
    t.mock.timers.reset()
    await ctx.close()
  }
})
