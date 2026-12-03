// 保存待执行队列、执行中任务标记和最近七天的任务终态。
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TaskMessage, TaskReport } from '../../shared/types'

type RunningTask = Pick<TaskMessage, 'id' | 'source'>
type StoredReport = Omit<TaskReport, 'taskId'> & { id: string }
interface QueueSnapshot {
  queued: TaskMessage[]
  running: RunningTask | null
}

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const MAX_REPORTS = 5000

function persistent(task: TaskMessage): boolean {
  return task.source === 'remote-ws' || task.source === 'local-api'
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file + '.tmp', JSON.stringify(value), 'utf8')
  renameSync(file + '.tmp', file)
}

export class TaskStore {
  private readonly stateFile: string
  private readonly queueFile: string
  private reports: StoredReport[]
  private snapshot: QueueSnapshot

  constructor(userData: string, private readonly now: () => number = Date.now) {
    this.stateFile = join(userData, 'task-state.json')
    this.queueFile = join(userData, 'task-queue.json')
    this.reports = existsSync(this.stateFile) ? JSON.parse(readFileSync(this.stateFile, 'utf8')) : []
    this.snapshot = existsSync(this.queueFile)
      ? JSON.parse(readFileSync(this.queueFile, 'utf8'))
      : { queued: [], running: null }
    this.prune()
  }

  get queued(): readonly TaskMessage[] {
    return this.snapshot.queued
  }

  get running(): RunningTask | null {
    return this.snapshot.running
  }

  private prune(): void {
    const cutoff = this.now() - RETENTION_MS
    if (this.reports.length > MAX_REPORTS || this.reports.some((r) => r.finishedAt < cutoff)) {
      this.saveReports(this.reports)
    }
  }

  private saveReports(reports: StoredReport[]): void {
    const cutoff = this.now() - RETENTION_MS
    const retained = reports.filter((r) => r.finishedAt >= cutoff)
      .sort((a, b) => a.finishedAt - b.finishedAt).slice(-MAX_REPORTS)
    writeJson(this.stateFile, retained)
    this.reports = retained
  }

  lookup(id: string): TaskReport | undefined {
    this.prune()
    const stored = this.reports.find((r) => r.id === id)
    if (!stored) return undefined
    const { id: taskId, ...fields } = stored
    return { taskId, ...fields }
  }

  record(report: TaskReport): void {
    const { taskId: id, ...fields } = report
    this.saveReports([...this.reports, { id, ...fields }])
    if (this.running?.id === id) this.clearRunning()
  }

  private update(queued: TaskMessage[], running: RunningTask | null, persist: boolean): void {
    if (persist) writeJson(this.queueFile, { queued: queued.filter(persistent), running })
    this.snapshot = { queued, running }
  }

  enqueue(task: TaskMessage): void {
    this.update([...this.queued, task], this.running, persistent(task))
  }

  begin(): TaskMessage {
    const [task, ...queued] = this.queued
    this.update(queued, { id: task.id, source: task.source }, true)
    return task
  }

  clearRunning(): void {
    this.update(this.snapshot.queued, null, true)
  }
}
