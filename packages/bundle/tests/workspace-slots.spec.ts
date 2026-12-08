import React from 'react'
import { act, create } from 'react-test-renderer'
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import type { ClientHost, NativeEntry, WorkspaceProps } from '../src/client/host'
import { createEditorStore } from '../src/client/store'
import { installWorkspaceStudyTabs } from '../src/client/workspace-slots'
import { WorkspaceStudyTabs } from '../src/client/browser'
import { installNativeOpenInterceptors, openNativeDocumentPath } from '../src/client/index'

const workspace = 'sidebar.workspaces'
const flow = `${workspace}.directoryFlow`
const menu = `${workspace}.session.menu.item`
const actions = `${workspace}.session.row.action`
const leading = 'sidebar.session.row.leading'
const hover = 'sidebar.session.row.hover'
const mirrored = (key: string) => `webnovel.${key}`
const Placeholder = () => null

function fixture() {
  const core = new SlotCore()
  const register = core.register.bind(core) as ClientHost['slots']['register']
  register({ name: 'root', children: { [workspace]: { kind: 'single', scope: 'root' } } }, Placeholder)
  const hookContext = [true, vi.fn()]
  const owner = { sessionId: 'session-one', displayTitle: '验收会话' }
  const menuHooks = { hooks: { menuOpenState: vi.fn() } }
  const nativeChildren = {
    [flow]: { kind: 'single' as const, scope: 'root' as const },
    [menu]: { kind: 'list' as const, scope: 'root' as const, inject: menuHooks },
    [actions]: { kind: 'list' as const, scope: 'root' as const },
    [leading]: { kind: 'list' as const, scope: 'root' as const },
    [hover]: { kind: 'list' as const, scope: 'root' as const },
  }
  const nativeProps: WorkspaceProps[] = []
  register({ name: workspace, children: nativeChildren }, (props: WorkspaceProps) => {
    nativeProps.push(props)
    return React.createElement(React.Fragment, null,
    props.renderSlot(flow, { open: false }),
    props.renderSlot(menu, owner, { hookContext }),
    props.renderSlot(actions, owner),
    props.renderSlot(leading, { sessionId: owner.sessionId }),
    props.renderSlot(hover, { sessionId: owner.sessionId }),
    )
  })
  const offFlow = register({ name: flow }, Placeholder)
  const store = {}, inject = vi.fn(() => ({})), label = () => '重命名'
  register({ name: menu, id: 'rename', order: 200, locale: 'workspace', store, inject, label }, Placeholder)
  register({ name: menu, id: 'pin', order: 100 }, Placeholder)
  register({ name: actions, id: 'archive', order: 100 }, Placeholder)
  let dispose!: () => void
  const host = { slots: {
    register, entries: core.entries.bind(core), subscribe: core.subscribe.bind(core),
    inject(_name: string, callback: () => () => void) { dispose = callback() },
  } } as unknown as ClientHost
  installWorkspaceStudyTabs({ host, store: createEditorStore() })
  return { core, register, dispose: () => dispose(), owner, hookContext, menuHooks, store, inject, label, offFlow, host, nativeProps }
}

describe('原生工作区子插槽转发（#178）', () => {
  it('rc.3壳层注入的滚动钩子经书房包装完整到达原生工作区', () => {
    const f = fixture(), bindScrollerRef = vi.fn(), useSectionScroller = () => ({ bindScrollerRef })
    const snapshot = { byId: {} }
    const host = { ...f.host, sessions: { list: { getSnapshot: () => snapshot, subscribe: () => () => {} }, scope: () => undefined } } as ClientHost
    const Native = f.core.entries('webnovel.workspaces')[0]!.component as NativeEntry['component']
    const renderSlot = vi.fn((_name: string, owner: object) => React.createElement(Native, { ...owner, useSessions: vi.fn(), renderSlot: () => null } as WorkspaceProps))
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    let rendered: ReturnType<typeof create> | undefined
    try {
      act(() => { rendered = create(React.createElement(WorkspaceStudyTabs, { wide: true, expandSidebar: vi.fn(), renderSlot,
        useSessions: vi.fn(), useSectionScroller, host, store: createEditorStore() })) })
      expect(f.nativeProps.at(-1)?.useSectionScroller).toBe(useSectionScroller)
      expect(f.nativeProps.at(-1)?.wide).toBe(false)
      const tabs = rendered!.root.findAllByProps({ role: 'tab' })
      act(() => { tabs[0]!.props.onClick() })
      expect(f.nativeProps.at(-1)?.wide).toBe(true)
      const scroller = {} as HTMLElement
      f.nativeProps.at(-1)!.useSectionScroller!().bindScrollerRef(scroller)
      expect(bindScrollerRef).toHaveBeenCalledWith(scroller)
      act(() => { tabs[1]!.props.onClick() })
      expect(f.nativeProps.at(-1)?.wide).toBe(false)
    } finally { if (rendered) act(() => rendered!.unmount()); f.dispose(); vi.unstubAllGlobals() }
  })
  it('分别渲染目录、菜单、行内操作和装饰，原样传递菜单上下文', () => {
    const f = fixture()
    const entry = f.core.entries('webnovel.workspaces')[0] as unknown as NativeEntry
    const renderSlot = vi.fn((key: string) => {
      // Match the native renderer authorization boundary: undeclared keys fail.
      expect(entry.children).toHaveProperty(key)
      return React.createElement('span', null, f.core.entriesOfSlot(key).map(item => item.options.id).join(','))
    })
    let rendered!: ReturnType<typeof create>
    act(() => { rendered = create(React.createElement(entry.component, { wide: true, expandSidebar: vi.fn(), renderSlot, useSessions: vi.fn() })) })
    expect(renderSlot.mock.calls.map(call => call[0])).toEqual([flow, menu, actions, leading, hover].map(mirrored))
    expect(renderSlot).toHaveBeenCalledWith(mirrored(menu), f.owner, { hookContext: f.hookContext })
    expect(rendered.root.findAllByType('span')[1]!.children).toEqual(['pin,rename'])
    expect(f.core.specDynamic(mirrored(menu))?.inject).toBe(f.menuHooks)
    expect(f.core.entries(mirrored(menu))[1]).toMatchObject({ options: { id: 'rename', order: 200, label: f.label }, locale: 'workspace', store: f.store, inject: f.inject })
    act(() => rendered.unmount()); f.dispose()
  })

  it('同步菜单动作的新增、优先级覆盖和卸载，不重建未变的条目', async () => {
    const f = fixture(), pin = f.core.entries(mirrored(menu))[0]
    const remove = f.register({ name: menu, id: 'rename', priority: -20, order: 50 }, Placeholder)
    await Promise.resolve()
    expect(f.core.entriesOfSlot(mirrored(menu)).map(entry => entry.options.id)).toEqual(['rename', 'pin'])
    expect(f.core.entries(mirrored(menu))).toContain(pin)
    remove(); await Promise.resolve()
    expect(f.core.entriesOfSlot(mirrored(menu)).map(entry => entry.options.id)).toEqual(['pin', 'rename'])
    f.offFlow(); await Promise.resolve()
    expect(f.core.entries(mirrored(flow))).toHaveLength(0)
    f.register({ name: flow }, Placeholder); await Promise.resolve()
    expect(f.core.entries(mirrored(flow))).toHaveLength(1)
    f.dispose()
    f.register({ name: menu, id: 'late', order: 300 }, Placeholder); await Promise.resolve()
    expect(f.core.entries(mirrored(menu))).toHaveLength(0)
    expect(f.core.specDynamic(mirrored(menu))).toBeUndefined()
    expect(f.core.entries(workspace)).toHaveLength(1)
    expect(f.core.entries(menu)).toHaveLength(3)
  })

  it('保留第三方菜单条目的嵌套子插槽，并在卸载时清理', async () => {
    const f = fixture(), nested = 'extension.session.action'
    const remove = f.register({ name: menu, id: 'extension', order: 300, children: { [nested]: { kind: 'single', scope: 'root' } } }, Placeholder)
    f.register({ name: nested, locale: 'extension' }, Placeholder)
    await Promise.resolve()
    expect(f.core.entries(mirrored(nested))[0]?.locale).toBe('extension')
    remove(); await Promise.resolve()
    expect(f.core.entries(mirrored(nested))).toHaveLength(0)
    expect(f.core.specDynamic(mirrored(nested))).toBeUndefined()
    f.dispose()
  })
})

describe('原生文档打开双基线兼容（desktopFiles.open 与 session.openWorkspacePath）', () => {
  it('优先调用 alpha.4 desktopFiles.open，缺失时回退 rc.5 session.openWorkspacePath', async () => {
    const desktopOpen = vi.fn(async () => ({ ok: true, value: { opened: true } }))
    const sessionOpen = vi.fn(async () => ({ ok: true, value: { opened: true } }))
    const bothHost = {
      get: (name: string) => name === 'remote.desktopFiles' ? { open: desktopOpen } : name === 'remote.session' ? { openWorkspacePath: sessionOpen } : undefined,
    }
    await openNativeDocumentPath(bothHost, '/book/契约.md')?.()
    expect(desktopOpen).toHaveBeenCalledWith({ path: '/book/契约.md' })
    expect(sessionOpen).not.toHaveBeenCalled()

    const legacyHost = {
      get: (name: string) => name === 'remote.session' ? { openWorkspacePath: sessionOpen } : undefined,
    }
    await openNativeDocumentPath(legacyHost, '/book/大纲.md')?.()
    expect(sessionOpen).toHaveBeenCalledWith({ path: '/book/大纲.md' })
  })

  it('拦截普通书仓文档打开并透传 reveal 与指定外部应用动作，卸载后还原原方法', async () => {
    const originalDesktopOpen = vi.fn(async () => ({ ok: true, value: { opened: true, native: 'desktop' } }))
    const originalSessionOpen = vi.fn(async () => ({ ok: true, value: { opened: true, native: 'session' } }))
    const desktopFiles = { open: originalDesktopOpen }
    const session = { openWorkspacePath: originalSessionOpen }
    const disposers: Array<() => void> = []
    const host = {
      sessions: {
        scope: () => undefined,
        list: {
          getSnapshot: () => ({ byId: { 'main-session': { retainedBy: { mainView: 1 } } } }),
          subscribe: () => () => {},
        },
      },
      inject(names: readonly string[], callback: (scope: ClientHost) => unknown) {
        const key = names[0]!
        const scope = {
          get: (name: string) => name === 'remote.desktopFiles' ? desktopFiles : name === 'remote.session' ? session : undefined,
          effect: (fn: () => (() => void)) => { disposers.push(fn()) },
        } as unknown as ClientHost
        callback(scope)
      },
    }
    const openResolved = vi.fn(async (_sessionId: string, filePath: string) => (
      filePath.includes('契约.md') ? { opened: true } : undefined
    ))
    installNativeOpenInterceptors(host, openResolved)

    // Plain book path on desktopFiles.open is intercepted and strips #L line fragments.
    await expect(desktopFiles.open({ path: '/book/契约.md#L10-L20' })).resolves.toEqual({ ok: true, value: { opened: true } })
    expect(openResolved).toHaveBeenCalledWith('main-session', '/book/契约.md', undefined)
    expect(originalDesktopOpen).not.toHaveBeenCalled()

    // Explicit reveal / external application actions bypass the in-app editor.
    await expect(desktopFiles.open({ path: '/book/契约.md', action: 'reveal' } as never)).resolves.toEqual({ ok: true, value: { opened: true, native: 'desktop' } })
    await expect(desktopFiles.open({ path: '/book/契约.md', application: { id: 'notepad' } } as never)).resolves.toEqual({ ok: true, value: { opened: true, native: 'desktop' } })
    expect(originalDesktopOpen).toHaveBeenCalledTimes(2)

    // Non-book paths fall back to the native opener on both alpha.4 and legacy rc.5.
    await expect(desktopFiles.open({ path: '/other/readme.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'desktop' } })
    await expect(session.openWorkspacePath({ path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true } })
    await expect(session.openWorkspacePath({ path: '/other/readme.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'session' } })
    expect(originalSessionOpen).toHaveBeenCalledTimes(1)

    for (const dispose of disposers) dispose()
    expect(desktopFiles.open).toBe(originalDesktopOpen)
    expect(session.openWorkspacePath).toBe(originalSessionOpen)
  })

  it('真实 Cordis 4.2 Service 代理保留单独保存回调的调用方作用域，卸载后恢复原始 getter 且重载不叠加包装', async () => {
    const callerTag = Symbol('caller-tag')
    const nativeCalls: Array<{ service: string; request: unknown; callerTag: unknown }> = []
    class FakeRemoteNamespace extends Service {
      readonly methods = new Map<string, { direct: (request: unknown, callerCtx: unknown) => Promise<unknown> }>()
      constructor(ctx: Context, config: { name: string; method: string }) {
        super(ctx, config.name as never, true)
        this.methods.set(config.method, {
          direct: async (request: unknown, callerCtx: unknown) => {
            nativeCalls.push({ service: config.name, request, callerTag: (callerCtx as Record<symbol, unknown> | undefined)?.[callerTag] })
            return { ok: true, value: { opened: true, native: config.name } }
          },
        })
        Object.defineProperty(this, config.method, {
          configurable: true,
          enumerable: true,
          get: function (this: FakeRemoteNamespace) {
            const callerCtx = this.ctx
            const current = this.methods.get(config.method)
            return async (request: unknown) => current!.direct(request, callerCtx)
          },
        })
      }
    }

    const ctx = new Context()
    await ctx.plugin(FakeRemoteNamespace, { name: 'remote.desktopFiles', method: 'open' }).await()
    await ctx.plugin(FakeRemoteNamespace, { name: 'remote.session', method: 'openWorkspacePath' }).await()
    const sessions = {
      scope: () => undefined,
      list: {
        getSnapshot: () => ({ byId: { 'main-session': { retainedBy: { mainView: 1 } } } }),
        subscribe: () => () => {},
      },
    }
    const openResolved = vi.fn(async (_sessionId: string, filePath: string) => (
      filePath.includes('契约.md') ? { opened: true } : undefined
    ))
    const pluginScope = ctx.extend({ [callerTag]: 'plugin-install-scope' } as Record<symbol, unknown>)
    const mountInterceptor = () => pluginScope.plugin(scope => {
      // Simulate real Cordis behavior: accessing `host.sessions` on a disposed plugin context throws.
      let alive = true
      scope.effect(() => () => { alive = false })
      const guardedHost = {
        inject: scope.inject.bind(scope) as unknown as ClientHost['inject'],
        get sessions() {
          if (!alive) throw new Error('cannot get required service "sessions" in inactive context')
          return sessions
        },
      }
      installNativeOpenInterceptors(guardedHost, openResolved)
    })

    try {
      const desktopTarget = ctx.get('remote.desktopFiles' as never) as Record<string, (...args: unknown[]) => Promise<unknown>>
      const sessionTarget = ctx.get('remote.session' as never) as Record<string, (...args: unknown[]) => Promise<unknown>>
      const initialDesktopDescriptor = Object.getOwnPropertyDescriptor(desktopTarget, 'open')
      const initialSessionDescriptor = Object.getOwnPropertyDescriptor(sessionTarget, 'openWorkspacePath')
      expect(typeof initialDesktopDescriptor?.get).toBe('function')
      expect(typeof initialSessionDescriptor?.get).toBe('function')

      const callerA = ctx.extend({ [callerTag]: 'caller-a' } as Record<symbol, unknown>)
      const callerB = ctx.extend({ [callerTag]: 'caller-b' } as Record<symbol, unknown>)
      const callerDesktopA = callerA.get('remote.desktopFiles' as never) as Record<string, (...args: unknown[]) => Promise<unknown>>
      const callerSessionB = callerB.get('remote.session' as never) as Record<string, (...args: unknown[]) => Promise<unknown>>

      // Baseline before interceptor: detached callback preserves caller scope in both strict and classic (globalThis) invocations.
      const beforeDetached = callerDesktopA.open!
      await expect(beforeDetached.call(globalThis, { path: '/book/契约.md', action: 'reveal' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.desktopFiles', callerTag: 'caller-a' })

      const first = mountInterceptor()
      await first.await()

      // Direct calls work as expected.
      await expect(callerDesktopA.open({ path: '/book/契约.md#L3' })).resolves.toEqual({ ok: true, value: { opened: true } })
      expect(openResolved).toHaveBeenCalledTimes(1)

      // Detached callbacks keep the exact caller scope across explicit action, application, and non-book fallback
      // both when invoked with undefined receiver (strict mode) and with globalThis receiver (classic script mode).
      const detachedDesktop = callerDesktopA.open!
      const detachedSession = callerSessionB.openWorkspacePath!
      await expect(detachedDesktop.call(globalThis, { path: '/book/契约.md', action: 'reveal' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.desktopFiles', callerTag: 'caller-a' })

      await expect(detachedDesktop({ path: '/book/契约.md', application: { id: 'notepad' } })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.desktopFiles', callerTag: 'caller-a' })

      await expect(detachedDesktop.call(globalThis, { path: '/other/readme.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.desktopFiles', callerTag: 'caller-a' })

      await expect(detachedSession({ path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true } })
      expect(openResolved).toHaveBeenCalledTimes(3)

      await expect(detachedSession.call(globalThis, { path: '/other/readme.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.session' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.session', callerTag: 'caller-b' })
      expect(openResolved).toHaveBeenCalledTimes(4)

      // Disposing the plugin must restore the exact original getter descriptors AND make previously cached callbacks fall back cleanly without touching inactive services.
      await first.dispose()
      expect(Object.getOwnPropertyDescriptor(desktopTarget, 'open')?.get).toBe(initialDesktopDescriptor?.get)
      expect(Object.getOwnPropertyDescriptor(sessionTarget, 'openWorkspacePath')?.get).toBe(initialSessionDescriptor?.get)

      // Invoke the EXACT callbacks cached BEFORE disposal across book, non-book, and explicit reveal actions.
      await expect(detachedDesktop.call(globalThis, { path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.desktopFiles', callerTag: 'caller-a' })
      await expect(detachedDesktop({ path: '/other/readme.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.desktopFiles', callerTag: 'caller-a' })
      await expect(detachedDesktop.call(globalThis, { path: '/book/契约.md', action: 'reveal' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.desktopFiles', callerTag: 'caller-a' })
      await expect(detachedSession.call(globalThis, { path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.session' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.session', callerTag: 'caller-b' })
      await expect(detachedSession({ path: '/other/readme.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.session' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.session', callerTag: 'caller-b' })
      expect(openResolved).toHaveBeenCalledTimes(4)

      const afterDesktop = callerDesktopA.open!
      const afterSession = callerSessionB.openWorkspacePath!
      await expect(afterDesktop.call(globalThis, { path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.desktopFiles', callerTag: 'caller-a' })
      await expect(afterSession({ path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.session' } })
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.session', callerTag: 'caller-b' })
      expect(openResolved).toHaveBeenCalledTimes(4)

      // Reloading and disposing again does not stack interceptors, and stale callbacks from mount #1 remain permanently inactive.
      const second = mountInterceptor()
      await second.await()
      const reloadedDesktop = callerDesktopA.open!
      await expect(reloadedDesktop({ path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true } })
      expect(openResolved).toHaveBeenCalledTimes(5)
      await expect(detachedDesktop({ path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(openResolved).toHaveBeenCalledTimes(5)
      await second.dispose()
      expect(Object.getOwnPropertyDescriptor(desktopTarget, 'open')?.get).toBe(initialDesktopDescriptor?.get)
      await expect(reloadedDesktop.call(globalThis, { path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      await expect(callerDesktopA.open({ path: '/book/契约.md' })).resolves.toEqual({ ok: true, value: { opened: true, native: 'remote.desktopFiles' } })
      expect(openResolved).toHaveBeenCalledTimes(5)
      expect(nativeCalls.at(-1)).toMatchObject({ service: 'remote.desktopFiles', callerTag: 'caller-a' })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
