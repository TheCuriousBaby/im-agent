// 输入控制器：在输入后端之上组合点击、剪贴板粘贴与发送键序列，并在每一步响应取消信号。
import type { Point } from '../../shared/types'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Settings } from '../../shared/settings'
import type { InputBackend } from './inputBackend'
import { AbortedError } from '../abort'
import { randomInt } from './humanize'

export interface ClipboardPort {
  readText(): string
  writeText(text: string): void
  writeImageFromPath(path: string): void
  writeFileFromPath(path: string, signal?: AbortSignal): Promise<void>
}

export async function writeClipboardFile(path: string, signal?: AbortSignal): Promise<void> {
  await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:IM_AGENT_CLIPBOARD_FILE -ErrorAction Stop'
  ], { env: { ...process.env, IM_AGENT_CLIPBOARD_FILE: path }, windowsHide: true, signal })
}

export type SendKeysMode = Settings['input']['sendKeys']

export class InputController {
  constructor(
    private readonly backend: InputBackend,
    private readonly clipboard: ClipboardPort,
    private readonly humanize: () => boolean
  ) {}

  private check(signal?: AbortSignal): void {
    if (signal?.aborted) throw new AbortedError()
  }

  async pause(minMs: number, maxMs: number, signal?: AbortSignal): Promise<void> {
    this.check(signal)
    const ms = this.humanize() ? randomInt(minMs, maxMs) : Math.min(minMs, 30)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms)
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          reject(new AbortedError())
        },
        { once: true }
      )
    })
    this.check(signal)
  }

  async clickAt(point: Point, signal?: AbortSignal, beforeClick?: () => Promise<void>): Promise<void> {
    this.check(signal)
    await this.backend.moveTo(point, this.humanize())
    await this.pause(80, 200, signal)
    if (beforeClick) await beforeClick()
    this.check(signal)
    await this.backend.click('left')
    await this.pause(50, 150, signal)
  }

  // 把文本写入剪贴板并粘贴，结束后恢复原剪贴板内容
  async paste(text: string, signal?: AbortSignal, beforePaste?: () => Promise<void>): Promise<void> {
    this.check(signal)
    const previous = this.clipboard.readText()
    try {
      this.clipboard.writeText(text)
      await this.pause(200, 300, signal)
      if (beforePaste) await beforePaste()
      this.check(signal)
      await this.backend.keyTap('v', ['control'])
      await this.pause(300, 500, signal)
    } finally {
      this.clipboard.writeText(previous)
    }
  }

  // 把图片文件写入剪贴板并粘贴，结束后恢复原文本内容
  async pasteImage(path: string, signal?: AbortSignal): Promise<void> {
    await this.pasteAttachment(() => this.clipboard.writeImageFromPath(path), signal)
  }

  async pasteFile(path: string, signal?: AbortSignal, before?: () => Promise<void>): Promise<void> {
    await this.pasteAttachment(() => this.clipboard.writeFileFromPath(path, signal), signal, before)
  }

  private async pasteAttachment(write: () => void | Promise<void>, signal?: AbortSignal, before?: () => Promise<void>): Promise<void> {
    this.check(signal)
    const previous = this.clipboard.readText()
    try {
      await write()
      await this.pause(300, 450, signal)
      if (before) await before()
      this.check(signal)
      await this.backend.keyTap('v', ['control'])
      await this.pause(900, 1400, signal)
    } finally {
      this.clipboard.writeText(previous)
    }
  }

  async sendKeys(mode: SendKeysMode, signal?: AbortSignal, beforeAdditionalKey?: () => Promise<void>): Promise<void> {
    this.check(signal)
    if (mode === 'enter') {
      await this.backend.keyTap('enter')
    } else if (mode === 'ctrl-enter') {
      await this.backend.keyTap('enter', ['control'])
    } else {
      await this.backend.keyTap('enter')
      await this.pause(100, 140, signal)
      if (beforeAdditionalKey) await beforeAdditionalKey()
      this.check(signal)
      await this.backend.keyTap('enter', ['control'])
      await this.pause(50, 90, signal)
      if (beforeAdditionalKey) await beforeAdditionalKey()
      this.check(signal)
      await this.backend.keyTap('backspace')
    }
  }

  async hotkey(key: string, modifiers: string[], signal?: AbortSignal): Promise<void> {
    this.check(signal)
    await this.backend.keyTap(key, modifiers)
  }

  async selectAll(signal?: AbortSignal): Promise<void> {
    await this.hotkey('a', ['control'], signal)
  }

  async clearInput(signal?: AbortSignal): Promise<void> {
    await this.selectAll(signal)
    await this.pause(60, 120, signal)
    await this.backend.keyTap('backspace')
  }
}
