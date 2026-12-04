import * as fs from 'node:fs'
import * as path from 'node:path'
import { diffLines } from 'diff'
import {
  AuthorDocumentError, authorDocumentPath, authorReadOnlyReason, documentHash, saveAuthorDocument, readAuthorSave,
  parseDocument, listChapters, scanChapter, deriveChapterFacts, paths, retryAuthorSaveCommit, withBookWrite,
  canonicalizePath, isFullyQualifiedPath, findPendingReviewDraft, isNumberedDraftPath, createChapterSealLookup, draftFidelityRisks,
  authorDraftEditState, isDraftMarkdownFile, extractVersionFields,
  inspectBookDocuments, type OperationProvenance, type AuthorSaveResult,
} from '@webnovel/core'
import { scanBooks } from '../bookshelf'
import { progressLineOf } from '../status-context'
import type { ChapterView, DraftReviewStatus, FileRef, StudyDocument, StudySave, StudyShelf, TreeEntry } from './types'
import type { IndexBook } from '../indexing/manager'
import { readStoryGraph } from './graph'
import { readGraphFile, scanGraphFiles } from './graph-source'
import { GRAPH_PROMPT_VERSION, overlayExtractions } from './graph-extraction'
import { graphCacheSignature, readGraphCache, readGraphState } from '../indexing/graph-storage'
import type { StoryGraph } from './graph-types'

const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024
const ROOT_ORDER = ['作品契约', '构想', '大纲', '世界书', '定稿', '账本', '本书记忆', '草稿区']
const readerSnapshots = new Map<string, { fingerprint: string; graph: StoryGraph; cache: ReturnType<typeof readGraphCache> }>()

export function routeForDocument(ref: FileRef): string {
  if (ref.space === 'shared') return '共享资料更新：只处理相关构想、灵感或作者记忆，不默认复审所有书'
  if (/^草稿区\/草稿\//.test(ref.path)) return '作者改稿：校准章节状态，保留作者原文，复审受影响项'
  if (/章细纲/.test(ref.path)) return '细纲与备料：核对变更和下游材料影响'
  if (/^(大纲|世界书|作品契约)\//.test(ref.path)) return '设计变更：核对并报告本次修改的影响；需要下游修改时只呈报提案，等待作者决定'
  if (/^定稿\//.test(ref.path)) return '定稿更正：进入吃书补偿，不直接覆盖定稿'
  if (/^账本\//.test(ref.path)) return '账本与时序核对：检查事实一致性和受影响章节'
  return '校准作品现状，再按修改内容选择对应节点'
}

function textOf(target: string): string {
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new AuthorDocumentError('not-found', '文件不存在')
  if (fs.statSync(target).size > MAX_DOCUMENT_BYTES) throw new AuthorDocumentError('read-only', '文件超过 4 MiB，不能在编辑器中打开；内容未截断')
  const bytes = fs.readFileSync(target)
  if (bytes.includes(0)) throw new AuthorDocumentError('read-only', '该文件不是文本文件')
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch {
    throw new AuthorDocumentError('read-only', '只支持 UTF-8 文档')
  }
}

function fieldLabel(parsed: ReturnType<typeof parseDocument>, numberedDraft: boolean): { badge?: string; version: string | number | null } {
  if (!parsed.ok) return { badge: '格式异常', version: null }
  const fields = parsed.data.fields
  const badge = fields['角色'] === '待审稿' ? '待审稿'
    : numberedDraft ? '备选稿' : typeof fields['状态'] === 'string' ? fields['状态']
      : fields['生成模块'] === '作者手改' ? '作者手改' : undefined
  const version = typeof fields['版本'] === 'number' || typeof fields['版本'] === 'string' ? fields['版本'] : null
  return { badge, version }
}

export class StudyService {
  readonly workspace: string
  constructor(workspace: string) {
    if (!isFullyQualifiedPath(workspace)) throw new AuthorDocumentError('invalid-path', '工作范围必须是绝对路径')
    this.workspace = canonicalizePath(workspace)
    if (!fs.existsSync(this.workspace) || !fs.statSync(this.workspace).isDirectory()) throw new AuthorDocumentError('not-found', '工作范围目录不存在')
  }

  private source(space: string): { root: string; owner: string; bookId?: string } {
    if (space === 'shared') {
      const root = authorDocumentPath(this.workspace, '书房')
      if (!fs.existsSync(root)) throw new AuthorDocumentError('not-found', '当前工作范围尚无共享资料')
      if (fs.existsSync(path.join(root, paths.契约()))) throw new AuthorDocumentError('read-only', '共享目录与书仓重叠，请通过书目入口访问；共享写入已关闭')
      return { root, owner: '共享资料' }
    }
    const books = scanBooks(this.workspace).filter(book => book.bookId && 'book:' + book.bookId === space)
    if (books.length !== 1) throw new AuthorDocumentError('not-found', '书目不存在或书id不唯一')
    const book = books[0]!
    const root = authorDocumentPath(this.workspace, path.relative(this.workspace, book.root))
    return { root, owner: book.name, bookId: book.bookId }
  }

  shelf(): StudyShelf {
    const scanned = scanBooks(this.workspace)
    const books = scanned.map(book => ({
      id: book.bookId ? 'book:' + book.bookId : 'invalid:' + book.name,
      name: book.name,
      absolutePath: book.root,
      progress: book.bookId ? progressLineOf(book.root) : '书目缺少有效书id',
      ...(!book.bookId || scanned.filter(other => other.bookId === book.bookId).length > 1
        ? { error: '书id缺失或重复，请检查作品契约' } : {}),
    }))
    let shared = false
    let sharedError: string | undefined
    try { shared = fs.statSync(this.source('shared').root).isDirectory() } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof AuthorDocumentError && error.code === 'not-found')) sharedError = error instanceof Error ? error.message : '共享资料不可访问'
    }
    return { workspace: this.workspace, books, shared, ...(sharedError ? { sharedError } : {}) }
  }

  indexBook(space: string): IndexBook {
    if (space === 'shared') throw new AuthorDocumentError('invalid-path', '索引只适用于指定书仓')
    const source = this.source(space)
    if (!source.bookId) throw new AuthorDocumentError('not-found', '书目缺少有效书id')
    return { root: source.root, name: source.owner, bookId: source.bookId, workspace: this.workspace }
  }

  graphSource(space: string) {
    const source = this.source(space)
    if (!source.bookId) throw new AuthorDocumentError('invalid-path', '图谱只适用于指定作品')
    return readStoryGraph({ bookId: source.bookId, bookName: source.owner,
      contract: textOf(authorDocumentPath(source.root, paths.契约())),
      maxChapter: Math.max(0, ...listChapters(source.root).map(item => item.章)),
      // Graph parsing supplies its own metadata. Avoid reading/parsing every file
      // once for tree badges and a second time for the evidence itself.
      list: relative => {
        const directory = authorDocumentPath(source.root, relative, true)
        if (!fs.existsSync(directory)) throw new AuthorDocumentError('not-found', '目录不存在')
        return fs.readdirSync(directory, { withFileTypes: true }).filter(entry => !entry.name.startsWith('.') && entry.name !== 'node_modules')
          .map(entry => ({ name: entry.name, directory: entry.isDirectory(), draft: false, ref: { space, path: path.posix.join(relative, entry.name) },
            ...(entry.isSymbolicLink() || !entry.isDirectory() && !entry.isFile() ? { error: '该条目不是安全的普通文件或目录' } : {}) }))
      },
      read: relative => {
        try { return readGraphFile(source.root, relative) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AuthorDocumentError('not-found', '文件不存在')
          throw error
        }
      },
    })
  }

  graph(space: string) {
    const graph = this.graphSource(space), source = this.indexBook(space)
    const cache = readGraphCache(source.root, source.bookId)
    let state
    try { state = readGraphState(source.root, source.bookId) }
    catch (error) { return { ...graph, index: { cache: 'invalid' as const, error: error instanceof Error ? error.message : '图谱控制记录不可读' } } }
    const projected = overlayExtractions(graph, cache.extractions)
    const stale = cache.fingerprint !== graph.fingerprint || cache.extractions.some(item => item.version !== GRAPH_PROMPT_VERSION)
    return { ...projected, index: { state, cache: cache.status === 'ready' && stale ? 'stale' as const : cache.status, error: cache.error } }
  }

  async graphForReader(space: string, signal?: AbortSignal) {
    const source = this.source(space)
    if (!source.bookId) throw new AuthorDocumentError('invalid-path', '图谱只适用于指定作品')
    const files = await scanGraphFiles(source.root, space, signal)
    signal?.throwIfAborted()
    const current = this.source(space)
    if (current.root !== source.root || current.bookId !== source.bookId) throw new AuthorDocumentError('conflict', '作品身份已变化')
    const maxChapter = listChapters(source.root).reduce((max, item) => Math.max(max, item.章), 0)
    let cacheSignature: string
    try { cacheSignature = graphCacheSignature(source.root) } catch { cacheSignature = 'unsafe' }
    const fingerprint = JSON.stringify([source.bookId, files.fingerprint, maxChapter, cacheSignature, GRAPH_PROMPT_VERSION])
    let saved = readerSnapshots.get(source.root)
    if (!saved || saved.fingerprint !== fingerprint || cacheSignature === 'unsafe') {
      const sourceGraph = readStoryGraph({ bookId: source.bookId, bookName: source.owner, maxChapter, contract: files.read('作品契约/契约.md'), ...files })
      const cache = readGraphCache(source.root, source.bookId)
      saved = { fingerprint, graph: overlayExtractions(sourceGraph, cache.extractions), cache }
      readerSnapshots.delete(source.root); readerSnapshots.set(source.root, saved)
      while (readerSnapshots.size > 2) readerSnapshots.delete(readerSnapshots.keys().next().value!)
    }
    const { graph, cache } = saved
    let state
    try { state = readGraphState(source.root, source.bookId) }
    catch (error) { return { ...graph, index: { cache: 'invalid' as const, error: error instanceof Error ? error.message : '图谱控制记录不可读' } } }
    const stale = cache.fingerprint !== graph.fingerprint || cache.extractions.some(item => item.version !== GRAPH_PROMPT_VERSION)
    return { ...graph, index: { state, cache: cache.status === 'ready' && stale ? 'stale' as const : cache.status, error: cache.error } }
  }

  inspect(space: string) { return inspectBookDocuments(this.indexBook(space).root) }

  tree(ref: FileRef): readonly TreeEntry[] {
    const source = this.source(ref.space)
    return this.treeAt(source, ref)
  }

  private treeAt(source: { root: string }, ref: FileRef): readonly TreeEntry[] {
    const directory = authorDocumentPath(source.root, ref.path, true)
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) throw new AuthorDocumentError('not-found', '目录不存在')
    const seal = ref.space === 'shared' ? undefined : createChapterSealLookup(source.root)
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map(entry => {
        const relative = path.posix.join(ref.path, entry.name)
        const item: TreeEntry = { ref: { space: ref.space, path: relative }, name: entry.name, directory: entry.isDirectory(), draft: ref.space !== 'shared' && relative.startsWith('草稿区') }
        try {
          const target = authorDocumentPath(source.root, relative)
          const info = fs.statSync(target)
          if (!info.isDirectory() && !info.isFile()) return { ...item, error: '不支持的文件类型' }
          const draft = ref.space !== 'shared' && isNumberedDraftPath(relative)
          const badge = seal?.(relative) ? '已留档' : info.isFile() && (draft || entry.name.endsWith('.md')) && info.size <= MAX_DOCUMENT_BYTES
            ? fieldLabel(parseDocument(textOf(target)), draft).badge : undefined
          return { ...item, absolutePath: target, directory: info.isDirectory(), ...(badge ? { badge } : {}) }
        } catch (error) {
          return { ...item, error: error instanceof Error ? error.message : '无法访问' }
        }
      }).sort((left, right) => {
        if (ref.path === '' && ref.space !== 'shared') {
          const a = ROOT_ORDER.indexOf(left.name), b = ROOT_ORDER.indexOf(right.name)
          if (a !== b) return (a < 0 ? 99 : a) - (b < 0 ? 99 : b)
        }
        return Number(right.directory) - Number(left.directory) || left.name.localeCompare(right.name, 'zh-CN', { numeric: true })
      })
  }

  read(ref: FileRef): StudyDocument {
    return this.readAt(this.source(ref.space), ref)
  }

  private readAt(source: { root: string; owner: string }, ref: FileRef): StudyDocument {
    const absolutePath = authorDocumentPath(source.root, ref.path)
    ref = { ...ref, path: path.relative(canonicalizePath(source.root), absolutePath).split(path.sep).join('/') }
    const text = textOf(absolutePath)
    const parsed = parseDocument(text)
    const draft = ref.space !== 'shared' && isNumberedDraftPath(ref.path)
    const metadata = fieldLabel(parsed, draft)
    const sealed = ref.space === 'shared' ? undefined : createChapterSealLookup(source.root)(ref.path)
    const readOnly = sealed ?? (parsed.ok ? authorReadOnlyReason(ref.path, ref.space === 'shared') : '文档格式异常，只读')
    return {
      ref, owner: source.owner, name: path.basename(ref.path), absolutePath,
      body: parsed.ok ? parsed.data.body : text, hash: documentHash(text),
      ...(parsed.ok ? { prefix: text.replace(/\r\n/g, '\n').slice(0, text.replace(/\r\n/g, '\n').length - parsed.data.body.length) } : {}),
      ...metadata, ...(draft && parsed.ok ? {
        reviewRisks: draftFidelityRisks(parsed.data.fields),
      } : {}), ...(sealed ? { badge: '已留档' } : {}), ...(readOnly ? { readOnly } : {}),
    }
  }

  draftReviewStatus(ref: FileRef, expectedHash: string): DraftReviewStatus {
    const source = this.source(ref.space)
    const document = this.readAt(source, ref)
    if (document.readOnly) return { eligible: false, reason: document.readOnly }
    if (document.hash !== expectedHash) return { eligible: false, reason: '稿件已变化，请先核对磁盘版本' }
    if (ref.space === 'shared' || !isNumberedDraftPath(document.ref.path) || document.badge !== '备选稿') {
      return { eligible: false, reason: '只有备选稿可以从这里送审' }
    }
    const directory = path.posix.dirname(document.ref.path)
    const chapter = /^卷(\d+)-(.+)$/.exec(path.posix.basename(directory))
    if (!chapter || paths.草稿目录(Number(chapter[1]), chapter[2]!) !== directory) return { eligible: false, reason: '不能确定草稿所属章节' }
    const peers = fs.readdirSync(authorDocumentPath(source.root, directory)).filter(file => file !== document.name && isDraftMarkdownFile(file)).map(file => {
      const relPath = path.posix.join(directory, file)
      const parsed = parseDocument(textOf(authorDocumentPath(source.root, relPath)))
      const fields = parsed.ok ? parsed.data.fields : {}
      return { relPath, 角色: typeof fields['角色'] === 'string' ? fields['角色'] : null, 版本: extractVersionFields(fields).版本 }
    })
    const state = authorDraftEditState(peers, document.ref.path, typeof document.version === 'number' ? document.version : null, false)
    return state.conflict ? { eligible: false, reason: state.conflict } : { eligible: true }
  }

  resolve(absolutePath: string): StudyDocument | null {
    if (!isFullyQualifiedPath(absolutePath)) {
      const explicit = /^(?:book:)?([^:]+):(.+)$/.exec(absolutePath)
      if (explicit) {
        try { return this.read({ space: 'book:' + explicit[1], path: explicit[2]! }) } catch { return null }
      }
      absolutePath = path.resolve(this.workspace, absolutePath)
    }
    const spaces = this.shelf().books.filter(book => !book.error).map(book => book.id)
    spaces.push('shared')
    for (const space of spaces) {
      try {
        const source = this.source(space)
        const relative = path.relative(source.root, absolutePath).split(path.sep).join('/')
        return this.read({ space, path: relative })
      } catch { /* A link outside an owned tree remains a native DSH file link. */ }
    }
    return null
  }

  search(query: string): { entries: readonly TreeEntry[]; limited: boolean } {
    if (!query.trim()) return { entries: [], limited: false }
    const entries: TreeEntry[] = []
    const scanned = scanBooks(this.workspace)
    const spaces = scanned.filter(book => book.bookId && scanned.filter(other => other.bookId === book.bookId).length === 1).map(book => 'book:' + book.bookId)
    try { if (fs.statSync(this.source('shared').root).isDirectory()) spaces.push('shared') } catch { /* Report unavailable shared roots in the shelf view. */ }
    const term = query.trim().toLocaleLowerCase()
    const visited = new Set<string>()
    let inspected = 0
    const walk = (source: { root: string; owner: string }, ref: FileRef): void => {
      if (entries.length >= 100 || inspected >= 10000) return
      const canonical = authorDocumentPath(source.root, ref.path, true)
      if (visited.has(canonical)) return
      visited.add(canonical)
      for (const entry of this.treeAt(source, ref)) {
        inspected++
        if (entry.error) continue
        if (!entry.directory && (source.owner + '/' + entry.ref.path).toLocaleLowerCase().includes(term)) entries.push(entry)
        if (entry.directory) walk(source, entry.ref)
        if (entries.length >= 100 || inspected >= 10000) return
      }
    }
    for (const space of spaces) walk(this.source(space), { space, path: '' })
    return { entries, limited: entries.length >= 100 || inspected >= 10000 }
  }

  private saveView(ref: FileRef, result: AuthorSaveResult): Omit<StudySave, 'notification' | 'notificationError'> {
    const document = this.read({ ...ref, path: result.path })
    const pending = result.pendingDraftPath
    const downstream = pending ? `保存时供审读和备包使用的稿件：${pending}。` : pending === null ? '保存时没有待审稿。' : ''
    return {
      operationId: result.operationId,
      document, changed: result.changed, previousPath: result.previousPath,
      ...(pending === undefined ? {} : { pendingDraftPath: pending }),
      changes: result.changed ? diffLines(result.previousBody, result.body).filter(part => part.added || part.removed)
        .map(part => ({ value: part.value, ...(part.added ? { added: true } : {}), ...(part.removed ? { removed: true } : {}) })) : [],
      commit: result.commit ? result.commit.ok ? 'saved' : 'failed' : 'not-required',
      ...(result.commit && !result.commit.ok ? { commitError: result.commit.reason } : {}),
      route: document.badge === '备选稿' ? `已保存为备选稿，未替换待审稿。${downstream}要审读这一版，请在编辑器中明确送审。` : routeForDocument(ref),
    }
  }

  save(ref: FileRef, expectedHash: string, body: string, provenance: OperationProvenance, operationId?: string, submitForReview = false): Omit<StudySave, 'notification' | 'notificationError'> {
    if (Buffer.byteLength(body, 'utf8') > MAX_DOCUMENT_BYTES) throw new AuthorDocumentError('invalid-document', '正文超过 4 MiB，未保存')
    const source = this.source(ref.space)
    const result = saveAuthorDocument(source.root, { path: ref.path, expectedHash, body, shared: ref.space === 'shared', provenance, operationId, submitForReview })
    return this.saveView(ref, result)
  }

  saved(ref: FileRef, hash: string, operationId: string, sessionId: string): Omit<StudySave, 'notification' | 'notificationError'> {
    const source = this.source(ref.space)
    return withBookWrite(source.root, () => {
      const result = readAuthorSave(source.root, operationId, sessionId, ref.space === 'shared')
      if (result.path !== ref.path || result.hash !== hash || this.read(ref).hash !== hash) throw new AuthorDocumentError('conflict', '文档已变化，请先核对磁盘版本')
      return this.saveView(ref, result)
    })
  }

  retryCommit(ref: FileRef, hash: string, operationId: string, sessionId: string) {
    const root = this.source(ref.space).root
    return withBookWrite(root, () => {
      const { document } = this.saved(ref, hash, operationId, sessionId)
      if (ref.space === 'shared' || ref.path.startsWith('草稿区/') || document.readOnly) throw new AuthorDocumentError('read-only', '此文件不适用补提交')
      return retryAuthorSaveCommit(root, operationId, hash, sessionId).commit
    })
  }

  chapters(space: string): ChapterView {
    const source = this.source(space)
    if (!source.bookId) throw new AuthorDocumentError('invalid-path', '共享资料没有章节')
    return {
      bookId: source.bookId, bookName: source.owner,
      chapters: listChapters(source.root).map(key => {
        const facts = scanChapter(source.root, key)
        const status = deriveChapterFacts(facts)
        const pending = findPendingReviewDraft(source.root, key)
        const candidates = [paths.定稿章(key.卷, key.章, key.章名), ...(pending ? [pending.relPath] : []), paths.确认细纲(key.卷, key.章, key.章名), paths.候选细纲(key.卷, key.章名)]
        const relative = candidates.find(candidate => fs.existsSync(path.join(source.root, candidate)))
        return { volume: key.卷, chapter: key.章, title: key.章名, status: status.建议.环节, finalized: facts.已定稿, ...(relative ? { source: { space, path: relative } } : {}) }
      }),
    }
  }
}
