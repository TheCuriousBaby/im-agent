// 验证粘贴文件的操作顺序和剪贴板文本恢复。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { InputBackend } from './inputBackend'
import { InputController } from './inputController'

test('文件写入后执行 before 和 Ctrl+V，失败或取消时仍恢复原文本', async () => {
  for (const outcome of ['成功', '取消', '剪贴板失败']) {
    const calls: string[] = []
    const abort = new AbortController()
    const backend = {
      keyTap: async (key: string, mods: string[]) => { calls.push([...mods, key].join('+')) }
    } as InputBackend
    const input = new InputController(backend, {
      readText: () => '原文本',
      writeText: (text) => { calls.push(text) },
      writeImageFromPath: () => assert.fail(),
      writeFileFromPath: async (path) => {
        calls.push(path)
        if (outcome === '剪贴板失败') throw new Error(outcome)
      }
    }, () => false)
    const send = () => input.pasteFile('a [1].txt', abort.signal, async () => {
      calls.push('before')
      if (outcome === '取消') abort.abort()
    })
    if (outcome === '成功') await send()
    else await assert.rejects(send, /中断|剪贴板失败/)
    const expected = ['a [1].txt']
    if (outcome !== '剪贴板失败') expected.push('before')
    if (outcome === '成功') expected.push('control+v')
    assert.deepEqual(calls, [...expected, '原文本'])
  }
})
