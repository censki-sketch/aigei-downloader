const assert = require('node:assert/strict')
const { test } = require('node:test')
const loadMain = require('./load-main.cjs')

function harness(initial = [], result = { success: true, authorizationState: 'authorized', coinsSpent: 25 }) {
  const tasks = new Map(initial.map(task => [task.id, structuredClone(task)]))
  const history = []
  const checkpoints = []
  let calls = 0
  let inspections = 0
  const { downloadQueue: queue } = loadMain('queue', {
    electron: { BrowserWindow: { getAllWindows: () => [] } },
    './db.js': {
      saveTask(task) { tasks.set(task.id, structuredClone(task)); checkpoints.push(structuredClone(task)) },
      getTask: id => tasks.has(id) ? structuredClone(tasks.get(id)) : undefined,
      getAllTasks: () => [...tasks.values()].map(task => structuredClone(task)),
      deleteTask: id => tasks.delete(id),
      getAllSettings: () => ({ downloadDir: 'test-root' }),
      addHistory: entry => history.push(entry)
    },
    './downloader.js': {
      getDefaultSaveDir: () => 'test-root',
      async downloadItem(input, path, progress, authorization) {
        calls++
        const response = typeof result === 'function' ? await result(input, calls) : result
        authorization({ authorizationState: 'pending' })
        if (response.authorizationState === 'authorized') authorization({ authorizationState: 'authorized', coinsSpent: 25 })
        return response
      }
    },
    './classifier.js': { resolveCategoryPath: () => [], getArchivePath: () => 'test-root/file.zip' },
    './archive.js': { inspectArchive() { inspections++; return { fileCount: 1 } } },
    './scraper.js': { isAigeiAccessBlockedError: error => /风控/.test(error.message) }
  })
  queue.setRequestDelay(0)
  return { queue, tasks, history, checkpoints, get calls() { return calls }, get inspections() { return inspections } }
}

const input = { itemId: '83347402', title: 'Spaceship', url: 'https://www.aigei.com/item/test.html', operationMode: 'unlock' }
async function finished(app, id) {
  for (let i = 0; i < 50; i++) {
    if (['completed', 'failed'].includes(app.tasks.get(id)?.status)) return app.tasks.get(id)
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error('Task did not settle')
}

test('unlock persists its mode, charge checkpoints, and history without archive work', async () => {
  const app = harness()
  const task = await finished(app, app.queue.add(input))
  assert.equal(task.status, 'completed')
  assert.equal(task.operationMode, 'unlock')
  assert.equal(task.savePath, '')
  assert.equal(task.totalBytes, 0)
  assert.equal(task.coinsSpent, 25)
  assert.equal(app.inspections, 0)
  assert.equal(app.history[0].operationMode, 'unlock')
  assert.equal(app.history[0].filePath, '')
  assert.ok(app.checkpoints.some(x => x.authorizationState === 'pending'))
})

for (const authorizationState of ['unknown', 'authorized']) {
  test(authorizationState + ' failures cannot retry even if marked retryable or labeled anti-bot', async () => {
    const app = harness([], { success: false, authorizationState, retryable: true, error: '风控' })
    const id = app.queue.add(input)
    const task = await finished(app, id)
    assert.equal(task.status, 'failed')
    assert.equal(app.calls, 1)
    assert.throws(() => app.queue.retry(id), /检查消费记录/)
    assert.equal(app.queue.getState().pendingCount, 0)
  })
}

for (const authorizationState of ['pending', 'waiting', 'authorized']) {
  test('restart blocks a previous in-flight ' + authorizationState + ' task', () => {
    const app = harness([{ id: 'old', status: 'downloading', authorizationState, operationMode: 'unlock' }])
    app.queue.rehydrateFromDb()
    assert.equal(app.tasks.get('old').status, 'failed')
    assert.equal(app.queue.getState().pendingCount, 0)
    assert.equal(app.calls, 0)
    assert.throws(() => app.queue.retry('old'), /检查消费记录/)
  })
}

test('a rejected authorization can be retried and keeps its original mode', async () => {
  const app = harness([{ ...input, id: 'old', status: 'failed', authorizationState: 'rejected' }])
  app.queue.retry('old')
  const task = await finished(app, 'old')
  assert.equal(task.operationMode, 'unlock')
  assert.equal(app.history[0].filePath, '')
})

test('clear removes pending, failed, and completed records from disk and memory while preserving running work', () => {
  const app = harness([
    { id: 'failed', status: 'failed' },
    { id: 'completed', status: 'completed' },
    { id: 'running', status: 'downloading' }
  ])
  app.queue.pause()
  app.queue.add(input)
  app.queue.add(input)
  assert.equal(app.queue.getState().pendingCount, 2)
  assert.equal(app.queue.clearInactive(), 4)
  assert.equal(app.queue.getState().pendingCount, 0)
  assert.deepEqual([...app.tasks.keys()], ['running'])
  app.queue.resume()
  assert.equal(app.calls, 0)
  assert.equal(app.queue.clearInactive(), 0)
})

test('clear removes an obsolete task-failure pause when the queue is empty', () => {
  const app = harness([{ id: 'failed', status: 'failed' }])
  app.queue.pause('任务失败', true, 'task-failure')
  assert.equal(app.queue.clearInactive(), 1)
  assert.equal(app.queue.getState().paused, false)
  assert.equal(app.queue.getState().pauseReason, undefined)
})

test('clear preserves safety pauses and history', async () => {
  const app = harness()
  await finished(app, app.queue.add(input))
  app.queue.pause('请完成验证', true, 'anti-bot')
  assert.equal(app.queue.clearInactive(), 1)
  assert.equal(app.queue.getState().paused, true)
  assert.equal(app.queue.getState().pauseKind, 'anti-bot')
  assert.equal(app.history.length, 1)
})

test('legacy explicit failure pause identifies the task and clears its context on resume', async () => {
  const app = harness([], { success: false, authorizationState: 'rejected', retryable: false, error: '网站拒绝下载' })
  const id = app.queue.add(input)
  await finished(app, id)
  assert.equal(app.queue.getState().paused, false)
  app.queue.pause('旧版任务失败暂停', true, 'task-failure', app.tasks.get(id))
  assert.deepEqual(app.queue.getState().pauseTask, {
    id, title: input.title, url: input.url, error: '网站拒绝下载'
  })
  app.queue.resume()
  assert.equal(app.queue.getState().pauseTask, undefined)
})

for (const authorizationState of ['rejected', 'unknown', 'authorized']) {
  test(authorizationState + ' failure does not block the next resource or repeat the failed charge', async () => {
    const app = harness([], async (_input, call) => call === 1
      ? { success: false, authorizationState, retryable: false, error: '资源处理失败' }
      : { success: true, authorizationState: 'authorized', coinsSpent: 0 })
    app.queue.setMaxConcurrent(1)
    app.queue.pause()
    const [first, second, third] = app.queue.addBatch([input, { ...input, title: 'Second' }, { ...input, title: 'Third' }])
    app.queue.resume()
    assert.equal((await finished(app, first)).status, 'failed')
    assert.equal((await finished(app, second)).status, 'completed')
    assert.equal((await finished(app, third)).status, 'completed')
    assert.equal(app.calls, 3)
    assert.equal(app.queue.getState().paused, false)
    assert.equal(app.queue.getState().pauseTask, undefined)
    if (authorizationState !== 'rejected') assert.throws(() => app.queue.retry(first), /检查消费记录/)
    assert.equal(app.calls, 3)
  })
}

test('a task completing after manual pause does not resume pending work', async () => {
  let complete
  const app = harness([], () => new Promise(resolve => { complete = resolve }))
  app.queue.setMaxConcurrent(1)
  const first = app.queue.add(input)
  app.queue.pause()
  app.queue.add({ ...input, title: 'Second' })
  complete({ success: false, authorizationState: 'rejected', retryable: false, error: '资源处理失败' })
  await finished(app, first)
  assert.equal(app.queue.getState().paused, true)
  assert.equal(app.queue.getState().pauseKind, 'manual')
  assert.equal(app.queue.getState().pendingCount, 1)
  assert.equal(app.calls, 1)
})

test('deleting the last failed task clears the failure alert and pause state', async () => {
  const app = harness([], { success: false, authorizationState: 'rejected', retryable: false, error: '无下载格式' })
  const id = app.queue.add(input)
  await finished(app, id)
  app.queue.remove(id)
  const state = app.queue.getState()
  assert.equal(state.paused, false)
  assert.equal(state.pauseTask, undefined)
  assert.equal(state.pauseReason, undefined)
  assert.equal(state.pauseKind, undefined)
  assert.equal(state.automaticallyPaused, false)
})

test('deleting the failure cause preserves the pause for pending work without stale task details', () => {
  const cause = { ...input, id: 'cause', status: 'failed', error: '无下载格式' }
  const app = harness([cause])
  app.queue.pause('失败', true, 'task-failure', cause)
  // Add pending work under a manual pause, then restore the failure context.
  app.queue.pause()
  app.queue.add(input)
  app.queue.pause('失败', true, 'task-failure', cause)
  app.queue.remove('cause')
  const state = app.queue.getState()
  assert.equal(state.paused, true)
  assert.equal(state.pauseKind, 'manual')
  assert.equal(state.automaticallyPaused, false)
  assert.equal(state.pauseTask, undefined)
  assert.match(state.pauseReason, /失败任务已移除/)
  assert.equal(state.pendingCount, 1)
  assert.equal(app.calls, 0)
  app.queue.remove([...app.tasks.keys()][0])
  assert.equal(app.queue.getState().paused, false)
  assert.equal(app.queue.getState().pauseReason, undefined)
})

test('removing another task leaves the actual failure cause visible', () => {
  const cause = { ...input, id: 'cause', status: 'failed', error: '无下载格式' }
  const app = harness([cause, { id: 'other', status: 'completed' }])
  app.queue.pause('失败', true, 'task-failure', cause)
  app.queue.remove('other')
  assert.equal(app.queue.getState().pauseTask.id, 'cause')
  assert.equal(app.queue.getState().pauseKind, 'task-failure')
})

for (const kind of ['manual', 'anti-bot', 'hourly-limit']) {
  test('removing all tasks preserves ' + kind + ' pause', () => {
    const app = harness([{ id: 'failed', status: 'failed' }])
    app.queue.pause('原暂停原因', true, kind)
    app.queue.remove('failed')
    assert.equal(app.queue.getState().paused, true)
    assert.equal(app.queue.getState().pauseKind, kind)
    assert.equal(app.queue.getState().pauseReason, '原暂停原因')
  })
}
