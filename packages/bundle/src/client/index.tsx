import React, { useEffect } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ClientHost, NativeOpenFn, NativeOpenRequest } from './host'
import { IconBook } from './icons'
import { HintTooltip } from './tooltip'
import type { StudyDocument } from '../study/types'
import { callStudy } from './api'
import { installWorkspaceStudyTabs } from './workspace-slots'
import { VisualView } from './visualization'
import visualizationStyles from './visualization.css'
import workflowArtworkStyles from './workflow-artwork.css'
import { type EditorActions, EditorMemory } from './editor'
import editorStyles from './editor/editor.css'
import layoutSwapStyles from './layout-swap.css'
import { SwapHandle } from './layout-swap-handle'
import { useSession } from './hooks'
import { mainSessionOf } from './host'
import { installNativeDocuments, openWritingDocument } from './native-documents'
import { createEditorStore, fileKey } from './store'
import { bindEditorRequests, createEditorRequests } from './editor/requests'
import { createQuoteInputs, installQuoteReferences, quoteReference } from './quote-reference'
import { parseStudyLink } from '../study/links'
import styles from './styles.css'
import indexStyles from './indexing.css'
import { installIndexSidebar } from './indexing'
import { installNovelToolCards } from './tool-result-card'
import { installSaveNotices } from './save-notice'
import resultStyles from './tool-result.css'
import preferenceStyles from './preferences.css'
import { followPreference, installPreferences } from './preferences'
import { installBundleConfig } from './bundle-config'

export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs', 'conversation', 'sessions', 'uiWorkspace', 'remote', 'remote.workspaceFiles']

export function apply(host: ClientHost) {
  const preferences = installPreferences(host)
  installBundleConfig(host)
  installNovelToolCards(host)
  installSaveNotices(host)
  installQuoteReferences(host)
  const quoteInputs = createQuoteInputs()
  const store = createEditorStore(id => openWritingDocument(host, store, id))
  const openIndex = installIndexSidebar(host)
  const memory = new EditorMemory()
  const requests = createEditorRequests({
    call: callStudy,
    memory,
    hasBuffer: (sessionId, key) => !!store.get(sessionId).buffers[key],
  })
  bindEditorRequests(requests)
  const actions: EditorActions = {
    close: id => {
      store.cancelOpen(id)
      if (mainSessionOf(host) === id && host.sidebarRight.isExpanded()) host.sidebarRight.toggleExpanded()
    },
    openLink: (id, href, source) => {
      if (/^https?:\/\//i.test(href)) { window.open(href, '_blank', 'noopener,noreferrer'); return }
      try {
        const raw = source.replace(/\\/g, '/')
        const base = new URL('file://' + (raw.startsWith('/') ? '' : '/') + raw)
        const url = new URL(href, base)
        if (url.protocol !== 'file:') return
        const target = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:\/)/, '$1')
        const openNative = openNativeDocumentPath(host, target)
        if (openNative) void openNative().catch(error => store.update(id, { error: error instanceof Error ? error.message : '文档链接无法打开' }))
      } catch { store.update(id, { error: '文档链接格式不正确' }) }
    },
    quote: (id, selection) => {
      if (mainSessionOf(host) !== id) return
      const state = store.get(id)
      const buffer = state.current ? state.buffers[state.current] : undefined
      const scope = host.sessions.scope(id)
      if (!buffer || !scope || !selection.text.trim()) return
      const input = host.conversation.input.for(scope)
      if (!quoteInputs.insert(id, input, quoteReference(id, buffer.document, buffer.text, selection.text, selection.line))) {
        store.update(id, { notice: '输入框正在发送或内容已变化，请稍后重新引用' })
        return
      }
      store.update(id, { selection: '', notice: '已放进对话输入框，等你发送' })
      window.getSelection()?.removeAllRanges()
      if (window.innerWidth < 1024) actions.close(id)
      input.focus()
    },
  }
  host.effect(() => {
    const style = document.createElement('style')
    style.dataset.webnovel = ''
    style.textContent = styles + '\n' + indexStyles + '\n' + visualizationStyles + '\n' + workflowArtworkStyles + '\n' + resultStyles + '\n' + editorStyles + '\n' + layoutSwapStyles + '\n' + preferenceStyles
    document.head.append(style)
    const offMove = store.onMove((id, previous, next) => {
      memory.move(id, previous, next)
      requests.retarget(id, fileKey(previous.ref), fileKey(next.ref))
    })
    const offDiscard = store.onDiscard((id, key) => {
      memory.delete(id + ':' + key)
      requests.discard(id, key)
    })
    const preventLoss = (event: BeforeUnloadEvent) => { if (store.hasUnsaved()) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', preventLoss)
    return () => {
      offMove(); offDiscard(); window.removeEventListener('beforeunload', preventLoss)
      requests.dispose(); bindEditorRequests(undefined); store.dispose(); memory.clear(); style.remove()
    }
  }, 'webnovel: client lifetime')
  host.slots.inject('shell.overlay', () => host.slots.register({ name: 'shell.overlay', id: 'webnovel-layout-swap' }, () => <SwapHandle preferences={preferences} />))
  host.slots.inject('conversation.input.right', () => host.slots.register({ name: 'conversation.input.right', id: 'webnovel-open', order: 50 }, (props: PropsRuntime<'conversation.input.right'>) => {
    const id = useSession(host)
    useEffect(() => quoteInputs.bind(props.sessionId, props.inputActions), [props.sessionId, props.inputActions])
    return <HintTooltip tip="打开书稿与资料"><button type="button" className="webnovel nw-launch" disabled={!id} aria-label="打开书稿与资料" onClick={() => { if (id) openWritingDocument(host, store, id) }}><IconBook size={16} /><span className="nw-launch-label">书稿</span></button></HintTooltip>
  }))
  host.slots.inject('conversation.view', () => followPreference(preferences, 'showVisualTab',
    () => host.slots.register({ name: 'conversation.view', id: 'webnovel-visual', label: '可视化', order: 30, inject: () => ({ host, store, openIndex }) }, VisualView)))
  installNativeDocuments(host, store, actions, memory, requests)
  host.effect(() => {
    const openLink = (link: NonNullable<ReturnType<typeof parseStudyLink>>) => {
      if (mainSessionOf(host) !== link.sessionId) host.uiWorkspace.openSession(link.sessionId)
      void store.open(link.sessionId, link.ref)
    }
    const intercept = (event: MouseEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null
      const link = anchor ? parseStudyLink(anchor.getAttribute('href')!, window.location.href) : undefined
      if (!link) return
      event.preventDefault(); event.stopPropagation(); openLink(link)
    }
    document.addEventListener('click', intercept, true)
    const initial = parseStudyLink(window.location.href, window.location.href)
    let offInitial = () => {}
    if (initial) {
      const openInitial = () => {
        if (!host.sessions.list.getSnapshot().byId[initial.sessionId]) return
        offInitial(); openLink(initial)
        const url = new URL(window.location.href); url.searchParams.delete('webnovel'); window.history.replaceState(null, '', url)
      }
      offInitial = host.sessions.list.subscribe(openInitial)
      openInitial()
    }
    return () => { offInitial(); document.removeEventListener('click', intercept, true) }
  }, 'webnovel: conversation document links')
  installWorkspaceStudyTabs({ host, store, openIndex })
  installNativeOpenInterceptors(host, async (id, path, signal) => {
    const document = await callStudy<StudyDocument | null>(id, 'resolve', { path }, signal)
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    if (!document) return undefined
    if (mainSessionOf(host) !== id) return { opened: false }
    await store.open(id, document.ref)
    return { opened: !store.get(id).error }
  })
}

export function openNativeDocumentPath(host: Pick<ClientHost, 'get' | 'remote'>, target: string): (() => Promise<unknown>) | undefined {
  const desktopFiles = (host.get('remote.desktopFiles') ?? host.remote?.['desktopFiles']) as { open?: NativeOpenFn } | undefined
  if (typeof desktopFiles?.open === 'function') return () => desktopFiles.open!({ path: target })
  return undefined
}

interface NativeOpenMount {
  active: boolean
  readonly host: Pick<ClientHost, 'sessions'>
  readonly openResolved: (sessionId: string, path: string, signal?: AbortSignal) => Promise<{ readonly opened: boolean } | undefined>
}

interface SharedNativeOpenRecord {
  readonly originalDescriptor: PropertyDescriptor | undefined
  readonly wrapper: NativeOpenFn | ((this: unknown) => NativeOpenFn)
  readonly mounts: Set<NativeOpenMount>
}

const nativeOpenRecords = new WeakMap<object, SharedNativeOpenRecord>()

function latestActiveMount(mounts: ReadonlySet<NativeOpenMount>): NativeOpenMount | undefined {
  let latest: NativeOpenMount | undefined
  for (const mount of mounts) if (mount.active) latest = mount
  return latest
}

export function installNativeOpenInterceptors(
  host: Pick<ClientHost, 'inject' | 'sessions'>,
  openResolved: (sessionId: string, path: string, signal?: AbortSignal) => Promise<{ readonly opened: boolean } | undefined>,
): void {
  const serviceKey = 'remote.desktopFiles'
  const methodName = 'open'
  host.inject([serviceKey], scope => scope.effect(() => {
    const remote = scope.get(serviceKey) as Record<string, unknown> | undefined
    if (!remote) return () => {}
    const descriptor = Object.getOwnPropertyDescriptor(remote, methodName)
    const existingWrapper = descriptor?.get ?? (typeof descriptor?.value === 'function' ? descriptor.value : undefined)
    const existingRecord = existingWrapper ? nativeOpenRecords.get(existingWrapper) : undefined
    const mount: NativeOpenMount = { active: true, host, openResolved }

    const createDisposer = (record: SharedNativeOpenRecord) => () => {
      mount.active = false
      record.mounts.delete(mount)
      if (record.mounts.size > 0) return
      const currentDescriptor = Object.getOwnPropertyDescriptor(remote, methodName)
      const currentWrapper = currentDescriptor?.get ?? (typeof currentDescriptor?.value === 'function' ? currentDescriptor.value : undefined)
      if (currentWrapper !== record.wrapper) return
      if (record.originalDescriptor) Object.defineProperty(remote, methodName, record.originalDescriptor)
      else Reflect.deleteProperty(remote, methodName)
    }

    if (existingRecord) {
      existingRecord.mounts.add(mount)
      return createDisposer(existingRecord)
    }

    const original = remote[methodName]
    if (typeof original !== 'function') return () => {}
    const mounts = new Set<NativeOpenMount>([mount])
    const wrap = (fallback: NativeOpenFn): NativeOpenFn => async (request: NativeOpenRequest, signal?: AbortSignal) => {
      // Explicit desktop actions (e.g. "Show in folder" reveal or external app handoff) and callbacks retained past disposal must bypass the in-app editor.
      const activeMount = latestActiveMount(mounts)
      if (!activeMount || request.action !== undefined || request.application !== undefined) {
        return fallback(request, signal)
      }
      const id = mainSessionOf(activeMount.host)
      if (id) {
        try {
          const handled = await activeMount.openResolved(id, request.path.replace(/#L\d+(?:-L?\d+)?$/, ''), signal)
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
          if (handled) return { ok: true, value: handled }
        } catch (error) { if (signal?.aborted) throw error }
      }
      return fallback(request, signal)
    }
    if (descriptor?.get) {
      const originalGetter = descriptor.get
      const wrappedGetter = function (this: unknown): NativeOpenFn {
        const bound = originalGetter.call(this) as NativeOpenFn
        return wrap((request, signal) => bound(request, signal))
      }
      const record: SharedNativeOpenRecord = { originalDescriptor: descriptor, wrapper: wrappedGetter, mounts }
      nativeOpenRecords.set(wrappedGetter, record)
      Object.defineProperty(remote, methodName, {
        configurable: true,
        enumerable: descriptor.enumerable ?? true,
        get: wrappedGetter,
        ...(descriptor.set ? { set: descriptor.set } : {}),
      })
      return createDisposer(record)
    }
    const intercepted = wrap((request, signal) => (original as NativeOpenFn).call(remote, request, signal))
    const record: SharedNativeOpenRecord = { originalDescriptor: descriptor, wrapper: intercepted, mounts }
    nativeOpenRecords.set(intercepted, record)
    Object.defineProperty(remote, methodName, { configurable: true, enumerable: true, writable: true, value: intercepted })
    return createDisposer(record)
  }, `webnovel: native document links (${serviceKey})`))
}
