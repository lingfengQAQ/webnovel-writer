import React from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileTypeIcon } from '@deepseek-ai/dsh-client-ui-primitives'
import { WorkspaceStudyTabs } from '../src/client/browser'
import { createEditorStore } from '../src/client/store'
import type { ClientHost } from '../src/client/host'
import type { StudyShelf } from '../src/study/types'

type Frame = { kind: 'ready' } | { kind: 'change'; change: { absolutePath: string } }
const entry = (path: string, directory = false) => ({ ref: { space: 'book:a', path }, name: path.split('/').at(-1)!, directory, draft: false, absolutePath: '/w/甲/' + path })
const trees: Record<string, object[]> = {
  '': [entry('卷01', true), entry('设定.md'), entry('备忘.txt'), entry('配置.json'), entry('封面.png')],
  '卷01': [entry('卷01/0001.md')],
}
const shelf = { workspace: '/w', books: [{ id: 'book:a', name: '甲', progress: '第1章', absolutePath: '/w/甲' }], shared: false }
const renderers: ReactTestRenderer[] = []
let hold: Set<string>
let held: (() => void)[]
let streams: { sessionId: string; target: unknown; signal: AbortSignal; push(frame: Frame): void }[]
let watchProtocol: StudyShelf['watchProtocol']
let watchFailure: boolean

beforeEach(() => {
  hold = new Set(); held = []; streams = []
  watchProtocol = 'location'; watchFailure = false
  vi.stubGlobal('window', { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const method = url.split('/').at(-1)!
    const body = JSON.parse(init.body as string) as { ref?: { path: string } }
    const key = method === 'tree' ? 'tree:' + body.ref!.path : method
    if (hold.has(key)) await new Promise<void>(resolve => held.push(resolve))
    const value = method === 'shelf' ? { ...shelf, watchProtocol } : method === 'tree' ? trees[body.ref!.path] : []
    return new Response(JSON.stringify({ ok: true, value }), { status: 200 })
  }))
})
afterEach(async () => {
  await act(async () => { for (const renderer of renderers.splice(0)) renderer.unmount() })
  vi.unstubAllGlobals()
})

function remote() {
  return {
    workspaceFiles: {
      async *changes(sessionId: string, target: unknown, signal: AbortSignal) {
        const queue: Frame[] = []
        let wake: (() => void) | undefined
        streams.push({ sessionId, target, signal, push(frame) { queue.push(frame); wake?.() } })
        if (watchFailure) throw new Error('workspace-file/host-not-authorized')
        signal.addEventListener('abort', () => wake?.(), { once: true })
        while (!signal.aborted) {
          if (queue.length) yield queue.shift()!
          else await new Promise<void>(resolve => { wake = resolve })
        }
      },
    },
    $stream<T>({ open }: { open(signal: AbortSignal): AsyncIterable<T> }) {
      const abort = new AbortController()
      return {
        async *[Symbol.asyncIterator]() {
          for await (const value of open(abort.signal)) yield { value, accept() {} }
        },
        async dispose() { abort.abort() },
      }
    },
  }
}
const wait = (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
async function mount() {
  const host = { sessions: { list: { getSnapshot: () => ({ byId: { s: { retainedBy: { mainView: 1 } } } }), subscribe: () => () => {} } }, get: (name: string) => name === 'remote' ? remote() : undefined }
  let renderer!: ReactTestRenderer
  await act(async () => {
    renderer = create(React.createElement(WorkspaceStudyTabs, { wide: true, expandSidebar() {}, renderSlot: () => null, useSessions: (() => undefined) as never, useSectionScroller: () => ({ bindScrollerRef() {} }), host: host as unknown as ClientHost, store: createEditorStore() }))
  })
  renderers.push(renderer)
  await wait(); await wait()
  return renderer
}
function text(node: ReactTestInstance): string { return node.children.map(child => typeof child === 'string' ? child : text(child)).join('') }
const row = (renderer: ReactTestRenderer, name: string) => renderer.root.findAllByType('button').find(button => text(button).startsWith(name))
const release = async () => { hold.clear(); for (const resolve of held.splice(0)) resolve(); await wait(); await wait() }

describe('书房文件树', () => {
  it.each(['location', 'path'] as const)('按宿主声明的 %s 协议监听书架及展开目录，折叠后释放', async protocol => {
    watchProtocol = protocol
    const renderer = await mount()
    const target = (path: string) => protocol === 'location' ? { path } : path
    expect(streams.map(stream => stream.target)).toEqual(expect.arrayContaining([target('/w'), target('/w/甲')]))
    await act(async () => { row(renderer, '卷01')!.props.onClick() })
    const sub = streams.at(-1)!
    expect(sub.sessionId).toBe('s')
    expect(sub.target).toStrictEqual(target('/w/甲/卷01'))
    expect(sub.signal.aborted).toBe(false)
    await act(async () => { row(renderer, '卷01')!.props.onClick() })
    expect(sub.signal.aborted).toBe(true)
  })

  it('监听能力不明时保留书架和手动刷新，不猜测协议', async () => {
    watchProtocol = 'unavailable'
    const renderer = await mount()
    expect(text(renderer.root)).toContain('目录自动刷新暂不可用，请手动刷新')
    expect(row(renderer, '设定.md')).toBeDefined()
    expect(streams).toHaveLength(0)
  })

  it('监听被拒绝不降级为旧版路径重试', async () => {
    watchFailure = true
    const renderer = await mount()
    expect(text(renderer.root)).toContain('目录自动刷新暂不可用，请手动刷新')
    expect(streams).toHaveLength(2)
    expect(streams.map(stream => stream.target)).toEqual(expect.arrayContaining([{ path: '/w' }, { path: '/w/甲' }]))
  })

  it('首次读取书房时才显示顶部提示', async () => {
    hold.add('shelf')
    const renderer = await mount()
    expect(text(renderer.root)).toContain('正在读取书房…')
    await release()
    expect(text(renderer.root)).not.toContain('正在读取书房…')
    expect(row(renderer, '卷01')).toBeDefined()
  })

  it('展开目录触发的监听刷新不在顶部插入占位，也不丢展开状态', async () => {
    const renderer = await mount()
    hold.add('tree:卷01')
    await act(async () => { row(renderer, '卷01')!.props.onClick() })
    expect(renderer.root.findAllByProps({ role: 'status', 'aria-label': '读取中…' })).toHaveLength(1)
    await release()
    expect(row(renderer, '0001.md')).toBeDefined()

    hold.add('shelf'); hold.add('tree:'); hold.add('tree:卷01')
    await act(async () => { streams.at(-1)!.push({ kind: 'ready' }) })
    await wait(300)
    expect(held.length).toBeGreaterThan(0)
    expect(text(renderer.root)).not.toContain('正在读取书房…')
    expect(renderer.root.findAllByProps({ role: 'status', 'aria-label': '读取中…' })).toHaveLength(0)
    expect(row(renderer, '0001.md')).toBeDefined()
    await release()
    expect(row(renderer, '卷01')!.props['aria-expanded']).toBe(true)
    expect(row(renderer, '0001.md')).toBeDefined()
  })

  // The real classification is DSH's (checked in the browser by study-tree-probe); here the row hands its own name to it.
  it('按文件名交给 DSH 文件类型图标', async () => {
    const renderer = await mount()
    const kind = (name: string) => row(renderer, name)!.findByType(FileTypeIcon).props.kind
    expect(kind('设定.md')).toBe('markdown')
    expect(kind('备忘.txt')).toBe('other')
    expect(kind('配置.json')).toBe('json')
    expect(kind('封面.png')).toBe('image')
    expect(row(renderer, '卷01')!.findAllByType(FileTypeIcon)).toHaveLength(0)
  })
})
