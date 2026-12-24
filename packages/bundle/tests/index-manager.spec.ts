import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { execFileSync } from 'node:child_process'
import { changeIndexState, commitWithIsolatedIndex, onBookCommit, readIndexState, searchFinalized, withBookWrite, writeBatchAtomic, type EmbeddingProvider } from '@webnovel/core'
import { removeSync } from '../../core/src/repo/remove'
import { BookIndexManager, type IndexBook } from '../src/indexing/manager'
import { bookGitWatchPaths } from '../src/indexing/git'

let workspace: string
let book: IndexBook
const managers: BookIndexManager[] = []
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-index-manager-'))
  book = { root: path.join(workspace, '测试作品'), bookId: 'manager-book', name: '测试作品', workspace }
  put('作品契约/契约.md', '---\n书id: manager-book\n---\n测试作品')
  put('定稿/卷01/0001-开篇.md', '第一章原文')
  git('init', '--quiet')
  git('config', 'user.name', 'Index Test')
  git('config', 'user.email', 'index@example.invalid')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'core.autocrlf', 'false')
  commit('initial')
})
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close()
  removeSync(workspace)
})
const git = (...args: string[]) => execFileSync('git', args, { cwd: book.root, encoding: 'utf8', windowsHide: true })
function put(relative: string, content: string) {
  const file = path.join(book.root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content)
}
function commit(message: string) { git('add', '.'); git('commit', '--quiet', '-m', message); return git('rev-parse', 'HEAD').trim() }
function client(run: EmbeddingProvider['embed'] = async inputs => inputs.map(() => [1, 0])): EmbeddingProvider {
  return { metadata: { provider: 'fixture', model: 'fixture', dimensions: 2, revision: 'v1', batchSize: 1 }, embed: run, embedBatch: run }
}
function manager(
  provider: EmbeddingProvider,
  notify?: ConstructorParameters<typeof BookIndexManager>[0]['notify'],
  workspaces: () => readonly string[] = () => [workspace],
) {
  const result = new BookIndexManager({ getProvider: () => provider, workspaces, pollMs: 50, debounceMs: 5, retry: { maxRetries: 0 }, notify })
  managers.push(result); return result
}
async function ready(head = git('rev-parse', 'HEAD').trim()) {
  await vi.waitFor(() => expect(readIndexState(book.root)).toMatchObject({ phase: 'ready', indexedHead: head }), { timeout: 8000, interval: 30 })
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
function duplicateBook(): IndexBook {
  const duplicate = { ...book, root: path.join(workspace, '副本作品'), name: '副本作品' }
  fs.mkdirSync(path.join(duplicate.root, '作品契约'), { recursive: true })
  fs.writeFileSync(path.join(duplicate.root, '作品契约/契约.md'), '---\n书id: manager-book\n---\n副本作品')
  fs.mkdirSync(path.join(duplicate.root, '定稿/卷01'), { recursive: true })
  fs.writeFileSync(path.join(duplicate.root, '定稿/卷01/0001-副本.md'), '副本正文')
  return duplicate
}

describe('Git 驱动的后台索引', () => {
  it.each(['queued', 'disabled', 'paused'] as const)('新扫描重复书 ID 不启动任何一书或发送通知，保留开关：%s', async phase => {
    const duplicate = duplicateBook()
    const auto = phase !== 'disabled', paused = phase === 'paused'
    const error = { code: 'http-error', message: '既有诊断', retryable: false }
    for (const root of [book.root, duplicate.root]) await changeIndexState(root, state => ({ ...state, generation: 3, auto, paused, phase,
      notice: { id: 'pending-notice', generation: 3, error, attempts: 1, completed: 0, total: 1, sessionId: 'owner' } }))
    const embed = vi.fn<EmbeddingProvider['embed']>(async inputs => inputs.map(() => [1, 0]))
    const notify = vi.fn(async () => true)
    const runtime = manager(client(embed), notify)
    await runtime.refresh()
    for (const item of [book, duplicate]) {
      expect(await runtime.status(item)).toMatchObject({ phase: 'failed', auto, paused, lastError: { code: 'duplicate-book-id' } })
      await expect(runtime.control(item, 'enable', 'owner')).rejects.toThrow(/书id.*重复|重复.*书id/)
      expect(readIndexState(item.root)).toMatchObject({ generation: 3, phase, auto, paused, notice: { id: 'pending-notice' } })
      expect(readIndexState(item.root).notice?.delivered).toBeUndefined()
    }
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(embed).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('已跟踪书在向量等待时出现重复 ID，未经轮询也拒绝旧发布；恢复唯一后继续原任务', async () => {
    const entered = deferred<void>(), late = deferred<readonly (readonly number[])[]>()
    let calls = 0
    const embed = vi.fn<EmbeddingProvider['embed']>(async inputs => { if (++calls === 1) { entered.resolve(); return late.promise }; return inputs.map(() => [1, 0]) })
    const notify = vi.fn(async () => true)
    const runtime = new BookIndexManager({ getProvider: () => provider, pollMs: 60_000, debounceMs: 5, notify })
    const provider = client(embed)
    managers.push(runtime)
    await runtime.control(book, 'enable', 'owner')
    await entered.promise
    const original = readIndexState(book.root)
    const duplicate = duplicateBook()
    late.resolve([[1, 0]])
    await vi.waitFor(() => expect(fs.existsSync(path.join(book.root, '.webnovel/finalized-search.worker.lock'))).toBe(false), { timeout: 8000, interval: 30 })
    expect(readIndexState(book.root)).toMatchObject({ auto: true, paused: false, generation: original.generation, completedChunks: 0 })
    expect(await runtime.status(book)).toMatchObject({ phase: 'failed', lastError: { code: 'duplicate-book-id' } })
    expect(notify).not.toHaveBeenCalled()
    expect(embed).toHaveBeenCalledTimes(1)
    fs.unlinkSync(path.join(duplicate.root, '作品契约/契约.md'))
    await runtime.refresh()
    await ready()
    expect(embed).toHaveBeenCalledTimes(2)
    expect(readIndexState(book.root)).toMatchObject({ auto: true, paused: false, completedChunks: 1 })
  })

  it.each(['enabled', 'disabled', 'paused'] as const)('缓存自动隔离后清除完成状态，只恢复原自动任务：%s', async mode => {
    const embed = vi.fn<EmbeddingProvider['embed']>(async inputs => inputs.map(() => [1, 0]))
    const provider = client(embed)
    const segment = vi.fn(async (paragraphs: readonly string[]) => [paragraphs.length])
    const scenes = { metadata: { provider: 'fixture', model: 'scene', revision: 'v1' }, segment }
    const original = new BookIndexManager({ getProvider: () => provider, getSceneProvider: () => scenes, debounceMs: 5, pollMs: 60_000 })
    managers.push(original)
    await original.control(book, 'enable', 'owner')
    await ready()
    if (mode !== 'enabled') await original.control(book, mode === 'paused' ? 'pause' : 'disable', 'owner')
    await original.close()
    const before = readIndexState(book.root)
    const sceneBytes = fs.readFileSync(path.join(book.root, '.webnovel/finalized-scenes.json'))
    fs.writeFileSync(path.join(book.root, '.webnovel/finalized-search.sqlite'), 'broken SQLite cache')
    const query = await searchFinalized(book.root, { query: '原文', provider })
    const phase = mode === 'enabled' ? 'queued' : mode
    expect(query).toMatchObject({ ok: true, mode: 'keyword', index: { ready: false, missing: 1, phase } })
    expect(readIndexState(book.root)).toMatchObject({ generation: before.generation + 1, phase,
      auto: before.auto, paused: before.paused, completedChunks: 0, completedChapters: 0, generated: 0, reused: 0, recipientSession: 'owner' })
    expect(readIndexState(book.root).indexedHead).toBeUndefined()
    expect(readIndexState(book.root).fingerprint).toBeUndefined()
    expect(fs.readdirSync(path.join(book.root, '.webnovel')).filter(name => name.includes('.invalid-'))).toHaveLength(1)
    expect(embed.mock.calls.map(call => call[1])).toEqual(['document'])
    expect(fs.readFileSync(path.join(book.root, '.webnovel/finalized-scenes.json'))).toEqual(sceneBytes)
    const recoveredGeneration = readIndexState(book.root).generation
    await searchFinalized(book.root, { query: '原文', provider })
    expect(readIndexState(book.root).generation).toBe(recoveredGeneration)
    const restarted = new BookIndexManager({ getProvider: () => provider, getSceneProvider: () => scenes, workspaces: () => [workspace], debounceMs: 5, pollMs: 60_000 })
    managers.push(restarted)
    expect(await restarted.status(book)).toMatchObject({ phase, completedChunks: 0 })
    await restarted.refresh()
    if (mode === 'enabled') {
      await ready()
      expect(embed.mock.calls.map(call => call[1])).toEqual(['document', 'document'])
      expect(readIndexState(book.root).generation).toBe(recoveredGeneration)
      expect(segment).toHaveBeenCalledTimes(1)
    } else {
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(embed).toHaveBeenCalledTimes(1)
      expect(readIndexState(book.root)).toMatchObject({ phase, generation: recoveredGeneration })
    }
  }, 15_000)

  it('重启后发现新启用的场景配置；换模型和向量重建复用边界', async () => {
    const embedding = client()
    const old = manager(embedding)
    await old.control(book, 'enable', 'owner')
    await ready()
    await old.close()
    const segment = vi.fn(async (paragraphs: readonly string[]) => [paragraphs.length])
    let scenes = { metadata: { provider: 'fixture', model: 'scene', revision: 'v1' }, segment }
    const runtime = new BookIndexManager({ getProvider: () => embedding, getSceneProvider: () => scenes, workspaces: () => [workspace], pollMs: 50, debounceMs: 5 })
    managers.push(runtime)
    await runtime.refresh()
    await vi.waitFor(() => expect(readIndexState(book.root)).toMatchObject({ phase: 'ready', scenes: { completed: 1 } }), { timeout: 8000 })
    expect(segment).toHaveBeenCalledTimes(1)
    scenes = { ...scenes, metadata: { ...scenes.metadata, model: 'new-model', revision: 'v2' } }
    await runtime.refresh()
    await ready()
    expect(segment).toHaveBeenCalledTimes(1)
    await runtime.control(book, 'rebuild', 'owner')
    await ready()
    expect(segment).toHaveBeenCalledTimes(1)
    await runtime.control(book, 'rescan-scenes', 'owner', 1)
    await ready()
    expect(segment).toHaveBeenCalledTimes(2)
  }, 15_000)

  it('默认停用，启用后覆盖手工提交，设计提交不重复嵌入', async () => {
    const embed = vi.fn<EmbeddingProvider['embed']>(async inputs => inputs.map(() => [1, 0]))
    const runtime = manager(client(embed))
    await runtime.refresh()
    expect(embed).not.toHaveBeenCalled()
    await runtime.control(book, 'enable', 'owner')
    await ready()
    expect(embed).toHaveBeenCalledTimes(1)
    put('定稿/卷01/0002-新章.md', '第二章原文')
    const next = commit('external chapter')
    await ready(next)
    expect(embed).toHaveBeenCalledTimes(2)
    expect(embed.mock.calls[1]![0][0]!.text).toBe('第二章原文')
    put('大纲/故事骨架.md', '只是设计更新')
    const design = commit('design only')
    await ready(design)
    expect(embed).toHaveBeenCalledTimes(2)
    fs.unlinkSync(path.join(book.root, '定稿/卷01/0002-新章.md'))
    await ready(commit('delete chapter'))
    expect(readIndexState(book.root).chunks).toBe(1)
    expect(embed).toHaveBeenCalledTimes(2)
  }, 20_000)

  it('后台 API 挂起不妨碍 Git 提交，提交观察者故障不改变提交结果', async () => {
    const entered = deferred<void>(), response = deferred<readonly (readonly number[])[]>()
    const runtime = manager(client(async () => { entered.resolve(); return response.promise }))
    await runtime.control(book, 'enable', 'owner')
    await entered.promise
    const observed: string[][] = []
    const off = onBookCommit(event => { observed.push([...event.paths]); throw new Error('observer failure') })
    try {
      const result = withBookWrite(book.root, () => {
        writeBatchAtomic(book.root, [{ relPath: '大纲/故事骨架.md', content: '作者保存仍可完成' }])
        return commitWithIsolatedIndex(book.root, ['大纲/故事骨架.md'], 'design: while embedding')
      })
      expect(result.status).toBe(0)
      await Promise.resolve()
      expect(observed).toEqual([['大纲/故事骨架.md']])
      expect(fs.existsSync(path.join(book.root, '.webnovel/book.lock'))).toBe(false)
    } finally { off(); response.resolve([[1, 0]]) }
    await ready()
  }, 15_000)

  it('移除工作区或附加目录后核销书目跟踪与图谱，后续提交不再触发嵌入', async () => {
    const extraWs = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-index-removed-'))
    const extraBookRoot = path.join(extraWs, '附加书')
    fs.mkdirSync(path.join(extraBookRoot, '作品契约'), { recursive: true })
    fs.mkdirSync(path.join(extraBookRoot, '定稿/卷01'), { recursive: true })
    fs.writeFileSync(path.join(extraBookRoot, '作品契约/契约.md'), '---\n书id: extra-book\n---\n\n# 附加书\n')
    fs.writeFileSync(path.join(extraBookRoot, '定稿/卷01/0001-甲.md'), '附加书第一章。')
    const gitExtra = (...args: string[]) => execFileSync('git', args, { cwd: extraBookRoot, encoding: 'utf8', windowsHide: true })
    gitExtra('init', '--quiet')
    gitExtra('config', 'user.name', 'Test'); gitExtra('config', 'user.email', 'test@example.com'); gitExtra('config', 'commit.gpgsign', 'false'); gitExtra('config', 'core.autocrlf', 'false')
    gitExtra('add', '.'); gitExtra('commit', '--quiet', '-m', 'init extra')
    let activeWorkspaces = [workspace, extraWs]
    const embed = vi.fn<EmbeddingProvider['embed']>(async inputs => inputs.map(() => [1, 0]))
    const provider = client(embed)
    const runtime = new BookIndexManager({
      getProvider: () => provider,
      workspaces: () => activeWorkspaces,
      pollMs: 60_000,
      debounceMs: 5,
      retry: { maxRetries: 0 },
    })
    managers.push(runtime)
    try {
      const extraBook: IndexBook = { root: extraBookRoot, bookId: 'extra-book', name: '附加书', workspace: extraWs }
      await runtime.refresh()
      await runtime.control(extraBook, 'enable', 'owner')
      await vi.waitFor(() => expect(readIndexState(extraBookRoot).phase).toBe('ready'), { timeout: 8000 })
      const callsBeforeRemove = embed.mock.calls.length
      // 移除附加目录后刷新，核销该书目并关闭监听
      activeWorkspaces = [workspace]
      await runtime.refresh()
      // 附加书后续新提交不得再触发自动嵌入
      fs.writeFileSync(path.join(extraBookRoot, '定稿/卷01/0002-乙.md'), '附加书第二章。')
      gitExtra('add', '.'); gitExtra('commit', '--quiet', '-m', 'after remove')
      await runtime.refresh()
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(embed.mock.calls.length).toBe(callsBeforeRemove)
      // 已移除工作区的旧 control 必须拒绝且不得重新跟踪
      await expect(runtime.control(extraBook, 'enable', 'owner')).rejects.toThrow(/移出当前工作范围/)
    } finally {
      await runtime.close()
      removeSync(extraWs)
    }
  }, 15_000)

  it('并发 refresh 期间移除工作区或目录被 junction 重定向后仍完整核销旧键与监听', async () => {
    const extraWs = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-index-redirect-'))
    const redirectTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-index-target-'))
    const extraBookRoot = path.join(extraWs, '重指书')
    fs.mkdirSync(path.join(extraBookRoot, '作品契约'), { recursive: true })
    fs.mkdirSync(path.join(extraBookRoot, '定稿/卷01'), { recursive: true })
    fs.writeFileSync(path.join(extraBookRoot, '作品契约/契约.md'), '---\n书id: redirect-book\n---\n\n# 重指书\n')
    fs.writeFileSync(path.join(extraBookRoot, '定稿/卷01/0001-甲.md'), '重指书第一章。')
    const gitExtra = (...args: string[]) => execFileSync('git', args, { cwd: extraBookRoot, encoding: 'utf8', windowsHide: true })
    gitExtra('init', '--quiet')
    gitExtra('config', 'user.name', 'Test'); gitExtra('config', 'user.email', 'test@example.com'); gitExtra('config', 'commit.gpgsign', 'false'); gitExtra('config', 'core.autocrlf', 'false')
    gitExtra('add', '.'); gitExtra('commit', '--quiet', '-m', 'init redirect')
    let activeWorkspaces = [workspace, extraWs]
    const entered = deferred<void>(), release = deferred<readonly (readonly number[])[]>()
    let holdFirst = false
    const embed = vi.fn<EmbeddingProvider['embed']>(async inputs => {
      if (holdFirst) { holdFirst = false; entered.resolve(); return release.promise }
      return inputs.map(() => [1, 0])
    })
    const provider = client(embed)
    const runtime = new BookIndexManager({
      getProvider: () => provider,
      workspaces: () => activeWorkspaces,
      pollMs: 60_000,
      debounceMs: 5,
      retry: { maxRetries: 0 },
    })
    managers.push(runtime)
    try {
      const extraBook: IndexBook = { root: extraBookRoot, bookId: 'redirect-book', name: '重指书', workspace: extraWs }
      await runtime.refresh()
      await runtime.control(extraBook, 'enable', 'owner')
      await vi.waitFor(() => expect(readIndexState(extraBookRoot).phase).toBe('ready'), { timeout: 8000 })
      // 并发 refresh：第一次正在进行时移除 extraWs 并触发第二次 refresh，不得漏掉核销
      const firstRefresh = runtime.refresh()
      activeWorkspaces = [workspace]
      const secondRefresh = runtime.refresh()
      await Promise.all([firstRefresh, secondRefresh])
      // 即使此时原目录已被清空并重定向为指向 redirectTarget 的 junction，原书已被彻底核销且可安全删除目录（无残留 watcher 句柄）
      removeSync(extraWs)
      fs.symlinkSync(redirectTarget, extraWs, process.platform === 'win32' ? 'junction' : 'dir')
      await runtime.refresh()
      expect((runtime as unknown as { books: Map<string, unknown> }).books.has(extraBookRoot)).toBe(false)
      // 在途 control 期间工作区被移除时，control 必须拒绝且不得把已移除书目重新插回 books
      fs.unlinkSync(extraWs)
      fs.mkdirSync(path.join(extraBookRoot, '作品契约'), { recursive: true })
      fs.mkdirSync(path.join(extraBookRoot, '定稿/卷01'), { recursive: true })
      fs.writeFileSync(path.join(extraBookRoot, '作品契约/契约.md'), '---\n书id: redirect-book\n---\n\n# 重指书\n')
      fs.writeFileSync(path.join(extraBookRoot, '定稿/卷01/0001-甲.md'), '重指书重构第一章。')
      gitExtra('init', '--quiet')
      gitExtra('config', 'user.name', 'Test'); gitExtra('config', 'user.email', 'test@example.com'); gitExtra('config', 'commit.gpgsign', 'false'); gitExtra('config', 'core.autocrlf', 'false')
      gitExtra('add', '.'); gitExtra('commit', '--quiet', '-m', 'reinit')
      activeWorkspaces = [workspace, extraWs]
      await runtime.refresh()
      holdFirst = true
      await runtime.control(extraBook, 'enable', 'owner')
      await entered.promise
      const pendingControl = runtime.control(extraBook, 'update', 'owner')
      activeWorkspaces = [workspace]
      await runtime.refresh()
      release.resolve([[1, 0]])
      await expect(pendingControl).rejects.toThrow(/移出当前工作范围/)
      expect((runtime as unknown as { books: Map<string, unknown> }).books.has(extraBookRoot)).toBe(false)
      // 移出工作区并重定向到未登记目录 B 后，旧 status / control / graphs.control 均不得跟踪 B，活动根为空再 refresh 也不触发索引或图谱
      const unregisteredWs = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-index-unreg-'))
      const unregBookRoot = path.join(unregisteredWs, '未登记书')
      fs.mkdirSync(path.join(unregBookRoot, '作品契约'), { recursive: true })
      fs.mkdirSync(path.join(unregBookRoot, '定稿/卷01'), { recursive: true })
      fs.writeFileSync(path.join(unregBookRoot, '作品契约/契约.md'), '---\n书id: unreg-book\n---\n\n# 未登记书\n')
      fs.writeFileSync(path.join(unregBookRoot, '定稿/卷01/0001-甲.md'), '未登记书正文。')
      const gitUnreg = (...args: string[]) => execFileSync('git', args, { cwd: unregBookRoot, encoding: 'utf8', windowsHide: true })
      gitUnreg('init', '--quiet')
      gitUnreg('config', 'user.name', 'Test'); gitUnreg('config', 'user.email', 'test@example.com'); gitUnreg('config', 'commit.gpgsign', 'false'); gitUnreg('config', 'core.autocrlf', 'false')
      gitUnreg('add', '.'); gitUnreg('commit', '--quiet', '-m', 'init unreg')
      await changeIndexState(unregBookRoot, state => ({ ...state, auto: true, phase: 'queued', generation: 1 }))
      const unregBook: IndexBook = { root: unregBookRoot, bookId: 'unreg-book', name: '未登记书', workspace: unregisteredWs }
      const callsBeforeUnreg = embed.mock.calls.length
      try {
        await runtime.status(unregBook)
        await expect(runtime.control(unregBook, 'enable', 'owner')).rejects.toThrow(/移出当前工作范围/)
        await expect(runtime.graphs.control(unregBook, 'build', 'bad-token')).rejects.toThrow(/移出当前工作范围/)
        activeWorkspaces = []
        await runtime.refresh()
        await new Promise(resolve => setTimeout(resolve, 60))
        expect((runtime as unknown as { books: Map<string, unknown> }).books.size).toBe(0)
        expect((runtime.graphs as unknown as { books: Map<string, unknown> }).books.size).toBe(0)
        expect(embed.mock.calls.length).toBe(callsBeforeUnreg)
      } finally {
        removeSync(unregisteredWs)
      }
      // 两次扫描之间经 status 登记的目录在移除后也会完整核销，不残留
      const transientWs = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-index-transient-'))
      const transientBookRoot = path.join(transientWs, '临时书')
      fs.mkdirSync(path.join(transientBookRoot, '作品契约'), { recursive: true })
      fs.mkdirSync(path.join(transientBookRoot, '定稿/卷01'), { recursive: true })
      fs.writeFileSync(path.join(transientBookRoot, '作品契约/契约.md'), '---\n书id: transient-book\n---\n\n# 临时书\n')
      fs.writeFileSync(path.join(transientBookRoot, '定稿/卷01/0001-甲.md'), '临时书正文。')
      const transientBook: IndexBook = { root: transientBookRoot, bookId: 'transient-book', name: '临时书', workspace: transientWs }
      try {
        activeWorkspaces = [transientWs]
        await runtime.status(transientBook)
        expect((runtime as unknown as { books: Map<string, unknown> }).books.size).toBe(1)
        activeWorkspaces = []
        await runtime.refresh()
        expect((runtime as unknown as { books: Map<string, unknown> }).books.size).toBe(0)
        expect((runtime.graphs as unknown as { books: Map<string, unknown> }).books.size).toBe(0)
      } finally {
        removeSync(transientWs)
      }
    } finally {
      await runtime.close()
      try { if (fs.lstatSync(extraWs).isSymbolicLink()) fs.unlinkSync(extraWs); else removeSync(extraWs) } catch { /* ignore */ }
      removeSync(redirectTarget)
    }
  }, 25_000)

  it('首轮刷新等待期间并发移除工作区立即同步核销，不启动旧计时器或索引请求', async () => {
    const extraWs = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-index-race-'))
    const extraBookRoot = path.join(extraWs, '竞态书')
    fs.mkdirSync(path.join(extraBookRoot, '作品契约'), { recursive: true })
    fs.mkdirSync(path.join(extraBookRoot, '定稿/卷01'), { recursive: true })
    fs.writeFileSync(path.join(extraBookRoot, '作品契约/契约.md'), '---\n书id: race-book\n---\n\n# 竞态书\n')
    fs.writeFileSync(path.join(extraBookRoot, '定稿/卷01/0001-甲.md'), '竞态书第一章。')
    const gitRace = (...args: string[]) => execFileSync('git', args, { cwd: extraBookRoot, encoding: 'utf8', windowsHide: true })
    gitRace('init', '--quiet')
    gitRace('config', 'user.name', 'Test'); gitRace('config', 'user.email', 'test@example.com'); gitRace('config', 'commit.gpgsign', 'false'); gitRace('config', 'core.autocrlf', 'false')
    gitRace('add', '.'); gitRace('commit', '--quiet', '-m', 'init race')
    await changeIndexState(extraBookRoot, state => ({ ...state, auto: true, phase: 'queued', generation: 1 }))
    let activeWorkspaces = [extraWs]
    const embed = vi.fn<EmbeddingProvider['embed']>(async inputs => inputs.map(() => [1, 0]))
    const runtime = new BookIndexManager({
      getProvider: () => client(embed),
      workspaces: () => activeWorkspaces,
      pollMs: 60_000,
      debounceMs: 1,
      retry: { maxRetries: 0 },
    })
    managers.push(runtime)
    try {
      const first = runtime.refresh()
      activeWorkspaces = []
      const second = runtime.refresh()
      await Promise.all([first, second])
      await new Promise(resolve => setTimeout(resolve, 60))
      expect((runtime as unknown as { books: Map<string, unknown> }).books.size).toBe(0)
      expect((runtime.graphs as unknown as { books: Map<string, unknown> }).books.size).toBe(0)
      expect(embed).not.toHaveBeenCalled()
    } finally {
      await runtime.close()
      removeSync(extraWs)
    }
  }, 15_000)

  it('暂停和重启保留成功批次，不依赖主 Agent 存活', async () => {
    put('定稿/卷01/0002-次章.md', '第二章原文'); commit('second')
    const entered = deferred<void>(), response = deferred<readonly (readonly number[])[]>()
    let block = true, calls = 0
    const provider = client(async () => {
      calls++
      if (calls === 2 && block) { entered.resolve(); return response.promise }
      return [[1, 0]]
    })
    const original = manager(provider)
    await original.control(book, 'enable', 'owner')
    await entered.promise
    expect(readIndexState(book.root).completedChunks).toBe(1)
    await original.close()
    block = false
    response.resolve([[1, 0]])
    const restarted = manager(provider)
    await restarted.refresh()
    await ready()
    expect(readIndexState(book.root)).toMatchObject({ completedChunks: 2, reused: 1, generated: 1, recipientSession: 'owner' })
    expect(calls).toBe(3)
    await restarted.control(book, 'pause', 'owner')
    put('定稿/卷01/0003-末章.md', '第三章原文'); const newest = commit('while paused')
    await restarted.refresh()
    expect(readIndexState(book.root).phase).toBe('paused')
    expect(calls).toBe(3)
    await restarted.control(book, 'resume', 'owner')
    await ready(newest)
    expect(calls).toBe(4)
  }, 20_000)

  it('失败保留原因及收件会话，恢复收件人后只投递一次', async () => {
    let receiver = false
    const deliveries: string[] = []
    const runtime = manager(client(async () => { throw { code: 'http-error', httpStatus: 401 } }), (_book, notice) => {
      expect(notice.sessionId).toBe('owner-session')
      if (!receiver) return false
      deliveries.push(notice.id); return true
    })
    await runtime.control(book, 'enable', 'owner-session')
    await vi.waitFor(() => expect(readIndexState(book.root).phase).toBe('failed'), { timeout: 8000, interval: 30 })
    expect(readIndexState(book.root).notice?.error.message).toContain('401')
    expect(deliveries).toEqual([])
    receiver = true
    await runtime.refresh()
    await vi.waitFor(() => expect(readIndexState(book.root).notice?.delivered).toBe(true), { timeout: 8000, interval: 30 })
    await runtime.refresh()
    expect(deliveries).toHaveLength(1)
  }, 15_000)

  it('两个运行实例协调同一持久任务，不互相换代或重复请求', async () => {
    const entered = deferred<void>(), response = deferred<readonly (readonly number[])[]>()
    const embed = vi.fn<EmbeddingProvider['embed']>(async () => { entered.resolve(); return response.promise })
    const provider = client(embed)
    const first = manager(provider), second = manager(provider)
    await first.control(book, 'enable', 'owner')
    await entered.promise
    const generation = readIndexState(book.root).generation
    await second.refresh()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(readIndexState(book.root).generation).toBe(generation)
    expect(embed).toHaveBeenCalledTimes(1)
    response.resolve([[1, 0]])
    await ready()
  }, 15_000)

  it('worktree 的 git 文件与共享 refs 均能定位，分支切换刷新来源', async () => {
    const original = book
    const alternateWorkspace = path.join(workspace, 'linked')
    fs.mkdirSync(alternateWorkspace)
    const alternateRoot = path.join(alternateWorkspace, '分支作品')
    git('worktree', 'add', '--quiet', '-b', 'index-side', alternateRoot)
    book = { ...book, root: alternateRoot, workspace: alternateWorkspace }
    expect(fs.lstatSync(path.join(book.root, '.git')).isFile()).toBe(true)
    const watches = await bookGitWatchPaths(book.root)
    expect(watches.some(directory => directory.startsWith(path.join(original.root, '.git')))).toBe(true)
    const embed = vi.fn<EmbeddingProvider['embed']>(async inputs => inputs.map(() => [1, 0]))
    const runtime = manager(client(embed), undefined, () => [workspace, alternateWorkspace])
    await runtime.control(book, 'enable', 'owner')
    await ready()
    put('定稿/卷01/0001-开篇.md', '分支新正文'); const changed = commit('side edit')
    await ready(changed)
    git('checkout', '--quiet', '--detach', 'HEAD~1')
    await ready()
    expect(embed.mock.calls.some(call => call[0][0]?.text === '分支新正文')).toBe(true)
    await runtime.close()
    book = original
    expect(path.resolve(alternateRoot).startsWith(path.resolve(workspace) + path.sep)).toBe(true)
    git('worktree', 'remove', '--force', alternateRoot)
  }, 25_000)
})
