// 验证任务动作允许的来源、组合和文件名。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TaskActionSchema } from './taskSource'

test('图片与文件各选一个来源，支持原路径和本机 HTTP 服务', () => {
  for (const type of ['image', 'file']) {
    for (const source of [{ path: 'D:/a.png' }, { url: 'http://localhost/a' }, { data: '' }]) {
      const action = { type, ...source }
      assert.deepEqual(TaskActionSchema.parse(action), action)
    }
    for (const source of [{}, { data: '', path: 'a' }, { url: 'file:///a' }, { url: 'https://a/b', data: 'YQ==' }]) {
      assert.equal(TaskActionSchema.safeParse({ type, ...source }).success, false)
    }
  }
  const action = { type: 'file', data: 'YQ==', name: '报告.txt' }
  assert.deepEqual(TaskActionSchema.parse(action), action)
})
