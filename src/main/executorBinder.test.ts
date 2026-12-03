// 验证执行模式窗口绑定的标题匹配、五秒重试及手动启动后的取消。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultSettings } from '../shared/settings'
import type { TargetWindow } from '../shared/types'
import { ExecutorBinder } from './executorBinder'

const target: TargetWindow = {
  title: 'Work - WeChat', hwnd: '1', processName: 'WeChat', rect: { x: 0, y: 0, width: 100, height: 100 }
}
const settings = { ...defaultSettings().engine, mode: 'executor' as const, targetTitle: 'CHAT' }

test('自动模式不枚举，纯执行模式五秒后绑定首个匹配窗口', async () => {
  let lists = 0
  const started: TargetWindow[] = []
  const binder = new ExecutorBinder(async () => ++lists === 1 ? [] : [{ ...target, title: '其他' }, target],
    () => false, (w) => { started.push(w) })
  await binder.apply({ ...settings, mode: 'auto' })
  assert.equal(lists, 0)
  const binding = binder.apply(settings)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(lists, 1)
  await binding
  assert.equal(lists, 2)
  assert.deepEqual(started, [target])
})

test('枚举期间手动启动或切换模式会取消本次绑定', async () => {
  for (const manual of [true, false]) {
    let resolve!: (windows: TargetWindow[]) => void
    let running = false
    const binder = new ExecutorBinder(() => new Promise((done) => { resolve = done }), () => running, () => assert.fail())
    const binding = binder.apply(settings)
    if (manual) running = true
    else await binder.apply({ ...settings, mode: 'auto' })
    resolve([target])
    await binding
  }
})
