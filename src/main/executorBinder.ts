// 按设置的窗口标题启动执行引擎，并在尚未找到窗口时每五秒重新枚举。
import type { Settings } from '../shared/settings'
import { setTimeout as sleep } from 'node:timers/promises'
import type { TargetWindow } from '../shared/types'

export class ExecutorBinder {
  private search?: AbortController

  constructor(
    private readonly list: () => Promise<TargetWindow[]>,
    private readonly running: () => boolean,
    private readonly start: (target: TargetWindow) => void
  ) {}

  stop(): void {
    this.search?.abort()
  }

  async apply({ mode, targetTitle }: Settings['engine']): Promise<void> {
    this.stop()
    if (mode !== 'executor' || !targetTitle || this.running()) return
    const search = new AbortController()
    this.search = search
    while (!this.running()) {
      const windows = await this.list()
      if (search.signal.aborted || this.running()) return
      const match = windows.find((window) => window.title.toLowerCase().includes(targetTitle.toLowerCase()))
      if (match) {
        this.start(match)
        return
      }
      try {
        await sleep(5000, undefined, { signal: search.signal })
      } catch (error) {
        if (search.signal.aborted) return
        throw error
      }
    }
  }
}
