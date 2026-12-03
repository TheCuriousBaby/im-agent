// 验证任务队列的持久化范围、执行标记和终态记录的保留期限与数量。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { TaskStore } from './taskStore'

function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'im-agent-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('仅恢复远程和 API 队列，开始任务时原子替换为执行标记', (t) => {
  const dir = directory(t)
  const store = new TaskStore(dir)
  for (const source of ['local-scheduler', 'local-api', 'remote-ws']) {
    store.enqueue({ id: source, source, createdAt: 0, actions: [], target: { name: 'A', chatType: 'single' } })
  }
  const fresh = new TaskStore(dir)
  assert.deepEqual(fresh.queued.map((task) => task.id), ['local-api', 'remote-ws'])
  fresh.begin()
  const started = new TaskStore(dir)
  assert.deepEqual(started.running, { id: 'local-api', source: 'local-api' })
  assert.deepEqual(started.queued.map((task) => task.id), ['remote-ws'])
  started.record({ taskId: 'local-api', status: 'cancelled', finishedAt: Date.now() })
  assert.equal(new TaskStore(dir).running, null)
})

test('按完成时间保留最新的 5000 条，跨过七天后淘汰', (t) => {
  const dir = directory(t)
  let now = 10000
  const records = Array.from({ length: 5000 }, (_, i) => ({
    id: String(i), status: 'succeeded', finishedAt: i, delivery: 'confirmed'
  })).reverse()
  writeFileSync(join(dir, 'task-state.json'), JSON.stringify(records))
  const store = new TaskStore(dir, () => now)
  store.record({ taskId: 'new', status: 'failed', error: '失败', finishedAt: now })
  assert.equal(store.lookup('0'), undefined)
  assert.equal(store.lookup('1')?.delivery, 'confirmed')
  now += 7 * 86400000
  assert.equal(store.lookup('new')?.error, '失败')
  now++
  assert.equal(store.lookup('new'), undefined)
  assert.equal(new TaskStore(dir, () => now).lookup('1'), undefined)
})
