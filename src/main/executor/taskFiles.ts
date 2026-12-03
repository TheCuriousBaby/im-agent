// 把任务附件准备为本机文件，并在任务结束时清理该任务的临时目录。
import { mkdirSync, rmSync } from 'node:fs'
import { copyFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { TaskAction } from '../../shared/types'

type Attachment = Exclude<TaskAction, { type: 'text' }>
const MAX_BYTES = 50 * 1024 * 1024

function checkSize(bytes: number): void {
  if (bytes > MAX_BYTES) throw new Error('任务附件超过 50 MB')
}

async function download(url: string, signal: AbortSignal): Promise<Buffer> {
  const response = await fetch(url, { signal })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`下载任务附件失败：HTTP ${response.status}`)
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    checkSize(Number(response.headers.get('content-length')))
    while (true) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, bytes)
      bytes += value.byteLength
      checkSize(bytes)
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
}

export class TaskFiles {
  constructor(private readonly userData: string) {}

  private directory(id: string): string {
    const segment = id.replace(/[%<>:"/\\|?*\x00-\x1f]|[. ]+$/g, (match) =>
      Array.from(match, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''))
    return join(this.userData, 'task-files', segment)
  }

  async resolve(id: string, action: Attachment, signal: AbortSignal): Promise<string> {
    const name = action.type === 'file' && action.name ? basename(action.name) : undefined
    if (action.path && (!name || name === basename(action.path))) return action.path
    const dir = this.directory(id)
    mkdirSync(dir, { recursive: true })
    if (action.path) {
      const path = join(dir, name!)
      await copyFile(action.path, path)
      return path
    }
    const urlName = action.url && basename(decodeURIComponent(new URL(action.url).pathname))
    const path = join(dir, name || urlName || (action.type === 'image' ? 'image.png' : 'attachment'))
    const data = action.url ? await download(action.url, signal) : Buffer.from(action.data!, 'base64')
    checkSize(data.length)
    await writeFile(path, data, { signal })
    return path
  }

  clean(id: string): void {
    rmSync(this.directory(id), { recursive: true, force: true })
  }
}
