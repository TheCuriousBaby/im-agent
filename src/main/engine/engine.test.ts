// engine 的集成测试：用假的截图、视觉、回复、键鼠与窗口驱动状态机，覆盖回复、确认、任务发送与失败。
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsSchema, type Settings } from '../../shared/settings'
import type {
  EngineStatus,
  NormBox,
  Observation,
  ObservedMessage,
  TargetWindow,
  TaskMessage,
  TaskReport
} from '../../shared/types'
import type { ReplyDecision, ReplyInput } from '../brain/replyBrain'
import type { CapturedFrame } from '../capture/screenshot'
import type { InputBackend } from '../executor/inputBackend'
import { InputController } from '../executor/inputController'
import { THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH } from '../capture/frameDiff'
import { actionDelivery, Engine } from './engine'
import { logger } from '../logger'
import type { ObserveOptions } from '../vision/vlmVision'
import { TaskStore } from '../scheduler/taskStore'
import { TaskFiles } from '../executor/taskFiles'

const dirs: string[] = []
function userData(): string {
  const dir = mkdtempSync(join(tmpdir(), 'im-agent-engine-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const TARGET: TargetWindow = {
  hwnd: '1',
  title: '微信',
  processName: 'WeChat',
  rect: { x: 0, y: 0, width: 1000, height: 500 }
}

const box = (l: number, t: number, r: number, b: number): NormBox => [l, t, r, b]
const msg = (role: ObservedMessage['role'], text: string): ObservedMessage => ({ role, text, box: null })

function observation(title: string, messages: ObservedMessage[], extra: Partial<Observation> = {}): Observation {
  return {
    conversationTitle: title,
    isGroup: false,
    searchBar: box(50, 20, 300, 60),
    inputArea: box(400, 850, 950, 980),
    chatArea: box(300, 80, 990, 840),
    sessionList: box(0, 80, 290, 990),
    unreadDots: [],
    searchResults: [],
    messages,
    ...extra
  }
}

class FakeBackend implements InputBackend {
  calls: string[] = []
  onKeyTap?: (key: string) => void
  async moveTo(point: { x: number; y: number }): Promise<void> {
    this.calls.push(`move:${point.x},${point.y}`)
  }
  async click(): Promise<void> {
    this.calls.push('click')
  }
  async keyTap(key: string, modifiers: string[] = []): Promise<void> {
    this.calls.push(`key:${[...modifiers, key].join('+')}`)
    this.onKeyTap?.(key)
  }
  async typeString(): Promise<void> {}
  async scroll(): Promise<void> {}
  async mousePosition(): Promise<{ x: number; y: number }> {
    return { x: 0, y: 0 }
  }
  dispose(): void {}
}

interface Harness {
  engine: Engine
  backend: FakeBackend
  clipboardWrites: string[]
  reports: TaskReport[]
  statuses: EngineStatus[]
  decideCalls: number
  visionCalls: number
  captureCalls: number
  captureSides: number[]
  ingestCalls: number
  reportSources: string[]
  settings: Settings
}

// 与真实缩略图同尺寸的 BGRA 位图：右下角区域按 flip 交替，保证整帧检测能看到变化；会话列表区域随 listVersion 变化
function makeThumbnail(flip: boolean, listVersion: number, chatVersion: number): Uint8Array {
  const data = new Uint8Array(THUMBNAIL_WIDTH * THUMBNAIL_HEIGHT * 4).fill(120)
  const paint = (x0: number, x1: number, y0: number, y1: number, value: number): void => {
    for (let y = y0; y < y1; y++) data.fill(value, (y * THUMBNAIL_WIDTH + x0) * 4, (y * THUMBNAIL_WIDTH + x1) * 4)
  }
  if (flip) paint(100, THUMBNAIL_WIDTH, 108, THUMBNAIL_HEIGHT, 0)
  if (listVersion % 2 === 1) paint(0, 56, 10, 110, 30)
  if (chatVersion % 2 === 1) paint(80, 140, 5, 55, 30)
  return data
}

function harness(
  observations: Observation[],
  options: {
    replyMode?: 'auto' | 'confirm'
    mode?: 'auto' | 'executor'
    dir?: string
    reply?: string
    skip?: boolean
    staticFrames?: boolean
    idleRefreshMs?: number
    failDecideTimes?: number
    failVisionTimes?: number
    listState?: { version: number }
    chatState?: { version: number }
    getForeground?: () => TargetWindow | null
    sendKeys?: Settings['input']['sendKeys']
    decideFn?: (input: ReplyInput) => ReplyDecision
    visionFn?: (call: ObserveOptions, index: number) => Observation
  } = {}
): Harness {
  const settings: Settings = SettingsSchema.parse({})
  settings.engine.pollIntervalMs = 5
  settings.engine.afterReplyPollMs = 5
  settings.engine.replyMode = options.replyMode ?? 'confirm'
  settings.engine.mode = options.mode ?? 'auto'
  settings.engine.idleRefreshMs = options.idleRefreshMs ?? 0
  settings.input.humanize = false
  settings.input.sendKeys = options.sendKeys ?? 'enter'

  const backend = new FakeBackend()
  const clipboardWrites: string[] = []
  const input = new InputController(
    backend,
    {
      readText: () => '',
      writeText: (text) => clipboardWrites.push(text),
      writeImageFromPath: (path) => clipboardWrites.push('image:' + path),
      writeFileFromPath: async (path) => { clipboardWrites.push('file:' + path) }
    },
    () => false
  )

  const state: Harness = {
    engine: undefined as unknown as Engine,
    backend,
    clipboardWrites,
    reports: [],
    statuses: [],
    decideCalls: 0,
    visionCalls: 0,
    captureCalls: 0,
    captureSides: [],
    ingestCalls: 0,
    reportSources: [],
    settings
  }

  let frameNo = 0
  const capture = async (_target: TargetWindow, maxImageSide: number): Promise<CapturedFrame> => {
    state.captureCalls++
    state.captureSides.push(maxImageSide)
    frameNo++
    return {
      frame: {
        imageBase64: 'x',
        mime: 'image/jpeg',
        width: 1000,
        height: 500,
        screenRect: { ...TARGET.rect },
        takenAt: 0
      },
      thumbnail: makeThumbnail(!options.staticFrames && frameNo % 2 === 0, options.listState?.version ?? 0, options.chatState?.version ?? 0)
    }
  }

  const dir = options.dir ?? userData()
  state.engine = new Engine({
    store: new TaskStore(dir),
    files: new TaskFiles(dir),
    settings: () => settings,
    capture,
    windows: {
      getInfo: async () => TARGET,
      focus: async () => true,
      getForeground: async () => options.getForeground ? options.getForeground() : TARGET
    },
    vision: {
      observe: async (_frame, observeOptions) => {
        const callIndex = state.visionCalls
        state.visionCalls++
        if (callIndex < (options.failVisionTimes ?? 0)) throw new Error('模型输出无法解析')
        if (options.visionFn) {
          return options.visionFn(observeOptions ?? {}, callIndex)
        }
        return observations[Math.min(callIndex, observations.length - 1)]
      }
    },
    brain: {
      decide: async (input) => {
        state.decideCalls++
        if (state.decideCalls <= (options.failDecideTimes ?? 0)) throw new Error('模型输出无法解析')
        if (options.decideFn) return options.decideFn(input)
        if (options.skip) return { action: 'skip', text: '', reason: '群聊闲聊' }
        return { action: 'reply', text: options.reply ?? '收到，稍后回复你', reason: '' }
      }
    },
    input,
    profiles: { find: () => null },
    extractor: { ingest: () => { state.ingestCalls++ } },
    reportTask: (report, source) => {
      state.reports.push(report)
      state.reportSources.push(source)
    },
    onStatus: (status) => state.statuses.push(status),
    errorBackoffMs: 5
  })
  return state
}

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const task = (name: string, texts: string[]): TaskMessage => ({
  id: 'task-1',
  source: 'test',
  target: { name, chatType: 'single' },
  actions: texts.map((text) => ({ type: 'text' as const, text })),
  createdAt: 0
})

test('执行模式空闲时不采集画面、回复或抽取画像', async (t) => {
  const h = harness([], { mode: 'executor' })
  h.engine.start(TARGET)
  t.after(() => { h.engine.stop() })
  await new Promise((resolve) => setTimeout(resolve, 45))
  assert.deepEqual([h.captureCalls, h.visionCalls, h.decideCalls, h.ingestCalls], [0, 0, 0, 0])
})

test('识别期间切换纯执行模式后结束自动回复周期', async (t) => {
  const h = harness([], {
    visionFn: (_call, index) => {
      if (index === 1) {
        h.settings.engine.mode = 'executor'
        h.engine.applyMode()
      }
      return observation('Bob', [msg('peer', String(index))])
    }
  })
  h.engine.start(TARGET)
  t.after(() => { h.engine.stop() })
  await waitFor(() => h.visionCalls >= 2)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual([h.visionCalls, h.decideCalls, h.ingestCalls], [2, 0, 0])
})

test('执行模式依序发送三种动作，最后统一确认并向重复提交方回放终态', async (t) => {
  const dir = userData()
  const messages = [msg('self', '旧消息'), msg('self', '通 知：ＡＢＣ'), msg('peer', '收到'),
    msg('self', '[图片]'), msg('self', '[文件]'), msg('system', '12:00')]
  const sendsAtObservation: number[] = []
  const h = harness([], { mode: 'executor', dir, visionFn: (options, index) => {
    assert.equal(options.lean, true)
    sendsAtObservation.push(h.backend.calls.filter((key) => key === 'key:enter').length)
    return observation('Bob', index === 0 ? [] : messages)
  } })
  t.after(() => { h.engine.stop() })
  const original = task('Bob', ['abc'])
  original.source = 'remote-ws'
  original.actions.push({ type: 'image', data: 'YQ==' }, { type: 'file', data: 'Yg==', name: '文档.txt' })
  h.engine.submitTask(original)
  const duplicate = { ...original, source: 'local-api' }
  h.engine.submitTask(duplicate)
  h.engine.start(TARGET)
  await waitFor(() => h.reports.some((r) => r.status === 'running'))
  h.engine.submitTask(duplicate)
  await waitFor(() => h.reports.some((r) => r.status === 'succeeded'), 6500)
  const completed = h.reports.at(-1)!
  assert.deepEqual(completed.actionResults, [
    { index: 0, delivery: 'confirmed' }, { index: 1, delivery: 'confirmed' }, { index: 2, delivery: 'confirmed' }
  ])
  assert.equal(completed.delivery, 'confirmed')
  assert.deepEqual(sendsAtObservation, [0, 3])
  assert.deepEqual(h.clipboardWrites.filter(Boolean), [
    'abc', 'image:' + join(dir, 'task-files', original.id, 'image.png'),
    'file:' + join(dir, 'task-files', original.id, '文档.txt')
  ])
  assert.equal(existsSync(join(dir, 'task-files', original.id)), false)
  assert.deepEqual(h.engine.submitTask(duplicate), completed)
  assert.deepEqual(h.reportSources, ['remote-ws', 'remote-ws', 'remote-ws', 'local-api'])
  assert.equal(h.backend.calls.filter((key) => key === 'key:enter').length, 3)
})

test('重启恢复排队任务并回报中断任务，执行后可再次读取原终态', async (t) => {
  const dir = userData()
  const interrupted = { ...task('Bob', ['旧任务']), source: 'remote-ws' }
  const queued = { ...task('Bob', ['新任务']), id: 'next', source: 'local-api' }
  const store = new TaskStore(dir)
  store.enqueue(interrupted)
  store.enqueue(queued)
  store.begin()
  const partial = await new TaskFiles(dir).resolve(interrupted.id, { type: 'file', data: 'YQ==' }, new AbortController().signal)
  const h = harness([observation('Bob', []), observation('Bob', [msg('self', '新任务')])], { dir, mode: 'executor' })
  h.engine.restoreTasks()
  assert.equal(existsSync(partial), false)
  assert.deepEqual(h.reports.map((r) => [r.taskId, r.status]), [[interrupted.id, 'failed'], ['next', 'queued']])
  assert.equal(h.reports[0].error, '进程中断，发送状态未知，未自动重发')
  assert.deepEqual(h.reportSources, ['remote-ws', 'local-api'])
  h.engine.start(TARGET)
  t.after(() => { h.engine.stop() })
  await waitFor(() => h.reports.at(-1)?.status === 'succeeded')
  assert.equal(h.reports.at(-1)?.delivery, 'confirmed')
  assert.deepEqual(h.clipboardWrites.filter(Boolean), ['新任务'])
  const restarted = harness([], { dir })
  restarted.engine.restoreTasks()
  assert.equal(restarted.reports.length, 0)
  assert.deepEqual(restarted.engine.submitTask(queued), h.reports.at(-1))
  assert.deepEqual(restarted.engine.submitTask(interrupted), h.reports[0])
})

test('群聊任务中缺少对应己方消息的动作记为未确认', async (t) => {
  const h = harness([
    observation('项目群', [], { isGroup: true }),
    observation('项目群', [msg('self', '附件'), msg('peer', '收件确认')], { isGroup: true })
  ], { mode: 'executor' })
  const job = task('项目群', ['收件确认'])
  job.target.chatType = 'group'
  job.actions.unshift({ type: 'file', data: 'YQ==' })
  h.engine.submitTask(job)
  h.engine.start(TARGET)
  t.after(() => { h.engine.stop() })
  await waitFor(() => h.reports.at(-1)?.status === 'succeeded')
  assert.deepEqual(h.reports.at(-1)?.actionResults, [
    { index: 0, delivery: 'confirmed' }, { index: 1, delivery: 'unconfirmed' }
  ])
  assert.equal(h.reports.at(-1)?.delivery, 'unconfirmed')
  assert.equal(h.backend.calls.filter((k) => k === 'key:enter').length, 2)
})

test('文字送达按归一化后的双向包含匹配，附件按对应己方消息确认', () => {
  const text = { type: 'text', text: 'Ａ b C' } as const
  for (const observed of [' abc ', 'A B', '【abc】']) {
    assert.equal(actionDelivery(text, msg('self', observed)), 'confirmed')
  }
  for (const observed of [msg('self', '其他'), msg('self', ' '), msg('peer', 'abc'), undefined]) {
    assert.equal(actionDelivery(text, observed), 'unconfirmed')
  }
  for (const type of ['file', 'image'] as const) {
    assert.equal(actionDelivery({ type }, msg('self', '')), 'confirmed')
    assert.equal(actionDelivery({ type }, undefined), 'unconfirmed')
  }
})

test('最终识别失败时整批记为未确认，只记一条警告', async (t) => {
  const warn = t.mock.method(logger, 'warn')
  const h = harness([], { mode: 'executor', visionFn: (_options, index) => {
    if (index > 0) throw new Error('识别失败')
    return observation('Bob', [])
  } })
  h.engine.submitTask(task('Bob', ['一', '二']))
  h.engine.start(TARGET)
  t.after(() => { h.engine.stop() })
  await h.engine.taskCompletion
  const report = h.reports.at(-1)
  assert.equal(report?.status, 'succeeded')
  assert.equal(report.delivery, 'unconfirmed')
  assert.deepEqual(report.actionResults, [{ index: 0, delivery: 'unconfirmed' }, { index: 1, delivery: 'unconfirmed' }])
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [['任务 task-1 送达未确认：识别失败']])
})

test('最终识别被中断时任务回报取消', async (t) => {
  const h = harness([], { mode: 'executor', visionFn: (_options, index) => {
    if (index === 1) h.engine.pause()
    return observation('Bob', [msg('self', '已发')])
  } })
  h.engine.submitTask(task('Bob', ['已发']))
  h.engine.start(TARGET)
  t.after(() => { h.engine.stop() })
  await h.engine.taskCompletion
  assert.equal(h.reports.at(-1)?.status, 'cancelled')
})

test('附件发送失败或被停止后清理临时文件并保存终态', async (t) => {
  for (const status of ['failed', 'cancelled'] as const) {
    await t.test(status, async (sub) => {
      const dir = userData()
      const h = harness([observation('Bob', [])], { mode: 'executor', dir })
      const job = task('Bob', [])
      job.actions.push({ type: 'file', name: 'a.txt', data: 'YQ==' })
      h.backend.onKeyTap = (key) => {
        if (key !== 'v') return
        assert.ok(existsSync(join(dir, 'task-files', job.id, 'a.txt')))
        if (status === 'cancelled') h.engine.stop()
        else throw new Error('粘贴失败')
      }
      h.engine.submitTask(job)
      h.engine.start(TARGET)
      sub.after(() => { h.engine.stop() })
      assert.ok(h.engine.taskCompletion)
      await h.engine.taskCompletion
      assert.equal(h.engine.taskCompletion, undefined)
      assert.equal(h.reports.at(-1)?.status, status)
      assert.equal(existsSync(join(dir, 'task-files', job.id)), false)
      assert.deepEqual(new TaskStore(dir).lookup(job.id), h.reports.at(-1))
      assert.equal(h.backend.calls.includes('key:enter'), false)
      assert.equal(h.reports.at(-1)?.error, status === 'failed' ? '粘贴失败' : '被暂停或停止中断')
    })
  }
})

test('启动时已有的消息视为基线，不会回复', async () => {
  const h = harness([observation('Alice', [msg('peer', '你好')])])
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 4)
  h.engine.stop()
  assert.equal(h.decideCalls, 0)
  assert.equal(h.backend.calls.length, 0)
})

test('确认模式：新消息生成待确认回复，用户确认后才发送', async () => {
  const h = harness(
    [
      observation('Alice', [msg('peer', '你好')]),
      observation('Alice', [msg('peer', '你好'), msg('peer', '在吗？')])
    ],
    { replyMode: 'confirm', reply: '在的' }
  )
  h.engine.start(TARGET)
  await waitFor(() => h.engine.status().pendingReply !== null)
  const pending = h.engine.status().pendingReply
  assert.equal(pending?.contact, 'Alice')
  assert.equal(pending?.text, '在的')
  assert.equal(h.backend.calls.length, 0)

  h.engine.confirmReply(pending?.id ?? '', '好的，我看一下')
  await waitFor(() => h.backend.calls.includes('key:enter'))
  assert.equal(h.engine.status().pendingReply, null)
  h.engine.stop()
  assert.ok(h.clipboardWrites.includes('好的，我看一下'))
  assert.ok(h.backend.calls.includes('key:control+v'))
})

test('自动模式：新消息直接点击输入框、粘贴并发送', async () => {
  const h = harness(
    [
      observation('Alice', [msg('peer', '你好')]),
      observation('Alice', [msg('peer', '你好'), msg('peer', '在吗？')])
    ],
    { replyMode: 'auto', reply: '在的' }
  )
  h.engine.start(TARGET)
  await waitFor(() => h.backend.calls.includes('key:enter'))
  h.engine.stop()
  assert.equal(h.decideCalls, 1)
  assert.ok(h.clipboardWrites.includes('在的'))
  assert.ok(h.backend.calls.includes('click'))
  const clickIndex = h.backend.calls.indexOf('click')
  assert.ok(h.backend.calls[clickIndex - 1].startsWith('move:'))
})

test('自动发送复核拒绝近似会话名、空标题、不同会话类型和新消息', async (t) => {
  const history = [msg('peer', '你好')]
  const request = [...history, msg('peer', '在吗')]
  const original = observation('项目群', request, { isGroup: true })
  const candidates: [string, Observation][] = [
    ['近似名称', { ...original, conversationTitle: '项目群测试' }],
    ['识别不到标题', { ...original, conversationTitle: '' }],
    ['会话类型不同', { ...original, isGroup: false }],
    ['消息已经更新', { ...original, messages: [...request, msg('peer', '还有一个问题')] }]
  ]
  for (const [name, current] of candidates) {
    await t.test(name, async (sub) => {
      const h = harness([observation('项目群', history, { isGroup: true }), original, current], {
        replyMode: 'auto', reply: '需要确认的答复'
      })
      sub.after(() => { h.engine.stop() })
      h.engine.start(TARGET)
      await waitFor(() => h.engine.status().pendingCount === 1)
      assert.equal(h.engine.status().pendingReply?.contact, '项目群')
      assert.equal(h.engine.status().pendingReply?.text, '需要确认的答复')
      assert.deepEqual(h.backend.calls, [])
      assert.deepEqual(h.clipboardWrites, [])
    })
  }
})

test('复核识图期间聊天画面变化，移动鼠标后也不会点击或粘贴', async (t) => {
  const chatState = { version: 0 }
  const history = [msg('peer', '你好')]
  const h = harness([], {
    chatState,
    replyMode: 'auto',
    visionFn: (_call, index) => {
      if (index === 2) chatState.version++
      return observation('Alice', index === 0 ? history : [...history, msg('peer', '在吗')])
    }
  })
  t.after(() => { h.engine.stop() })
  h.engine.start(TARGET)
  await waitFor(() => h.engine.status().pendingCount === 1)
  assert.equal(h.backend.calls.includes('click'), false)
  assert.deepEqual(h.clipboardWrites, [])
})

test('自动回复粘贴后聊天画面变化或焦点丢失，保留草稿但不按发送键', async (t) => {
  for (const kind of ['聊天画面变化', '焦点丢失']) {
    await t.test(kind, async (sub) => {
      const history = [msg('peer', '你好')]
      const chatState = { version: 0 }
      let foreground = TARGET
      const h = harness([observation('Alice', history), observation('Alice', [...history, msg('peer', '在吗')])], {
        chatState, getForeground: () => foreground, replyMode: 'auto'
      })
      h.backend.onKeyTap = (key) => {
        if (key !== 'v') return
        if (kind === '聊天画面变化') chatState.version++
        else foreground = { ...TARGET, hwnd: '2' }
      }
      sub.after(() => { h.engine.stop() })
      h.engine.start(TARGET)
      await waitFor(() => h.engine.status().pendingCount === 1)
      assert.ok(h.backend.calls.includes('key:control+v'))
      assert.equal(h.backend.calls.includes('key:enter'), false)
      assert.equal(h.engine.status().pendingReply?.contact, 'Alice')
    })
  }
})

test('自动回复兼容键序列中途失焦，不继续按其他键或生成补发草稿', async (t) => {
  const history = [msg('peer', '你好')]
  let foreground = TARGET
  const h = harness([observation('Alice', history), observation('Alice', [...history, msg('peer', '在吗')])], {
    getForeground: () => foreground, replyMode: 'auto', sendKeys: 'compat'
  })
  h.backend.onKeyTap = (key) => {
    if (key === 'enter') foreground = { ...TARGET, hwnd: '2' }
  }
  t.after(() => { h.engine.stop() })
  h.engine.start(TARGET)
  await waitFor(() => h.statuses.some((status) => status.lastError?.includes('发送结果不确定')))
  assert.equal(h.backend.calls.filter((call) => call === 'key:enter').length, 1)
  assert.equal(h.backend.calls.includes('key:control+enter'), false)
  assert.equal(h.backend.calls.includes('key:backspace'), false)
  assert.equal(h.engine.status().pendingCount, 0)
})

test('最后一条是自己发的消息时不回复', async () => {
  const h = harness([
    observation('Alice', [msg('peer', '你好')]),
    observation('Alice', [msg('peer', '你好'), msg('self', '你好呀')])
  ])
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 4)
  h.engine.stop()
  assert.equal(h.decideCalls, 0)
})

test('任务用 Enter 打开首项，核对标题后按配置发送，只做三次精简识别', async (t) => {
  const calls: ObserveOptions[] = []
  const h = harness([], { mode: 'executor', sendKeys: 'ctrl-enter', visionFn: (options, index) => {
    calls.push(options)
    return observation(index === 0 ? 'Alice' : 'Bob', index === 2 ? [msg('self', '你好，Bob')] : [])
  } })
  h.settings.vision.maxImageSide = 1440
  h.engine.submitTask(task('Bob', ['你好，Bob']))
  h.engine.start(TARGET)
  t.after(() => { h.engine.stop() })
  await h.engine.taskCompletion
  assert.deepEqual(
    h.reports.map((r) => r.status),
    ['queued', 'running', 'succeeded']
  )
  assert.equal(h.reports.at(-1)?.delivery, 'confirmed')
  assert.deepEqual(calls.map((call) => [call.lean, call.expectSearchResults]), Array(3).fill([true, undefined]))
  assert.deepEqual(h.captureSides, [960, 960, 960])
  assert.deepEqual(h.clipboardWrites.filter(Boolean), ['Bob', '你好，Bob'])
  assert.deepEqual(h.backend.calls.filter((call) => call.startsWith('key:')), [
    'key:control+a', 'key:backspace', 'key:control+v', 'key:enter', 'key:control+v', 'key:control+enter'
  ])
})

test('自动模式中的任务使用精简识别，当前标题匹配直接发送，结束后恢复完整识别', async (t) => {
  const calls: ObserveOptions[] = []
  const h = harness([], { visionFn: (options) => {
    calls.push(options)
    return observation('Bob', [msg('peer', '早')])
  } })
  h.settings.vision.maxImageSide = 800
  h.engine.submitTask(task('Bob', ['提醒一下']))
  h.engine.start(TARGET)
  t.after(() => { h.engine.stop() })
  await h.engine.taskCompletion
  assert.equal(h.reports.at(-1)?.status, 'succeeded')
  assert.deepEqual(h.captureSides, [800, 800])
  assert.deepEqual(h.clipboardWrites.filter(Boolean), ['提醒一下'])
  h.settings.vision.maxImageSide = 1600
  await waitFor(() => calls.length >= 3)
  assert.deepEqual(calls.slice(0, 3).map((call) => call.lean), [true, true, undefined])
  assert.equal(h.captureSides[2], 1600)
})

test('任务打开首项后标题不匹配，回报校验失败并停止发送', async (t) => {
  const h = harness([
    observation('Alice', [msg('peer', '你好')]),
    observation('别的人', [])
  ], { mode: 'executor' })
  h.engine.submitTask(task('Bob', ['你好']))
  h.engine.start(TARGET)
  t.after(() => { h.engine.stop() })
  await h.engine.taskCompletion
  assert.equal(h.reports.at(-1)?.status, 'failed')
  assert.equal(h.reports.at(-1)?.error, '打开会话后校验失败，当前会话为「别的人」')
  assert.deepEqual(h.clipboardWrites.filter(Boolean), ['Bob'])
  assert.equal(h.backend.calls.filter((call) => call === 'key:enter').length, 1)
  assert.equal(h.visionCalls, 2)
})

test('暂停期间不执行任务，恢复后继续', async () => {
  const h = harness([observation('Bob', [msg('peer', '早')])])
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 2)
  h.engine.pause()
  await new Promise((resolve) => setTimeout(resolve, 60))
  h.engine.submitTask(task('Bob', ['内容']))
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(h.reports.some((r) => r.status === 'running'), false)
  h.engine.resume()
  await waitFor(() => h.reports.some((r) => r.status === 'succeeded'))
  h.engine.stop()
})

test('未读红点：点击红点切换会话，新会话的未读消息会被回复', async () => {
  const h = harness(
    [
      observation('Alice', [msg('peer', '早')], { unreadDots: [box(0, 200, 280, 260)] }),
      observation('Bob', [msg('peer', '在吗？')])
    ],
    { replyMode: 'confirm', reply: '在' }
  )
  h.engine.start(TARGET)
  await waitFor(() => h.engine.status().pendingReply !== null)
  const contact = h.engine.status().pendingReply?.contact
  h.engine.stop()
  assert.equal(contact, 'Bob')
  assert.ok(h.backend.calls.includes('click'))
})

test('当前会话持续有新消息但被跳过时，仍会切换到其他会话的未读', async () => {
  const dot = box(0, 200, 280, 260)
  const h = harness([], {
    skip: true,
    visionFn: (_call, index) => {
      if (index === 0) return observation('热闹的群', [msg('peer', '甲')])
      if (index === 1) return observation('热闹的群', [msg('peer', '甲'), msg('peer', '乙')], { unreadDots: [dot] })
      return observation('热闹的群', [msg('peer', '甲'), msg('peer', '乙')])
    }
  })
  h.engine.start(TARGET)
  await waitFor(() => h.backend.calls.includes('click'))
  h.engine.stop()
  assert.equal(h.decideCalls >= 1, true)
  assert.equal(h.backend.calls.includes('key:enter'), false)
})

test('点击红点后没有新消息的行会被忽略，改点下一个红点', async () => {
  const pinnedDot = box(0, 100, 280, 160)
  const otherDot = box(0, 400, 280, 460)
  const h = harness([], {
    skip: true,
    visionFn: (_call, index) => {
      if (index === 0) return observation('置顶号', [msg('peer', '广告')], { unreadDots: [pinnedDot, otherDot] })
      return observation('置顶号', [msg('peer', '广告')], { unreadDots: [pinnedDot, otherDot] })
    }
  })
  h.engine.start(TARGET)
  await waitFor(() => h.backend.calls.filter((c) => c === 'click').length >= 2)
  h.engine.stop()
  const moves = h.backend.calls.filter((c) => c.startsWith('move:')).map((c) => Number(c.split(',')[1]))
  assert.ok(moves.length >= 2)
  assert.ok(moves[moves.length - 1] > moves[0] + 100)
})

test('没有识别到任何消息的画面不会清空已见消息，也不会重复触发回复', async () => {
  const dot = box(0, 100, 280, 160)
  const h = harness([], {
    skip: true,
    visionFn: (_call, index) => {
      if (index === 0) return observation('置顶号', [msg('peer', '广告')])
      if (index === 1) return observation('置顶号', [msg('peer', '广告')], { unreadDots: [dot] })
      if (index === 2) return observation('', [], { unreadDots: [dot] })
      return observation('置顶号', [msg('peer', '广告')])
    }
  })
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 5)
  h.engine.stop()
  assert.equal(h.decideCalls, 0)
})

test('多个会话的待确认回复分别保留，同一联系人只保留最新的草稿', async () => {
  const world = { title: 'Alice', messages: [msg('peer', 'hi')] }
  const h = harness([], { replyMode: 'confirm', reply: '草稿', visionFn: () => observation(world.title, world.messages) })
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 2)
  world.messages = [msg('peer', 'hi'), msg('peer', '第一句')]
  await waitFor(() => h.engine.status().pendingCount === 1)
  world.messages = [msg('peer', 'hi'), msg('peer', '第一句'), msg('peer', '第二句')]
  await waitFor(() => h.decideCalls >= 2)
  assert.equal(h.engine.status().pendingCount, 1)
  world.title = 'Bob'
  world.messages = [msg('peer', '早')]
  await waitFor(() => h.visionCalls >= 8)
  h.engine.stop()
})

test('确认草稿时当前打开的不是原会话，会先搜索切回再发送', async () => {
  const world = { title: 'Alice', messages: [msg('peer', 'hi')], searching: false }
  const h = harness([], {
    replyMode: 'confirm',
    reply: '给 Alice 的草稿',
    visionFn: (call) => {
      if (call.expectSearchResults) {
        world.searching = true
        return observation(world.title, world.messages, { searchResults: [{ title: 'Alice', box: box(0, 100, 280, 160) }] })
      }
      if (world.searching) {
        world.title = 'Alice'
        world.messages = [msg('peer', 'hi'), msg('peer', '在吗')]
        world.searching = false
      }
      return observation(world.title, world.messages)
    }
  })
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 2)
  world.messages = [msg('peer', 'hi'), msg('peer', '在吗')]
  await waitFor(() => h.engine.status().pendingReply !== null)
  const draft = h.engine.status().pendingReply

  world.title = 'Bob'
  world.messages = [msg('peer', '早')]
  const before = h.visionCalls
  await waitFor(() => h.visionCalls >= before + 2)

  h.engine.confirmReply(draft?.id ?? '', '好的')
  await waitFor(() => h.backend.calls.includes('key:enter'))
  h.engine.stop()
  const searchWrite = h.clipboardWrites.indexOf('Alice')
  const draftWrite = h.clipboardWrites.indexOf('好的')
  assert.ok(searchWrite >= 0, '应当先在搜索框粘贴联系人名称')
  assert.ok(draftWrite > searchWrite, '草稿必须在切回原会话之后才粘贴')
  assert.ok(h.backend.calls.includes('key:control+a'))
})

test('画面完全不变时，开启兜底刷新会按间隔重新识别', async () => {
  const h = harness([observation('Alice', [msg('peer', 'hi')])], { staticFrames: true, idleRefreshMs: 40 })
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 3)
  h.engine.stop()
})

test('画面完全不变且关闭兜底刷新时，只在启动时识别一次', async () => {
  const h = harness([observation('Alice', [msg('peer', 'hi')])], { staticFrames: true, idleRefreshMs: 0 })
  h.engine.start(TARGET)
  await new Promise((resolve) => setTimeout(resolve, 250))
  h.engine.stop()
  assert.equal(h.visionCalls, 1)
})

test('识别失败后即使画面完全不变，也会在下一轮重新识别', async (t) => {
  const h = harness([observation('Alice', [msg('peer', 'hi')])], {
    staticFrames: true,
    idleRefreshMs: 0,
    failVisionTimes: 2
  })
  t.after(() => {
    h.engine.stop()
  })
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 3 && h.engine.status().lastError === null)
  assert.equal(h.visionCalls, 3)
})

test('回复决策失败后，新消息不会被当作已处理，重试后仍能生成回复', async () => {
  const world = { messages: [msg('peer', 'hi')] }
  const h = harness([], {
    replyMode: 'confirm',
    reply: '重试后的回复',
    failDecideTimes: 1,
    visionFn: () => observation('Alice', world.messages)
  })
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 2)
  world.messages = [msg('peer', 'hi'), msg('peer', '在吗')]
  await waitFor(() => h.engine.status().pendingReply !== null)
  const pending = h.engine.status().pendingReply
  h.engine.stop()
  assert.equal(h.decideCalls >= 2, true)
  assert.equal(pending?.text, '重试后的回复')
})

test('自动模式下固定画面连续生成失败超过三次，恢复后只生成待确认草稿', async (t) => {
  const list = { version: 0 }
  const history = [msg('peer', '你好')]
  const h = harness([
    observation('Alice', history),
    observation('Alice', [...history, msg('peer', '在吗')])
  ], { replyMode: 'auto', staticFrames: true, listState: list, failDecideTimes: 4 })
  t.after(() => { h.engine.stop() })
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls === 1)
  list.version++
  await waitFor(() => h.engine.status().pendingReply !== null)
  assert.equal(h.decideCalls, 5)
  assert.equal(h.visionCalls, 2)
  assert.equal(h.engine.status().pendingReply?.contact, 'Alice')
  assert.equal(h.backend.calls.length, 0)
})

test('原会话不可见时仍可重试，期间其他会话可以生成回复', async (t) => {
  let aliceAttempts = 0
  const history = [msg('peer', '你好')]
  const h = harness([
    observation('Alice', history),
    observation('Alice', [...history, msg('peer', 'Alice 的问题')]),
    observation('Bob', history),
    observation('Bob', [...history, msg('peer', 'Bob 的问题')])
  ], {
    decideFn: ({ contact, messages }) => {
      if (contact === 'Alice' && ++aliceAttempts <= 4) throw new Error('回复模型暂不可用')
      return { action: 'reply', text: messages[messages.length - 1].text, reason: '' }
    }
  })
  t.after(() => { h.engine.stop() })
  h.engine.start(TARGET)
  await waitFor(() => h.engine.status().pendingCount === 2)
  assert.equal(h.engine.status().pendingReply?.text, 'Bob 的问题')
  const bob = h.engine.status().pendingReply
  if (bob) h.engine.discardReply(bob.id)
  assert.equal(h.engine.status().pendingReply?.text, 'Alice 的问题')
  assert.equal(aliceAttempts, 5)
})

test('自动回复在调用发送键前失败时保留已生成的草稿', async (t) => {
  const history = [msg('peer', '你好')]
  const h = harness([
    observation('Alice', history),
    observation('Alice', [...history, msg('peer', '在吗')], { inputArea: null })
  ], { replyMode: 'auto', reply: '保留这份回复' })
  t.after(() => { h.engine.stop() })
  h.engine.start(TARGET)
  await waitFor(() => h.engine.status().pendingReply !== null)
  assert.equal(h.engine.status().pendingReply?.text, '保留这份回复')
  assert.equal(h.decideCalls, 1)
  assert.equal(h.backend.calls.includes('key:enter'), false)
})

test('发送键调用报错时提醒核对聊天记录，不重新生成或补发', async (t) => {
  const history = [msg('peer', '你好')]
  const h = harness([
    observation('Alice', history),
    observation('Alice', [...history, msg('peer', '在吗')])
  ], { replyMode: 'auto' })
  h.backend.onKeyTap = (key) => {
    if (key === 'enter') throw new Error('输入执行超时')
  }
  t.after(() => { h.engine.stop() })
  h.engine.start(TARGET)
  await waitFor(() => h.statuses.some((status) => status.lastError?.includes('发送结果不确定')))
  const visionCalls = h.visionCalls
  await waitFor(() => h.visionCalls >= visionCalls + 3)
  assert.equal(h.decideCalls, 1)
  assert.equal(h.engine.status().pendingCount, 0)
  assert.equal(h.backend.calls.filter((call) => call === 'key:enter').length, 1)
})

test('等待重试时发现己方已有新回复，不再为旧消息生成草稿', async (t) => {
  const history = [msg('peer', '你好')]
  const request = [...history, msg('peer', '在吗')]
  const h = harness([
    observation('Alice', history),
    observation('Alice', request),
    observation('Alice', [...request, msg('self', '已经处理')])
  ], { failDecideTimes: 1 })
  t.after(() => { h.engine.stop() })
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 6)
  assert.equal(h.decideCalls, 1)
  assert.equal(h.engine.status().pendingCount, 0)
})

test('发送键返回后的暂停不触发重新生成或补发', async (t) => {
  const history = [msg('peer', '你好')]
  const h = harness([
    observation('Alice', history),
    observation('Alice', [...history, msg('peer', '在吗')])
  ], { replyMode: 'auto' })
  h.backend.onKeyTap = (key) => {
    if (key === 'enter') h.engine.pause()
  }
  t.after(() => { h.engine.stop() })
  h.engine.start(TARGET)
  await waitFor(() => h.engine.status().paused)
  h.engine.resume()
  await waitFor(() => h.visionCalls >= 5)
  assert.equal(h.decideCalls, 1)
  assert.equal(h.engine.status().pendingCount, 0)
  assert.equal(h.backend.calls.filter((call) => call === 'key:enter').length, 1)
})

test('点击未读前会话列表已被重排，会重新识别并按新位置点击', async () => {
  const list = { version: 0 }
  const oldDot = box(0, 200, 280, 260)
  const newDot = box(0, 600, 280, 660)
  const h = harness([], {
    skip: true,
    listState: list,
    visionFn: (_call, index) => {
      if (index === 0) return observation('群', [msg('peer', '甲')])
      if (index === 1) {
        list.version++
        return observation('群', [msg('peer', '甲'), msg('peer', '乙')], { unreadDots: [oldDot] })
      }
      if (index === 2) return observation('群', [msg('peer', '甲'), msg('peer', '乙')], { unreadDots: [newDot] })
      return observation('Bob', [msg('peer', '丙')])
    }
  })
  h.engine.start(TARGET)
  await waitFor(() => h.backend.calls.some((c) => c.startsWith('move:')))
  h.engine.stop()
  const firstMove = h.backend.calls.find((c) => c.startsWith('move:')) ?? ''
  const y = Number(firstMove.split(',')[1])
  assert.equal(y >= 250, true, `应点在新位置（y≥250），实际 ${firstMove}`)
  assert.equal(h.visionCalls >= 3, true)
})

test('会话列表已变化且重新识别后没有红点，则放弃这次点击', async () => {
  const list = { version: 0 }
  const h = harness([], {
    skip: true,
    listState: list,
    visionFn: (_call, index) => {
      if (index === 0) return observation('群', [msg('peer', '甲')])
      if (index === 1) {
        list.version++
        return observation('群', [msg('peer', '甲'), msg('peer', '乙')], { unreadDots: [box(0, 200, 280, 260)] })
      }
      return observation('群', [msg('peer', '甲'), msg('peer', '乙')])
    }
  })
  h.engine.start(TARGET)
  await waitFor(() => h.visionCalls >= 5)
  h.engine.stop()
  assert.equal(h.backend.calls.includes('click'), false)
})
