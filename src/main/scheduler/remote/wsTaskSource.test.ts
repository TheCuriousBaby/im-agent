// 验证 WebSocket 客户端的离线缓冲、认证顺序与送达回报帧。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TaskReport } from '../../../shared/types'
import { WsTaskSource } from './wsTaskSource'

class Socket extends EventTarget {
  static OPEN = 1
  static latest: Socket
  readyState = 0
  sent: object[] = []
  constructor() {
    super()
    Socket.latest = this
  }
  open(): void {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  close(): void {
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  }
  send(frame: string): void { this.sent.push(JSON.parse(frame)) }
}

test('重连后先发 auth，再按序发送最近 200 条回报，随后实时回传', (t) => {
  const original = globalThis.WebSocket
  globalThis.WebSocket = Socket as unknown as typeof WebSocket
  t.after(() => { globalThis.WebSocket = original })
  const source = new WsTaskSource(() => ({ url: 'ws://localhost', token: 'test' }))
  const sink = { submit: () => {} }
  source.start(sink)
  Socket.latest.open()
  source.stop()
  const report = (i: number): TaskReport => ({
    taskId: String(i), status: 'succeeded', finishedAt: i, delivery: 'unconfirmed',
    actionResults: [{ index: 0, delivery: 'unconfirmed' }]
  })
  for (let i = 0; i < 201; i++) source.report(report(i))
  source.start(sink)
  source.report(report(201))
  assert.deepEqual(Socket.latest.sent, [])
  Socket.latest.open()
  source.report(report(202))
  assert.deepEqual(Socket.latest.sent, [
    { type: 'auth', token: 'test' },
    ...Array.from({ length: 201 }, (_, i) => ({ type: 'report', report: report(i + 2) }))
  ])
  source.stop()
})
