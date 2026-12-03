// 引擎：监控目标窗口的新消息并回复，切换未读会话，按任务消息向指定联系人发送内容。
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Settings } from '../../shared/settings'
import type {
  EnginePhase,
  Delivery,
  EngineStatus,
  Frame,
  NormBox,
  Observation,
  PendingReply,
  TargetWindow,
  TaskAction,
  TaskMessage,
  TaskReport,
  TaskStatus
} from '../../shared/types'
import { normBoxToScreenPoint, SAFE_RANGES } from '../capture/coords'
import { changedFractionInBox, hasFrameChanged } from '../capture/frameDiff'
import type { CapturedFrame } from '../capture/screenshot'
import { AbortedError, isAborted } from '../abort'
import type { InputController } from '../executor/inputController'
import type { TaskFiles } from '../executor/taskFiles'
import type { TaskStore } from '../scheduler/taskStore'
import { logger } from '../logger'
import type { ReplyBrain } from '../brain/replyBrain'
import type { ProfileExtractor } from '../profile/profileExtractor'
import type { ProfileStore } from '../profile/profileStore'
import type { ObserveOptions, VisionProvider } from '../vision/vlmVision'
import { MessageTracker, messageKey, normalizeTitle } from './messageTracker'
import { pickSearchResult, titleMatches } from './titleMatch'

export interface WindowPort {
  getInfo(hwnd: string): Promise<TargetWindow | null>
  focus(hwnd: string): Promise<boolean>
  getForeground(): Promise<TargetWindow | null>
}

export interface EngineDeps {
  settings: () => Settings
  capture: (target: TargetWindow, maxImageSide: number) => Promise<CapturedFrame>
  windows: WindowPort
  vision: VisionProvider
  brain: Pick<ReplyBrain, 'decide'>
  input: InputController
  profiles: Pick<ProfileStore, 'find'>
  extractor: Pick<ProfileExtractor, 'ingest'>
  store: TaskStore
  files: TaskFiles
  reportTask: (report: TaskReport, source: string) => void
  onStatus: (status: EngineStatus) => void
  now?: () => number
  errorBackoffMs?: number
}

const MAX_QUEUED_TASKS = 100
const OBSERVATION_MAX_AGE_MS = 20000
const UNREAD_EMPTY_SWITCH_LIMIT = 3
const UNREAD_COOLDOWN_MS = 60000
const UNREAD_IGNORE_MS = 90000
const UNREAD_ROW_HALF_HEIGHT = 40
const MAX_PENDING_REPLIES = 20
const REPLY_RETRY_MAX_DELAY_MS = 60000
const SESSION_LIST_CHANGE_RATIO = 0.01
const DEFAULT_SESSION_LIST: [number, number, number, number] = [0, 0, 350, 1000]

interface OutboxItem {
  text: string
  contact: string
  chatType: 'single' | 'group'
}

interface AutoReplySource {
  hwnd: string
  title: string
  messages: Observation['messages']
}

interface ReplyWork {
  key: string
  contact: string
  chatType: 'single' | 'group'
  source: AutoReplySource
  retryDelayMs: number
  retryAt: number
}

interface SendProgress {
  attempted: boolean
  keysReturned: boolean
}

type RespondOutcome = 'none' | 'skipped' | 'pending' | 'sent'

interface CachedObservation {
  observation: Observation
  frame: Frame
  thumbnail: Uint8Array
  at: number
}

interface AutoReplyGuard {
  verified: Pick<CachedObservation, 'frame' | 'observation'>
  check: () => Promise<void>
}

function sameRect(a: TargetWindow['rect'], b: TargetWindow['rect']): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function autoReplyTitle(title: string, isGroup: boolean): string {
  const trimmed = title.trim()
  return isGroup ? trimmed.replace(/\s*[（(]\d+[）)]$/, '').trim() : trimmed
}

function replyAnchor(messages: Observation['messages']): string[] {
  const recent = messages.filter((message) => message.role !== 'system').slice(-2)
  const last = recent[recent.length - 1]
  return last?.role === 'peer' && last.text.trim() ? recent.map(messageKey) : []
}

export function actionDelivery(action: TaskAction, message: Observation['messages'][number] | undefined): Delivery {
  if (message?.role !== 'self') return 'unconfirmed'
  if (action.type !== 'text') return 'confirmed'
  const normalize = (text: string): string => text.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
  const observed = normalize(message.text)
  const sent = normalize(action.text)
  return observed && sent && (observed.includes(sent) || sent.includes(observed)) ? 'confirmed' : 'unconfirmed'
}

export class Engine {
  private phase: EnginePhase = 'STOPPED'
  private phaseSince = 0
  private target: TargetWindow | null = null
  private running = false
  private paused = false
  private lastError: string | null = null
  private pendings: PendingReply[] = []

  private stopController: AbortController | null = null
  private pauseController = new AbortController()
  private autoCycle?: AbortController
  private taskInFlight?: Promise<void>

  private readonly outbox: OutboxItem[] = []
  private readonly replyWork = new Map<string, ReplyWork>()
  private readonly tracker = new MessageTracker()
  private lastThumbnail: Uint8Array | null = null
  private cached: CachedObservation | null = null
  private forceObserve = false
  private lastObservedAt = 0
  private treatNextAsNew = false
  private currentTitle = ''
  private emptySwitches = 0
  private justSwitched = false
  private unreadCooldownUntil = 0
  private ignoredRows: { y: number; until: number }[] = []
  private lastClickedY: number | null = null

  constructor(private readonly deps: EngineDeps) {}

  get taskCompletion(): Promise<void> | undefined {
    return this.taskInFlight
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  status(): EngineStatus {
    return {
      phase: this.phase,
      phaseSince: this.phaseSince,
      running: this.running,
      paused: this.paused,
      target: this.target,
      pendingReply: this.pendings[0] ?? null,
      pendingCount: this.pendings.length,
      queuedTasks: this.deps.store.queued.length,
      lastError: this.lastError
    }
  }

  private emit(): void {
    this.deps.onStatus(this.status())
  }

  private setPhase(phase: EnginePhase): void {
    if (this.phase === phase) return
    this.phase = phase
    this.phaseSince = this.now()
    this.emit()
  }

  private opSignal(): AbortSignal {
    const signals = [this.pauseController.signal]
    if (this.stopController) signals.push(this.stopController.signal)
    if (this.autoCycle) signals.push(this.autoCycle.signal)
    return AbortSignal.any(signals)
  }

  applyMode(): void {
    if (this.deps.settings().engine.mode === 'executor') this.autoCycle?.abort(new AbortedError())
  }

  start(target: TargetWindow): EngineStatus {
    if (this.running) throw new Error('引擎已在运行')
    this.target = target
    this.running = true
    this.paused = false
    this.lastError = null
    this.pendings = []
    this.outbox.length = 0
    this.replyWork.clear()
    this.tracker.clear()
    this.lastThumbnail = null
    this.cached = null
    this.forceObserve = true
    this.lastObservedAt = 0
    this.treatNextAsNew = false
    this.currentTitle = ''
    this.emptySwitches = 0
    this.justSwitched = false
    this.unreadCooldownUntil = 0
    this.ignoredRows = []
    this.lastClickedY = null
    this.stopController = new AbortController()
    this.pauseController = new AbortController()
    this.setPhase('STARTING')
    logger.info(`引擎启动，目标窗口：${target.title}`)
    void this.loop(this.stopController.signal)
    return this.status()
  }

  stop(): EngineStatus {
    if (!this.running) return this.status()
    this.running = false
    this.paused = false
    this.pendings = []
    this.outbox.length = 0
    this.replyWork.clear()
    this.stopController?.abort()
    this.autoCycle = undefined
    this.pauseController.abort()
    this.setPhase('STOPPED')
    logger.info('引擎已停止')
    return this.status()
  }

  pause(): EngineStatus {
    if (this.running && !this.paused) {
      this.paused = true
      this.pauseController.abort()
      logger.info('引擎已暂停')
      this.emit()
    }
    return this.status()
  }

  resume(): EngineStatus {
    if (this.running && this.paused) {
      this.paused = false
      this.pauseController = new AbortController()
      this.forceObserve = true
      logger.info('引擎已恢复')
      this.emit()
    }
    return this.status()
  }

  restoreTasks(): void {
    const { store } = this.deps
    const running = store.running
    if (running) {
      this.deps.files.clean(running.id)
      const saved = store.lookup(running.id)
      if (saved) {
        store.clearRunning()
        this.deps.reportTask(saved, running.source)
      } else {
        this.report(running, 'failed', { error: '进程中断，发送状态未知，未自动重发' })
      }
    }
    for (const task of store.queued) this.report(task, 'queued')
    this.emit()
  }

  submitTask(task: TaskMessage): TaskReport | undefined {
    const { store } = this.deps
    const saved = store.lookup(task.id)
    if (saved) {
      this.deps.reportTask(saved, task.source)
      return saved
    }
    if (store.running?.id === task.id || store.queued.some((queued) => queued.id === task.id)) {
      logger.info(`忽略重复任务：${task.id}`)
      return
    }
    if (store.queued.length >= MAX_QUEUED_TASKS) return this.report(task, 'failed', { error: '任务队列已满' })
    store.enqueue(task)
    this.report(task, 'queued')
    logger.info(`收到任务：发送给「${task.target.name}」，共 ${task.actions.length} 项`)
    this.emit()
  }

  confirmReply(id: string, text: string): EngineStatus {
    const draft = this.pendings.find((p) => p.id === id)
    if (draft && text.trim()) {
      this.pendings = this.pendings.filter((p) => p.id !== id)
      this.outbox.push({ text: text.trim(), contact: draft.contact, chatType: draft.chatType })
      this.emit()
    }
    return this.status()
  }

  discardReply(id: string): EngineStatus {
    if (this.pendings.some((p) => p.id === id)) {
      this.pendings = this.pendings.filter((p) => p.id !== id)
      this.emit()
    }
    return this.status()
  }

  // 同一联系人只保留最新的草稿，队列满时丢弃最早的
  private addPending(contact: string, chatType: 'single' | 'group', text: string): void {
    this.pendings = this.pendings.filter((p) => normalizeTitle(p.contact) !== normalizeTitle(contact))
    this.pendings.push({ id: randomUUID(), contact, chatType, text, createdAt: this.now() })
    if (this.pendings.length > MAX_PENDING_REPLIES) this.pendings.shift()
    this.emit()
  }

  private report(task: Pick<TaskMessage, 'id' | 'source'>, status: TaskStatus,
    details: Pick<TaskReport, 'error' | 'delivery' | 'actionResults'> = {}): TaskReport {
    const report = { taskId: task.id, status, finishedAt: this.now(), ...details }
    if (status !== 'running' && status !== 'queued') this.deps.store.record(report)
    this.deps.reportTask(report, task.source)
    return report
  }

  private async wait(ms: number, signal: AbortSignal): Promise<void> {
    try {
      await sleep(ms, undefined, { signal })
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }

  private async loop(stopSignal: AbortSignal): Promise<void> {
    while (this.running && !stopSignal.aborted) {
      let delay = this.deps.settings().engine.pollIntervalMs
      try {
        if (this.paused || this.deps.store.running) {
          await this.wait(300, stopSignal)
          continue
        }
        const item = this.outbox.shift()
        if (item !== undefined) {
          await this.sendReply(item)
          delay = this.deps.settings().engine.afterReplyPollMs
        } else if (this.deps.store.queued.length) {
          this.taskInFlight = this.runTask(this.deps.store.begin()).finally(() => { this.taskInFlight = undefined })
          await this.taskInFlight
          delay = this.deps.settings().engine.afterReplyPollMs
        } else if (this.deps.settings().engine.mode === 'auto') {
          const cycle = new AbortController()
          this.autoCycle = cycle
          try {
            delay = (await this.tickAndRetry(AbortSignal.any([stopSignal, cycle.signal]))) ?? delay
          } finally {
            if (this.autoCycle === cycle) this.autoCycle = undefined
          }
        } else {
          this.setPhase('POLLING')
        }
        if (stopSignal.aborted) return
        this.lastError = null
      } catch (error) {
        if (stopSignal.aborted) return
        if (isAborted(error)) {
          if (this.paused) continue
        } else {
          this.lastError = (error as Error).message
          logger.error(`引擎出错：${this.lastError}`)
          this.setPhase('POLLING')
          this.emit()
          delay = Math.max(delay, this.deps.errorBackoffMs ?? 3000)
        }
      }
      await this.wait(delay, stopSignal)
    }
  }

  private async tickAndRetry(stopSignal: AbortSignal): Promise<number | undefined> {
    let delay: number | undefined
    let tickFailure: { error: unknown } | undefined
    try {
      delay = await this.tick()
    } catch (error) {
      tickFailure = { error }
    }
    if (!stopSignal.aborted && !this.paused) {
      try {
        await this.retryReply()
      } catch (error) {
        if (!tickFailure) throw error
        if (!isAborted(error)) logger.warn(`回复重试失败：${(error as Error).message}`)
      }
    }
    if (tickFailure) throw tickFailure.error
    return delay
  }

  // 一轮监控：截图，界面有变化才调用视觉模型；返回下一轮等待时长，undefined 表示用默认值
  private async tick(): Promise<number | undefined> {
    const settings = this.deps.settings()
    const target = this.target
    if (!target) throw new Error('未选择目标窗口')

    this.setPhase('CAPTURING')
    const signal = this.opSignal()
    const info = await this.deps.windows.getInfo(target.hwnd)
    if (signal.aborted) throw new AbortedError()
    if (!info) throw new Error('目标窗口已关闭或最小化')
    this.target = info

    const { frame, thumbnail } = await this.deps.capture(info, settings.vision.maxImageSide)
    if (signal.aborted) throw new AbortedError()
    // 界面没有明显变化时，隔一段时间仍强制识别一次，防止变化检测漏掉小面积的新消息
    const refresh = settings.engine.idleRefreshMs
    const stale = refresh > 0 && this.now() - this.lastObservedAt >= refresh
    const changed = this.forceObserve || stale || hasFrameChanged(this.lastThumbnail, thumbnail, settings.engine.changeRatio)
    this.lastThumbnail = thumbnail
    if (!changed) {
      this.setPhase('POLLING')
      return undefined
    }
    this.forceObserve = false

    this.setPhase('RESPONDING')
    let observation: Observation
    try {
      observation = await this.deps.vision.observe(frame, { signal })
      if (signal.aborted) throw new AbortedError()
    } catch (error) {
      // 这一帧没有识别成功，下一轮必须重新识别，否则画面不变时会一直等到兜底刷新
      this.forceObserve = true
      throw error
    }
    this.cached = { observation, frame, thumbnail, at: this.now() }
    this.lastObservedAt = this.now()
    logger.info(
      `识别结果：会话「${observation.conversationTitle || '未识别'}」，消息 ${observation.messages.length} 条，未读红点 ${observation.unreadDots.length} 个，输入框${observation.inputArea ? '已识别' : '未识别'}`
    )
    return this.handleObservation(observation, info.hwnd)
  }

  private async handleObservation(observation: Observation, hwnd: string): Promise<number | undefined> {
    const settings = this.deps.settings()
    const title = observation.conversationTitle || this.currentTitle || '未命名会话'
    const chatType = observation.isGroup ? 'group' : 'single'
    this.currentTitle = title

    const firstSight = !this.tracker.has(title)
    const treatAllAsNew = this.treatNextAsNew && firstSight
    // 没有识别到任何消息的画面（如打开了不含聊天内容的页面）不更新追踪记录，避免清空该会话已见消息
    const hasMessages = observation.messages.length > 0
    const newMessages = hasMessages ? this.tracker.update(title, observation.messages, treatAllAsNew) : []
    if (hasMessages) this.treatNextAsNew = false
    const hasPeerNew = newMessages.some((m) => m.role === 'peer')
    if (this.justSwitched) {
      this.justSwitched = false
      this.recordSwitchOutcome(hasPeerNew)
    }

    const spoken = observation.messages.filter((message) => message.role !== 'system')
    const last = spoken[spoken.length - 1]
    const key = `${chatType}:${normalizeTitle(title)}`
    let newWork: ReplyWork | undefined
    if (last?.role === 'self' && newMessages.includes(last) && observation.conversationTitle) {
      this.replyWork.delete(key)
    } else if (hasPeerNew && last?.role === 'peer') {
      const waiting = this.replyWork.get(key)
      if (waiting) {
        if (observation.conversationTitle) waiting.source = { hwnd, title: observation.conversationTitle, messages: observation.messages }
      } else {
        const source = { hwnd, title: observation.conversationTitle, messages: observation.messages }
        newWork = { key, contact: title, chatType, source, retryDelayMs: 0, retryAt: this.now() }
        this.replyWork.set(key, newWork)
      }
    }
    if (newMessages.length > 0) this.deps.extractor.ingest(title, chatType, newMessages)
    const outcome = newWork ? await this.respond(newWork, false) : 'none'

    // 当前会话处理完（回复、跳过或生成草稿）后继续看其他会话的未读，否则一个持续有新消息的会话会占满引擎
    if (outcome === 'sent') return settings.engine.afterReplyPollMs
    if (this.pickUnreadDot(observation.unreadDots) && this.now() >= this.unreadCooldownUntil) {
      await this.switchToUnread(observation)
      return settings.engine.afterReplyPollMs
    }
    this.setPhase('POLLING')
    if (outcome !== 'none') return settings.engine.afterReplyPollMs
    return undefined
  }

  // 切换到未读会话后的第一次识别：没有新的对方消息就算一次空切换，连续多次则暂停切换一段时间
  private recordSwitchOutcome(hasPeerNew: boolean): void {
    if (hasPeerNew) {
      this.emptySwitches = 0
      return
    }
    // 点击的那一行没有带来新消息（如置顶会话的红点一直不消失），短时间内不再点这个位置
    if (this.lastClickedY !== null) {
      this.ignoredRows.push({ y: this.lastClickedY, until: this.now() + UNREAD_IGNORE_MS })
    }
    this.emptySwitches++
    if (this.emptySwitches >= UNREAD_EMPTY_SWITCH_LIMIT) {
      this.unreadCooldownUntil = this.now() + UNREAD_COOLDOWN_MS
      this.emptySwitches = 0
      logger.warn('连续多次切换未读会话后没有新消息，暂停切换 60 秒')
    }
  }

  private async retryReply(): Promise<void> {
    const now = this.now()
    let due: ReplyWork | undefined
    for (const work of this.replyWork.values()) {
      if (work.retryAt <= now && (!due || work.retryAt < due.retryAt)) due = work
    }
    if (!due) return
    this.setPhase('RESPONDING')
    await this.respond(due, true)
    this.setPhase('POLLING')
  }

  private async respond(work: ReplyWork, retry: boolean): Promise<RespondOutcome> {
    const { contact, chatType, source } = work
    const { messages } = source
    const signal = this.opSignal()
    let decision: Awaited<ReturnType<ReplyBrain['decide']>>
    try {
      decision = await this.deps.brain.decide({
        contact,
        isGroup: chatType === 'group',
        messages,
        profile: this.deps.profiles.find(contact, chatType)
      }, signal)
    } catch (error) {
      if (signal.aborted) throw new AbortedError()
      if (!isAborted(error)) {
        const baseDelay = this.deps.errorBackoffMs ?? 3000
        work.retryDelayMs = Math.min(REPLY_RETRY_MAX_DELAY_MS, Math.max(baseDelay, work.retryDelayMs * 2))
        work.retryAt = this.now() + work.retryDelayMs
      }
      throw error
    }
    if (signal.aborted) throw new AbortedError()

    this.replyWork.delete(work.key)
    if (decision.action === 'skip') {
      logger.info(`跳过回复「${contact}」：${decision.reason || '无需回复'}`)
      return 'skipped'
    }
    if (retry || this.deps.settings().engine.replyMode === 'confirm') {
      this.addPending(contact, chatType, decision.text)
      logger.info(`已生成待确认回复「${contact}」（${decision.text.length} 字）`)
      return 'pending'
    }
    logger.info(`自动回复「${contact}」（${decision.text.length} 字）`)
    await this.sendReply({ contact, chatType, text: decision.text }, source)
    return 'sent'
  }

  // 取第一个不在“已忽略行”内的红点；红点的纵向位置用 0 到 1000 的归一化坐标比较
  private pickUnreadDot(dots: NormBox[]): NormBox | null {
    const now = this.now()
    this.ignoredRows = this.ignoredRows.filter((row) => row.until > now)
    return (
      dots.find((dot) => {
        const y = (dot[1] + dot[3]) / 2
        return !this.ignoredRows.some((row) => Math.abs(row.y - y) <= UNREAD_ROW_HALF_HEIGHT)
      }) ?? null
    )
  }

  private async switchToUnread(observation: Observation): Promise<void> {
    const settings = this.deps.settings()
    const target = this.target
    const cached = this.cached
    if (!target || !cached) return
    this.setPhase('SWITCHING_UNREAD')
    const signal = this.opSignal()
    await this.deps.windows.focus(target.hwnd)
    await this.deps.input.pause(150, 300, signal)

    this.lastClickedY = null
    if (settings.engine.unreadSwitch === 'hotkey') {
      await this.deps.input.hotkey('g', ['control'], signal)
    } else {
      const point = await this.locateUnreadDot(observation, cached, signal)
      if (!point) {
        this.forceObserve = true
        this.setPhase('POLLING')
        return
      }
      await this.deps.input.clickAt(point, signal)
    }
    await this.deps.input.pause(800, 1100, signal)
    logger.info(`切换到未读会话（当前会话「${this.currentTitle}」，红点 ${observation.unreadDots.length} 个）`)

    this.justSwitched = true
    this.forceObserve = true
    this.treatNextAsNew = true
    this.cached = null
  }

  // 点击前核对会话列表：识别之后列表可能已经变化（新消息会让会话跳到顶部），位置变了就重新识别再取坐标
  private async locateUnreadDot(
    observation: Observation,
    cached: CachedObservation,
    signal: AbortSignal
  ): Promise<{ x: number; y: number } | null> {
    const target = this.target
    if (!target) return null
    const info = await this.deps.windows.getInfo(target.hwnd)
    if (!info) throw new Error('目标窗口已关闭或最小化')
    this.target = info
    const fresh = await this.deps.capture(info, this.deps.settings().vision.maxImageSide)

    const listBox = observation.sessionList ?? DEFAULT_SESSION_LIST
    const moved = changedFractionInBox(cached.thumbnail, fresh.thumbnail, listBox) > SESSION_LIST_CHANGE_RATIO
    if (!moved) {
      const dot = this.pickUnreadDot(observation.unreadDots)
      if (!dot) return null
      this.lastClickedY = (dot[1] + dot[3]) / 2
      return normBoxToScreenPoint(dot, fresh.frame.screenRect, SAFE_RANGES.sessionItem)
    }

    logger.info('会话列表在识别之后发生了变化，重新识别后再点击')
    const again = await this.deps.vision.observe(fresh.frame, { signal })
    this.cached = { observation: again, frame: fresh.frame, thumbnail: fresh.thumbnail, at: this.now() }
    const dot = this.pickUnreadDot(again.unreadDots)
    if (!dot) {
      logger.info('重新识别后没有可点击的未读红点，放弃这次切换')
      return null
    }
    this.lastClickedY = (dot[1] + dot[3]) / 2
    return normBoxToScreenPoint(dot, fresh.frame.screenRect, SAFE_RANGES.sessionItem)
  }

  // 取一份足够新的识别结果；窗口尺寸变化或结果过旧时重新截图识别
  private async freshObservation(signal: AbortSignal, options: Omit<ObserveOptions, 'signal'> = {}): Promise<CachedObservation> {
    const target = this.target
    if (!target) throw new Error('未选择目标窗口')
    const info = await this.deps.windows.getInfo(target.hwnd)
    if (!info) throw new Error('目标窗口已关闭或最小化')
    this.target = info

    const cached = this.cached
    const sameSize =
      cached !== null &&
      Math.abs(cached.frame.screenRect.width - info.rect.width) <= 2 &&
      Math.abs(cached.frame.screenRect.height - info.rect.height) <= 2 &&
      Math.abs(cached.frame.screenRect.x - info.rect.x) <= 2 &&
      Math.abs(cached.frame.screenRect.y - info.rect.y) <= 2
    if (cached && sameSize && !options.expectSearchResults && this.now() - cached.at < OBSERVATION_MAX_AGE_MS) {
      return cached
    }
    const maxImageSide = this.deps.settings().vision.maxImageSide
    const { frame, thumbnail } = await this.deps.capture(info, options.lean ? Math.min(maxImageSide, 960) : maxImageSide)
    const observation = await this.deps.vision.observe(frame, { signal, ...options })
    this.cached = { observation, frame, thumbnail, at: this.now() }
    return this.cached
  }

  private async focusTarget(signal: AbortSignal): Promise<void> {
    if (!this.target) throw new Error('未选择目标窗口')
    await this.deps.windows.focus(this.target.hwnd)
    await this.deps.input.pause(200, 350, signal)
  }

  private async sendReply(item: OutboxItem, source?: AutoReplySource): Promise<void> {
    this.setPhase('EXECUTING')
    const stopSignal = this.stopController?.signal
    const signal = this.opSignal()
    const progress: SendProgress = { attempted: false, keysReturned: false }
    let pasteAttempted = false
    try {
      if (source) {
        const { verified, check } = await this.verifyAutoReply(source, item.chatType, signal)
        await this.typeIntoInput(signal, () => this.deps.input.paste(item.text, signal, async () => {
          await check()
          pasteAttempted = true
        }), verified, progress, check)
      } else {
        await this.focusTarget(signal)
        await this.openConversation(item.contact, signal)
        await this.typeIntoInput(signal, () => this.deps.input.paste(item.text, signal), await this.freshObservation(signal), progress)
      }
      await this.deps.input.pause(500, 800, signal)
    } catch (error) {
      if (stopSignal?.aborted) throw error
      if (!progress.attempted) {
        this.addPending(item.contact, item.chatType, item.text)
        if (source) this.afterSend()
        if (source && pasteAttempted && !isAborted(error)) {
          throw new Error(`${(error as Error).message}；未尝试发送，文本可能留在聊天输入框`)
        }
        throw error
      }
      this.afterSend()
      if (progress.keysReturned && isAborted(error)) return
      throw new Error(`「${item.contact}」的发送结果不确定，请先核对聊天记录`)
    }
    if (!stopSignal?.aborted) this.afterSend()
  }

  private async verifyAutoReply(source: AutoReplySource, chatType: OutboxItem['chatType'], signal: AbortSignal): Promise<AutoReplyGuard> {
    const isGroup = chatType === 'group'
    const title = autoReplyTitle(source.title, isGroup)
    const anchor = replyAnchor(source.messages)
    if (!title || anchor.length === 0) throw new Error('无法核对自动回复的原会话')

    const foreground = async (): Promise<TargetWindow> => {
      if (signal.aborted) throw new AbortedError()
      const window = await this.deps.windows.getForeground()
      if (signal.aborted) throw new AbortedError()
      if (!window || window.hwnd !== source.hwnd || this.target?.hwnd !== source.hwnd) {
        throw new Error('自动回复的原窗口不在前台')
      }
      return window
    }
    const window = await foreground()
    const maxImageSide = this.deps.settings().vision.maxImageSide
    const { frame, thumbnail } = await this.deps.capture(window, maxImageSide)
    if (!sameRect(frame.screenRect, window.rect)) throw new Error('自动回复的原窗口未完整显示')
    const observation = await this.deps.vision.observe(frame, { signal })
    if (observation.isGroup !== isGroup || autoReplyTitle(observation.conversationTitle, isGroup) !== title) {
      throw new Error('当前会话与自动回复的原会话不一致')
    }
    const currentAnchor = replyAnchor(observation.messages)
    if (currentAnchor.length !== anchor.length || currentAnchor.some((entry, i) => entry !== anchor[i])) {
      throw new Error('当前消息与生成回复时的消息不一致')
    }
    const { chatArea, inputArea } = observation
    if (!chatArea || !inputArea || chatArea[3] <= chatArea[1] || inputArea[1] <= chatArea[1] ||
        chatArea[2] <= chatArea[0] || inputArea[2] <= inputArea[0] || inputArea[3] <= inputArea[1]) {
      throw new Error('无法定位自动回复的消息区或输入框')
    }
    const chatAndHeader: NormBox = [chatArea[0], 0, chatArea[2], Math.min(chatArea[3], inputArea[1])]
    const check = async (): Promise<void> => {
      const current = await foreground()
      if (!sameRect(window.rect, current.rect)) throw new Error('自动回复的原窗口位置或尺寸已变化')
      const fresh = await this.deps.capture(current, maxImageSide)
      if (signal.aborted) throw new AbortedError()
      if (!sameRect(frame.screenRect, fresh.frame.screenRect) ||
          changedFractionInBox(thumbnail, fresh.thumbnail, chatAndHeader) > 0) {
        throw new Error('自动回复复核后聊天画面已变化')
      }
    }
    return { verified: { frame, observation }, check }
  }

  private async typeIntoInput(
    signal: AbortSignal, fill: () => Promise<void>, { observation, frame }: Pick<CachedObservation, 'frame' | 'observation'>,
    progress?: SendProgress, check?: () => Promise<void>
  ): Promise<void> {
    if (!observation.inputArea) throw new Error('未识别到消息输入框')
    const point = normBoxToScreenPoint(observation.inputArea, frame.screenRect, SAFE_RANGES.messageInput)
    await this.deps.input.clickAt(point, signal, check)
    await fill()
    await this.deps.input.pause(250, 400, signal)
    if (check) await check()
    if (signal.aborted) throw new AbortedError()
    if (progress) progress.attempted = true
    await this.deps.input.sendKeys(this.deps.settings().input.sendKeys, signal, check)
    if (progress) progress.keysReturned = true
  }

  private afterSend(): void {
    this.forceObserve = true
    this.cached = null
    this.setPhase('POLLING')
  }

  private async runTask(task: TaskMessage): Promise<void> {
    this.setPhase('EXECUTING')
    const signal = this.opSignal()
    const actionResults: NonNullable<TaskReport['actionResults']> = []
    let status: TaskStatus = 'succeeded'
    let errorMessage: string | undefined
    try {
      this.report(task, 'running')
      await this.sendTaskActions(task, signal, actionResults).finally(() => this.deps.files.clean(task.id))
      logger.info(`任务完成：「${task.target.name}」`)
    } catch (error) {
      if (signal.aborted || isAborted(error)) {
        status = 'cancelled'
        errorMessage = '被暂停或停止中断'
        logger.warn(`任务被中断：「${task.target.name}」`)
      } else {
        status = 'failed'
        errorMessage = (error as Error).message
        logger.error(`任务失败：「${task.target.name}」${errorMessage}`)
      }
    }
    this.cached = null
    this.report(task, status, status === 'succeeded'
      ? { actionResults, delivery: actionResults.every((r) => r.delivery === 'confirmed') ? 'confirmed' : 'unconfirmed' }
      : { actionResults, error: errorMessage })
    this.tracker.reset(task.target.name)
    if (this.running) this.afterSend()
  }

  private async sendTaskActions(task: TaskMessage, signal: AbortSignal, results: NonNullable<TaskReport['actionResults']>): Promise<void> {
    await this.focusTarget(signal)
    const opened = await this.openConversation(task.target.name, signal, { lean: true })
    for (const [index, action] of task.actions.entries()) {
      await this.performAction(task.id, action, signal, opened)
      results.push({ index, delivery: 'unconfirmed' })
    }
    await sleep(800, undefined, { signal })
    this.cached = null
    let after: CachedObservation
    try {
      after = await this.freshObservation(signal, { lean: true })
      if (signal.aborted) throw new AbortedError()
    } catch (error) {
      if (signal.aborted || isAborted(error)) throw error
      logger.warn(`任务 ${task.id} 送达未确认：${(error as Error).message}`)
      return
    }
    const messages = after.observation.messages.filter((message) => message.role === 'self').slice(-task.actions.length)
    for (const result of results) {
      result.delivery = actionDelivery(task.actions[result.index], messages[result.index])
    }
  }

  private async openConversation(name: string, signal: AbortSignal, options: Pick<ObserveOptions, 'lean'> = {}): Promise<CachedObservation> {
    const current = await this.freshObservation(signal, options)
    if (titleMatches(current.observation.conversationTitle, name)) return current

    const searchBar = current.observation.searchBar
    if (!searchBar) throw new Error('未识别到搜索框')
    await this.deps.input.clickAt(normBoxToScreenPoint(searchBar, current.frame.screenRect, SAFE_RANGES.searchInput), signal)
    await this.deps.input.clearInput(signal)
    await this.deps.input.paste(name, signal)
    await this.deps.input.pause(900, 1300, signal)

    if (options.lean) {
      await this.deps.input.sendKeys('enter', signal)
    } else {
      const searched = await this.freshObservation(signal, { expectSearchResults: true })
      const match = pickSearchResult(searched.observation.searchResults, name)
      if (!match) throw new Error(`搜索结果中没有找到「${name}」`)
      await this.deps.input.clickAt(normBoxToScreenPoint(match.box, searched.frame.screenRect, SAFE_RANGES.searchResult), signal)
    }
    await this.deps.input.pause(900, 1300, signal)

    this.cached = null
    const opened = await this.freshObservation(signal, options)
    if (!titleMatches(opened.observation.conversationTitle, name)) {
      throw new Error(`打开会话后校验失败，当前会话为「${opened.observation.conversationTitle || '未知'}」`)
    }
    return opened
  }

  private async performAction(id: string, action: TaskAction, signal: AbortSignal, opened: CachedObservation): Promise<void> {
    if (action.type === 'text') {
      return this.typeIntoInput(signal, () => this.deps.input.paste(action.text, signal), opened)
    } else {
      const path = await this.deps.files.resolve(id, action, signal)
      return this.typeIntoInput(signal, () => action.type === 'file'
        ? this.deps.input.pasteFile(path, signal)
        : this.deps.input.pasteImage(path, signal), opened)
    }
  }
}
