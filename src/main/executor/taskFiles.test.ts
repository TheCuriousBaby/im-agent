// 验证附件下载、解码、命名、大小上限和临时目录清理。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { TaskFiles } from './taskFiles'

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'im-agent-files-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, files: new TaskFiles(dir), signal: new AbortController().signal }
}

test('路径保留原名，指定文件名时复制文件，清理只删除任务目录', async (t) => {
  const { dir, files, signal } = setup(t)
  const path = join(dir, 'source.txt')
  writeFileSync(path, '你好')
  assert.equal(await files.resolve('a', { type: 'image', path }, signal), path)
  const renamed = await files.resolve('a', { type: 'file', path, name: '新.txt' }, signal)
  assert.equal(renamed, join(dir, 'task-files', 'a', '新.txt'))
  assert.equal(readFileSync(renamed, 'utf8'), '你好')
  files.clean('a')
  assert.equal(existsSync(renamed), false)
  assert.ok(existsSync(path))
})

test('URL 使用末段文件名，base64 使用指定名或默认名', async (t) => {
  const { dir, files, signal } = setup(t)
  t.mock.method(globalThis, 'fetch', async () => new Response('内容'))
  const downloaded = await files.resolve('b', { type: 'file', url: 'http://localhost/%E4%B8%AD.txt?v=1' }, signal)
  assert.equal(downloaded, join(dir, 'task-files', 'b', '中.txt'))
  assert.equal(readFileSync(downloaded, 'utf8'), '内容')
  for (const name of [undefined, '说明.txt']) {
    const decoded = await files.resolve('b', { type: 'file', data: 'YWJj', name }, signal)
    assert.equal(decoded, join(dir, 'task-files', 'b', name ?? 'attachment'))
    assert.equal(readFileSync(decoded, 'utf8'), 'abc')
  }
})

test('下载失败、声明超限或分块累计超限时抛错', async (t) => {
  const { files, signal } = setup(t)
  const chunk = new Uint8Array(1024 * 1024)
  const responses = [
    new Response(null, { status: 404 }),
    new Response('x', { headers: { 'content-length': String(50 * chunk.length + 1) } }),
    new Response(new ReadableStream({ pull(controller) { controller.enqueue(chunk) } }))
  ]
  t.mock.method(globalThis, 'fetch', async () => responses.shift())
  const resolve = () => files.resolve('c', { type: 'image', url: 'http://localhost/a.png' }, signal)
  await assert.rejects(resolve, /404/)
  await assert.rejects(resolve, /50 MB/)
  await assert.rejects(resolve, /50 MB/)
})
