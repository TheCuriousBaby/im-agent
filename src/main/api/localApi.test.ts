// 验证本机 API 的任务入队响应与终态回放。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { test } from 'node:test'
import type { TaskReport } from '../../shared/types'
import { LocalApi, type LocalApiEngine } from './localApi'

test('POST /tasks 首次返回任务 ID，终态重提返回含送达明细的报告', async (t) => {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  let saved: TaskReport | undefined
  const api = new LocalApi({} as LocalApiEngine, (task) => {
    assert.equal(task.source, 'local-api')
    return saved
  })
  api.apply({ enabled: true, port: address.port, token: 'test' })
  t.after(() => api.stop())
  const post = () => fetch(`http://127.0.0.1:${address.port}/tasks`, {
    method: 'POST', headers: { Authorization: 'Bearer test' },
    body: JSON.stringify({ id: 'a', target: { name: 'Bob' }, actions: [{ type: 'file', data: 'YWJj' }] })
  })
  const queued = await post()
  assert.equal(queued.status, 202)
  assert.deepEqual(await queued.json(), { id: 'a' })
  saved = { taskId: 'a', status: 'succeeded', finishedAt: 10, delivery: 'confirmed',
    actionResults: [{ index: 0, delivery: 'confirmed' }] }
  const terminal = await post()
  assert.equal(terminal.status, 200)
  assert.deepEqual(await terminal.json(), { id: 'a', report: saved })
})
