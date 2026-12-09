const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const { test } = require('node:test')
const { parse, compileScript } = require('@vue/compiler-sfc')
const ts = require('typescript')
const vue = require('vue')

function view(tasks, state) {
  const { descriptor } = parse(readFileSync(resolve(__dirname, '../src/renderer/views/DownloadsView.vue'), 'utf8'))
  const code = ts.transpileModule(compileScript(descriptor, { id: 'downloads-test' }).content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const loaded = { exports: {} }
  new Function('require', 'exports', code)(id => {
    if (id === 'vue') return { ...vue, onMounted() {}, onUnmounted() {} }
    if (id === 'vue-router') return { useRouter: () => ({ push() {} }) }
    if (id === '../api') return { api: { download: { list: async () => structuredClone(tasks), getQueueState: async () => state } } }
    if (id === 'element-plus') return { ElMessage: { error() {} } }
    if (id === '@element-plus/icons-vue') return {}
    throw new Error(id)
  }, loaded.exports)
  return loaded.exports.default.setup({}, { expose() {} })
}

const failures = [
  { id: 'waiting', title: '最新创建的等待任务', status: 'pending' },
  { id: 'recent', title: '同名资源', url: 'recent-url', status: 'failed', finishedAt: 20, error: '权限不足' },
  { id: 'cause', title: '同名资源', url: 'cause-url', status: 'failed', finishedAt: 10, error: '铜币确认失败' }
]

test('failure navigation targets the pause task by ID instead of creation time or title', async () => {
  const v = view(failures, { paused: true, pauseKind: 'task-failure', pauseTask: failures[2] })
  let scrolled = false
  let focused = false
  v.setTaskElement('cause', { scrollIntoView() { scrolled = true }, focus() { focused = true } })
  await v.showFailedTasks()
  assert.equal(v.filterStatus.value, 'failed')
  assert.deepEqual(v.filteredTasks.value.map(x => x.id), ['recent', 'cause'])
  assert.equal(v.pauseTaskInfo.value.url, 'cause-url')
  assert.equal(v.focusedTaskId.value, 'cause')
  assert.ok(scrolled && focused)
})

test('old running main process resolves its pause message to the matching failed task', async () => {
  const v = view(failures, { paused: true, pauseKind: 'task-failure', pauseReason: '任务"同名资源"失败：铜币确认失败' })
  await v.showFailedTasks()
  assert.equal(v.pauseTaskInfo.value.id, 'cause')
  assert.equal(v.focusedTaskId.value, 'cause')
})

test('a removed failure cause stops displaying its snapshot and can show remaining failures', async () => {
  const v = view(failures.slice(0, 2), { paused: true, pauseKind: 'task-failure', pauseTask: failures[2] })
  await v.showFailedTasks()
  assert.equal(v.pauseTaskInfo.value, undefined)
  assert.equal(v.pauseAlertTitle.value, '下载队列已暂停')
  assert.match(v.displayedPauseReason.value, /失败任务已移除/)
  assert.equal(v.focusedTaskId.value, 'recent')
})

test('an empty queue hides stale failure state from an older main process', async () => {
  const v = view([], { paused: true, pauseKind: 'task-failure', pauseTask: failures[2], pauseReason: '旧错误' })
  await v.loadTasks()
  assert.equal(v.showPauseAlert.value, false)
  assert.equal(v.pauseTaskInfo.value, undefined)
})

test('deleting a failure updates the alert immediately after list refresh without restarting', async () => {
  const list = [structuredClone(failures[2])]
  const v = view(list, { paused: true, pauseKind: 'task-failure', pauseTask: failures[2] })
  await v.loadTasks()
  assert.equal(v.showPauseAlert.value, true)
  list.splice(0)
  await v.loadTasks()
  assert.equal(v.showPauseAlert.value, false)
})
