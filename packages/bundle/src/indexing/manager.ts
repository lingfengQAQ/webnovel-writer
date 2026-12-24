import * as fs from 'node:fs'
import {
  canonicalizePath, changeIndexState, embeddingRevision, emptyIndexState, indexFailure, onBookCommit,
  readIndexState, readPersistedIndexAuto, stripPersistedIndexAuto, syncFinalizedIndex, forgetSceneBoundaries,
  type EmbeddingProvider, type SceneProvider, type GraphModelProvider, type IndexAction, type IndexFailure, type IndexNotice, type IndexRetryPolicy, type IndexSyncState,
} from '@webnovel/core'
import { scanBooks } from '../bookshelf'
import { bookGitWatchPaths, bookHead, finalizedChanged } from './git'
import { GraphIndexManager } from './graph-manager'

export interface IndexBook { readonly root: string; readonly bookId: string; readonly name: string; readonly workspace: string }
export interface IndexView extends IndexSyncState { readonly bookId: string; readonly bookName: string; readonly providerConfigured: boolean; readonly sceneConfigured: boolean }
export interface IndexAutoPreference {
  get(): boolean | undefined
  set(enabled: boolean): void | Promise<void>
  migrateIfUnset(): void | Promise<void>
}
export interface IndexManagerOptions {
  readonly getProvider: () => EmbeddingProvider | undefined
  readonly getSceneProvider?: () => SceneProvider | undefined
  readonly getGraphProvider?: () => GraphModelProvider | undefined
  readonly autoPreference?: IndexAutoPreference
  readonly workspaces?: () => readonly string[]
  readonly notify?: (book: IndexBook, notice: IndexNotice) => boolean | Promise<boolean>
  readonly pollMs?: number
  readonly debounceMs?: number
  readonly maxConcurrent?: number
  readonly retry?: Partial<IndexRetryPolicy>
}
interface TrackedBook {
  book: IndexBook
  watchers: fs.FSWatcher[]
  watched: boolean
  probing?: Promise<void>
  active?: { generation: number; controller: AbortController; promise: Promise<void> }
  timer?: ReturnType<typeof setTimeout>
  lastProvider?: EmbeddingProvider
  lastSceneProvider?: SceneProvider
  providerSeen: boolean
  reschedules: number
  delivering: boolean
  controls?: Promise<void>
  localError?: IndexFailure
  identityError?: IndexFailure
}
const resumable = (state: IndexSyncState) => !state.paused && ['queued', 'scanning', 'scenes', 'embedding', 'retrying', 'paused'].includes(state.phase)

/** Book-owned work survives agent inactivity. Only this plugin's lifetime stops its workers. */
export class BookIndexManager {
  readonly graphs: GraphIndexManager
  private readonly books = new Map<string, TrackedBook>()
  private readonly workspaces = new Set<string>()
  private readonly interval: ReturnType<typeof setInterval>
  private readonly offCommit: () => void
  private closing = false
  private refreshing: Promise<void> | undefined
  private refreshAgain = false

  constructor(private readonly options: IndexManagerOptions) {
    this.graphs = new GraphIndexManager(
      options.getGraphProvider ?? (() => undefined),
      workspace => this.isWorkspaceAllowed(workspace),
    )
    this.interval = setInterval(() => { void this.refresh({ fromPoll: true }) }, options.pollMs ?? 5000)
    this.interval.unref()
    this.offCommit = onBookCommit(event => {
      const record = this.books.get(canonicalizePath(event.bookRoot))
      if (record) {
        if (this.isTracked(record)) void this.probe(record, event.sessionId)
      } else {
        void this.refresh()
      }
      void this.graphs.refresh()
    })
  }

  private stateWriteOptions(): { readonly omitAuto?: boolean } | undefined {
    return this.options.autoPreference ? { omitAuto: true } : undefined
  }

  private effectiveAuto(state: IndexSyncState): boolean {
    if (!this.options.autoPreference) return state.auto
    return this.options.autoPreference.get() ?? false
  }

  private async syncAutoPreference(root: string): Promise<void> {
    if (!this.options.autoPreference) return
    const persisted = readPersistedIndexAuto(root)
    if (persisted === undefined) return
    if (this.options.autoPreference.get() === undefined && persisted === true) {
      await this.options.autoPreference.migrateIfUnset()
    }
    await stripPersistedIndexAuto(root)
  }

  addWorkspace(workspace: string): void {
    if (!workspace || this.closing) return
    this.workspaces.add(canonicalizePath(workspace))
    void this.refresh()
  }

  private currentConfiguredRoots(): Set<string> | undefined {
    if (typeof this.options.workspaces !== 'function') return undefined
    let configured: readonly string[] = []
    try { configured = this.options.workspaces() ?? [] } catch { /* Services can be between lifecycle generations. */ }
    return new Set([...this.workspaces, ...configured].filter(Boolean).map(canonicalizePath))
  }

  private isWorkspaceAllowed(workspace: string): boolean {
    const configuredRoots = this.currentConfiguredRoots()
    return configuredRoots === undefined || configuredRoots.has(workspace)
  }

  private isTracked(record: TrackedBook): boolean {
    if (this.closing || this.books.get(record.book.root) !== record) return false
    if (!this.isWorkspaceAllowed(record.book.workspace)) {
      this.untrack(record.book.root)
      return false
    }
    return true
  }

  private reconcileConfiguredWorkspaces(): Set<string> | undefined {
    const configuredRoots = this.currentConfiguredRoots()
    if (configuredRoots === undefined) return undefined
    for (const [bookRoot, record] of [...this.books.entries()]) {
      // 使用 track 时固化的 workspace 键，避免目录被重指向后重新规范化而漏掉核销。
      if (!configuredRoots.has(record.book.workspace)) this.untrack(bookRoot)
    }
    this.graphs.reconcileWorkspaces(configuredRoots)
    return configuredRoots
  }

  private track(book: IndexBook): TrackedBook | undefined {
    const root = canonicalizePath(book.root)
    const ws = canonicalizePath(book.workspace)
    if (!this.isWorkspaceAllowed(ws)) return undefined
    const normalized: IndexBook = { ...book, root, workspace: ws }
    this.graphs.track(normalized)
    let record = this.books.get(root)
    if (!record) {
      record = { book: normalized, watchers: [], watched: false, providerSeen: false, reschedules: 0, delivering: false }
      this.books.set(root, record)
    } else {
      record.book = normalized
    }
    return record
  }

  private untrack(bookRoot: string): void {
    const key = this.books.has(bookRoot) ? bookRoot : canonicalizePath(bookRoot)
    const record = this.books.get(key)
    if (record) {
      if (record.timer) { clearTimeout(record.timer); record.timer = undefined }
      for (const watcher of record.watchers.splice(0)) watcher.close()
      record.watched = false
      record.active?.controller.abort()
      this.books.delete(key)
    }
    this.graphs.untrack(bookRoot)
    if (key !== bookRoot) this.graphs.untrack(key)
  }

  async refresh(options?: { readonly fromPoll?: boolean }): Promise<void> {
    if (this.closing) return
    // 立即同步核销已移出的工作区，防止首轮刷新等待 Git HEAD 期间旧计时器或任务继续启动。
    this.reconcileConfiguredWorkspaces()
    if (this.refreshing) {
      if (options?.fromPoll) return
      this.refreshAgain = true
      await this.refreshing
      if (this.refreshAgain && !this.closing) return this.refresh()
      return
    }
    do {
      this.refreshAgain = false
      const running = this.runRefresh()
      this.refreshing = running
      try { await running } finally { if (this.refreshing === running) this.refreshing = undefined }
    } while (this.refreshAgain && !this.closing)
  }

  private async runRefresh(): Promise<void> {
    if (this.closing) return
    const configuredRoots = this.reconcileConfiguredWorkspaces()
    const roots = configuredRoots ?? new Set([...this.workspaces].filter(Boolean).map(canonicalizePath))
    for (const workspace of roots) {
      if (this.closing || !this.isWorkspaceAllowed(workspace)) continue
      for (const book of scanBooks(workspace)) {
        if (book.bookId) this.track({ ...book, bookId: book.bookId, workspace })
      }
    }
    await Promise.allSettled([...this.books.values()].map(record => this.probe(record)))
    if (!this.closing) await this.graphs.refresh()
  }

  private async watch(record: TrackedBook): Promise<void> {
    if (record.watched || !this.isTracked(record)) return
    record.watched = true
    const dirs = await bookGitWatchPaths(record.book.root)
    if (!this.isTracked(record)) { record.watched = false; return }
    for (const directory of dirs) {
      if (!this.isTracked(record)) return
      try {
        const watcher = fs.watch(directory, { recursive: directory.endsWith('refs'), persistent: false }, (_event, filename) => {
          if (!this.isTracked(record)) { watcher.close(); return }
          const name = filename?.toString().replaceAll('\\', '/')
          if (directory.endsWith('refs') || !name || /^(HEAD|packed-refs|refs)(\/|$)/.test(name)) {
            this.scheduleProbe(record)
          }
        })
        watcher.on('error', () => { watcher.close() })
        record.watchers.push(watcher)
      } catch { /* Periodic HEAD checks and reopen calibration cover missed events. */ }
    }
  }

  private scheduleProbe(record: TrackedBook): void {
    if (!this.isTracked(record) || record.timer) return
    record.timer = setTimeout(() => { record.timer = undefined; void this.probe(record) }, this.options.debounceMs ?? 250)
    record.timer.unref()
  }

  private provider(): EmbeddingProvider | undefined { return this.options.getProvider() }

  /** Re-read identity at dispatch and publication boundaries, not just discovery. */
  private hasIdentity(record: TrackedBook): boolean {
    const matches = scanBooks(record.book.workspace).filter(book => book.bookId === record.book.bookId)
    if (matches.length === 1 && canonicalizePath(matches[0]!.root) === record.book.root) {
      record.identityError = undefined
      return true
    }
    record.identityError = { code: matches.length > 1 ? 'duplicate-book-id' : 'book-identity-changed', retryable: false,
      message: matches.length > 1 ? `当前工作范围书id「${record.book.bookId}」重复，确认唯一后才能继续索引`
        : '书仓身份已变化或不可读取，确认唯一身份后才能继续索引' }
    record.active?.controller.abort()
    if (record.timer) { clearTimeout(record.timer); record.timer = undefined }
    return false
  }

  private requireIdentity(record: TrackedBook): void {
    if (!this.hasIdentity(record)) throw new Error(record.identityError!.message)
  }

  private async probe(record: TrackedBook, sessionId?: string): Promise<void> {
    if (!this.isTracked(record) || !this.hasIdentity(record)) return
    if (record.probing) return record.probing
    const running = (async () => {
      try {
        await this.syncAutoPreference(record.book.root)
        if (!this.isTracked(record)) return
        let state = readIndexState(record.book.root)
        const auto = this.effectiveAuto(state)
        if (record.active && (state.paused || state.generation !== record.active.generation)) record.active.controller.abort()
        await this.deliver(record)
        if (!this.isTracked(record) || (!auto && !resumable(state))) return
        await this.watch(record)
        if (!this.isTracked(record)) return
        let provider: EmbeddingProvider | undefined
        try { provider = this.provider() } catch { /* Configuration is reported by the worker. */ }
        const revision = embeddingRevision(provider)
        let sceneProvider: SceneProvider | undefined
        try { sceneProvider = this.options.getSceneProvider?.() } catch { /* Worker reports configuration errors. */ }
        const changedProvider = record.providerSeen && (provider !== record.lastProvider || sceneProvider !== record.lastSceneProvider)
        const sceneRevision = sceneProvider?.metadata.revision
        const changedScene = sceneRevision !== state.sceneRevision
        record.lastSceneProvider = sceneProvider
        record.providerSeen = true
        record.lastProvider = provider
        const head = await bookHead(record.book.root)
        if (!this.isTracked(record) || !this.hasIdentity(record) || state.paused) return
        const changedHead = head !== state.head
        if (auto && (changedHead || state.phase === 'disabled' || revision !== state.targetRevision || changedProvider || changedScene)) {
          if (changedHead && state.phase === 'ready' && revision === state.targetRevision && !changedProvider && !changedScene
            && !await finalizedChanged(record.book.root, state.indexedHead, head)) {
            if (!this.isTracked(record)) return
            await changeIndexState(record.book.root, latest => {
              if (!this.isTracked(record)) return latest
              this.requireIdentity(record)
              return latest.generation === state.generation ? { ...latest, head, indexedHead: head, updatedAt: Date.now() } : latest
            }, this.stateWriteOptions())
          } else {
            if (!this.isTracked(record)) return
            state = await this.enqueue(record, head, revision, sessionId, sceneRevision)
          }
        }
        if (!this.isTracked(record)) return
        state = readIndexState(record.book.root)
        // Cache recovery queues its own new generation even when HEAD and model
        // are unchanged. Disabled/paused recoveries remain non-resumable.
        if (resumable(state)) this.scheduleRun(record)
        record.localError = undefined
      } catch (error) {
        record.localError = indexFailure(error)
        if (this.isTracked(record)) this.scheduleProbe(record)
      }
    })()
    record.probing = running
    try { await running } finally { record.probing = undefined }
  }

  private async enqueue(record: TrackedBook, head: string | undefined, revision: string | undefined, sessionId?: string, sceneRevision?: string): Promise<IndexSyncState> {
    record.reschedules = 0
    const next = await changeIndexState(record.book.root, state => {
      if (!this.isTracked(record)) return state
      this.requireIdentity(record)
      const auto = this.effectiveAuto(state)
      if (!auto || state.paused || state.head === head && state.targetRevision === revision && state.sceneRevision === sceneRevision && resumable(state)) return state
      return { ...state, auto, generation: state.generation + 1, phase: 'queued', head, targetRevision: revision, sceneRevision,
        recipientSession: sessionId ?? state.recipientSession, retryAt: undefined, lastError: undefined, notice: undefined, updatedAt: Date.now() }
    }, this.stateWriteOptions())
    if (record.active && record.active.generation !== next.generation) record.active.controller.abort()
    return next
  }

  private scheduleRun(record: TrackedBook, delay = this.options.debounceMs ?? 250): void {
    if (!this.isTracked(record) || record.active || record.timer || record.controls || !this.hasIdentity(record)) return
    record.timer = setTimeout(() => { record.timer = undefined; void this.run(record) }, delay)
    record.timer.unref()
  }

  private async run(record: TrackedBook): Promise<void> {
    if (!this.isTracked(record) || record.active || record.controls || !this.hasIdentity(record)) return
    const activeCount = [...this.books.values()].filter(item => item.active).length
    if (activeCount >= (this.options.maxConcurrent ?? 2)) { this.scheduleRun(record, 500); return }
    let state: IndexSyncState
    try { state = readIndexState(record.book.root) } catch (error) { record.localError = indexFailure(error); return }
    if (!resumable(state)) return
    const controller = new AbortController()
    const generation = state.generation
    const promise = (async () => {
      const result = await syncFinalizedIndex(record.book.root, {
        getProvider: () => {
          if (!this.isTracked(record)) throw new Error('书仓已移出当前工作范围，已取消索引操作')
          this.requireIdentity(record)
          return this.provider()
        }, generation, signal: controller.signal, retry: this.options.retry,
        ...(this.options.getSceneProvider ? {
          getSceneProvider: () => {
            if (!this.isTracked(record)) throw new Error('书仓已移出当前工作范围，已取消索引操作')
            this.requireIdentity(record)
            return this.options.getSceneProvider?.()
          },
        } : {}),
      })
      if (result.ok) record.localError = undefined
      if (!result.ok && this.isTracked(record)) {
        if (result.failure.code === 'index-busy' || result.failure.code === 'book-busy') {
          // Another instance can finish the same persisted generation for us.
          record.localError = result.failure
        } else if (['source-changed', 'provider-changed'].includes(result.failure.code)) {
          record.reschedules++
          if (record.reschedules > 3) await this.fail(record, generation, { code: 'source-unstable', message: '定稿或配置持续变化，已暂停自动尝试，请稳定后重试', retryable: false })
        } else if (!result.state && result.failure.code !== 'cancelled') {
          await this.fail(record, generation, result.failure)
        }
      }
      if (this.isTracked(record)) await this.deliver(record)
    })().catch(error => { record.localError = indexFailure(error) }).finally(() => {
      record.active = undefined
      if (this.isTracked(record)) {
        try { if (resumable(readIndexState(record.book.root))) this.scheduleRun(record, 1000) } catch { /* State error remains visible. */ }
      }
    })
    record.active = { generation, controller, promise }
    await promise
  }

  private async fail(record: TrackedBook, generation: number, failure: IndexFailure): Promise<void> {
    await changeIndexState(record.book.root, state => !this.hasIdentity(record) || state.generation !== generation ? state : ({ ...state, phase: 'failed', lastError: failure,
      updatedAt: Date.now(), notice: { id: `${generation}-${failure.code}`, generation, error: failure, attempts: state.attempt,
        completed: state.completedChunks, total: state.chunks, head: state.head, sessionId: state.recipientSession } }), this.stateWriteOptions())
  }

  private async deliver(record: TrackedBook): Promise<void> {
    if (record.delivering || this.closing || !this.options.notify || !this.hasIdentity(record)) return
    const notice = readIndexState(record.book.root).notice
    if (!notice || notice.delivered || !notice.sessionId) return
    record.delivering = true
    try {
      const delivered = await this.options.notify(record.book, notice)
      if (delivered) await changeIndexState(record.book.root, state => state.notice?.id === notice.id
        ? { ...state, notice: { ...state.notice, delivered: true, deliveryError: undefined } } : state, this.stateWriteOptions())
    } catch {
      await changeIndexState(record.book.root, state => state.notice?.id === notice.id
        ? { ...state, notice: { ...state.notice, deliveryError: '主会话暂时不可用，恢复后重试投递' } } : state, this.stateWriteOptions())
    } finally { record.delivering = false }
  }

  async status(book: IndexBook): Promise<IndexView> {
    const record = this.track(book)
    const root = record ? record.book.root : canonicalizePath(book.root)
    if (record && this.hasIdentity(record)) {
      await this.syncAutoPreference(root)
      if (this.isTracked(record)) void this.probe(record)
    }
    let state: IndexSyncState
    try { state = readIndexState(root) } catch (error) { state = { ...emptyIndexState(), phase: 'failed', lastError: indexFailure(error) } }
    let providerConfigured = false
    try { providerConfigured = !!this.provider() } catch { /* Shown as configuration unavailable. */ }
    return { ...state, auto: this.effectiveAuto(state), ...(record?.localError && !state.lastError ? { lastError: record.localError } : {}),
      ...(record?.identityError ? { phase: 'failed', lastError: record.identityError } as const : {}),
      bookId: book.bookId, bookName: book.name, providerConfigured, sceneConfigured: this.sceneConfigured() }
  }

  private sceneConfigured(): boolean { try { return !!this.options.getSceneProvider?.() } catch { return false } }

  async control(book: IndexBook, action: IndexAction, sessionId: string, chapter?: number): Promise<IndexView> {
    if (!['enable', 'disable', 'update', 'pause', 'resume', 'retry', 'rebuild', 'rescan-scenes'].includes(action)) throw new Error('未知索引操作')
    if (this.closing) throw new Error('索引服务正在关闭，请稍后重试')
    const record = this.track(book)
    if (!record) throw new Error('书仓已移出当前工作范围，已取消索引操作')
    this.requireIdentity(record)
    const operation = (record.controls ?? Promise.resolve()).then(() => this.applyControl(record, action, sessionId, chapter))
    const settled = operation.then(() => {}, () => {})
    record.controls = settled
    try { return await operation }
    finally {
      if (record.controls === settled) {
        record.controls = undefined
        if (this.isTracked(record)) {
          try { if (resumable(readIndexState(record.book.root))) this.scheduleRun(record) } catch { /* Reported by the control. */ }
        }
      }
    }
  }

  private async applyControl(record: TrackedBook, action: IndexAction, sessionId: string, chapter?: number): Promise<IndexView> {
    const assertActive = (): void => {
      if (this.closing) throw new Error('索引服务正在关闭，请稍后重试')
      if (!this.isTracked(record)) throw new Error('书仓已移出当前工作范围，已取消索引操作')
    }
    assertActive()
    this.requireIdentity(record)
    await this.syncAutoPreference(record.book.root)
    assertActive()
    if (record.timer) { clearTimeout(record.timer); record.timer = undefined }
    record.active?.controller.abort()
    // Abort first; wait until its short source snapshot/book lock has been released.
    await record.active?.promise
    assertActive()
    this.requireIdentity(record)
    if (record.timer) { clearTimeout(record.timer); record.timer = undefined }
    if (action === 'rescan-scenes') {
      if (!this.sceneConfigured()) throw new Error('请先启用并配置场景识别模型')
      await forgetSceneBoundaries(record.book.root, chapter)
      assertActive()
    }
    if (action === 'enable') await this.options.autoPreference?.set(true)
    if (action === 'disable') await this.options.autoPreference?.set(false)
    assertActive()
    const head = action === 'pause' || action === 'disable' ? readIndexState(record.book.root).head : await bookHead(record.book.root)
    assertActive()
    let revision: string | undefined
    try { revision = embeddingRevision(this.provider()) } catch { /* Worker reports the invalid configuration. */ }
    await changeIndexState(record.book.root, state => {
      assertActive()
      this.requireIdentity(record)
      const auto = action === 'enable' ? true : action === 'disable' ? false : this.effectiveAuto(state)
      const base = { ...state, auto, generation: state.generation + 1, recipientSession: sessionId, updatedAt: Date.now(), retryAt: undefined, notice: undefined, lastError: undefined }
      if (action === 'pause') return { ...base, paused: true, phase: 'paused' }
      if (action === 'disable') return { ...base, auto: false, paused: false, phase: 'disabled' }
      return { ...base, sceneRevision: this.options.getSceneProvider?.()?.metadata.revision, auto, paused: false, phase: 'queued', head, targetRevision: revision,
        rebuild: action === 'rebuild' || state.rebuild, generated: 0, failed: 0 }
    }, this.stateWriteOptions())
    assertActive()
    record.localError = undefined
    record.reschedules = 0
    if (action !== 'disable' && action !== 'pause') {
      await this.watch(record)
      assertActive()
      this.scheduleRun(record)
    }
    return this.status(record.book)
  }

  async close(): Promise<void> {
    this.closing = true
    const graphsClosed = this.graphs.close()
    clearInterval(this.interval)
    this.offCommit()
    for (const record of this.books.values()) {
      if (record.timer) clearTimeout(record.timer)
      for (const watcher of record.watchers) watcher.close()
      record.active?.controller.abort()
    }
    await Promise.allSettled([...this.books.values()].flatMap(record => [record.active?.promise, record.probing, record.controls].filter((item): item is Promise<void> => !!item)))
    this.books.clear()
    await graphsClosed
  }
}
