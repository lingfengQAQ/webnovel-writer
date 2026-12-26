import React, { type ComponentType } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DocumentPreviewRegistry } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/document/registry.ts'
import { absoluteFileAddress, parseFileAddress, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { ClientHost } from '../src/client/host'
import { installNativeDocuments } from '../src/client/native-documents'
import { createEditorStore, fileKey } from '../src/client/store'
import { callStudy } from '../src/client/api'

vi.mock('../src/client/api', () => ({ callStudy: vi.fn() }))
// Exercise DSH's actual registration and suffix ordering without starting the shell's Zustand runtime.
vi.mock('@deepseek-ai/dsh-client-store', () => ({ notifySubscribers: vi.fn() }))
vi.mock('../src/client/editor', () => ({
  EditorPanel: ({ plainText }: { plainText: boolean }) => plainText ? '纯文本编辑' : '书房编辑',
}))

const body = 'sidebar.right.tab.document'
const title = 'sidebar.right.pane.tab.title'
const plugin = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview'
const markdown = plugin + '/markdown'
const plain = plugin + '/text'
const editor = '@linfengqaqtat/dsh-scriptor/editor'
const file = {
  ref: { space: 'book:demo', path: '章节.md' }, owner: '演示', name: '章节.md',
  absolutePath: 'D:\\书仓\\章节.md', body: '已保存的正文', hash: 'old', version: 1,
}
const address = sessionFileAddress('s', file.absolutePath)
const content = { kind: 'text', text: '---\n版本: 1\n---\n已保存的正文\n~~~yaml\n章节: 1\n~~~', eof: true, pages: [] }
const renderers: ReactTestRenderer[] = []
afterEach(async () => {
  await act(async () => { for (const renderer of renderers.splice(0)) renderer.unmount() })
  vi.resetAllMocks()
})

function fixture() {
  const store = createEditorStore()
  const native = vi.fn(({ content }) => content.text)
  const registry = new DocumentPreviewRegistry()
  registry.register({ id: markdown, extensions: ['md', 'markdown'], priority: 'builtin', title: () => 'Markdown', loading: 'text-pages', wrap: false })
  const components = new Map<string, ComponentType<object>>()
  const textStore = {}
  const dispose: (() => void)[] = []
  const get = (name: string) => name === 'documentPreviews' ? registry : undefined
  const host = {
    get,
    inject(names: string[], install: (scope: object) => void) {
      expect(names).toEqual(['documentPreviews'])
      install({ slots: this.slots, get, documentPreviews: registry, effect: (run: () => () => void) => { dispose.push(run()) } })
    },
    slots: {
      entries: (name: string) => name === title ? [{ options: { key: plugin }, component: () => null }]
        : name === 'sidebar.right.pane.tab' ? [{ options: { key: plugin }, store: textStore }]
        : [markdown, plain].map(key => ({ options: { key }, component: native, locale: 'documentMarkdown' })),
      register: ({ name, key, store }: { name: string; key: string; store?: object }, component: ComponentType<object>) => {
        if (name === title) expect(store).toBe(textStore)
        components.set(name + key, component)
        return () => components.delete(name + key)
      },
      inject: (_: string, install: () => () => void) => { dispose.push(install()) },
    },
    effect() {},
  } as unknown as ClientHost
  installNativeDocuments(host, store, {} as never, {} as never, {} as never)
  const openResource = vi.fn()
  let sequence = 0
  async function mount(resourceAddress = address, { visible = true, started = true } = {}) {
    const id = 'tab-' + ++sequence
    const signal = new AbortController().signal
    const actions = { openResource }
    const useTabInfo = () => ({ tab: { id, contentId: resourceAddress, visible, signal, actions } })
    const path = parseFileAddress(resourceAddress)!.path
    const useResource = () => ({ value: { absolutePath: path.replace(/\//g, '\\'), version: '1' } })
    const props = { useTabInfo, content, resourceAddress, useResource }
    const defaultViewer = registry.candidates(path)[0]?.id ?? plain
    let setViewer!: (key: string) => void
    const selected = vi.fn((tabId: string, key: string) => {
      expect(tabId).toBe(id)
      setViewer(key)
    })
    function Tab() {
      const [rendererId, select] = React.useState<string>()
      setViewer = select
      const byTab = started ? { [id]: { mode: 'text-pages', rendererId } } : {}
      const useStore = (get: (state: object) => unknown) => get({ byTab })
      const Body = components.get(body + (rendererId ?? defaultViewer)) ?? native
      return React.createElement(React.Fragment, null,
        React.createElement(components.get(title + plugin)!, { ...props, useStore, actions: { selected } }),
        started && React.createElement(Body, props))
    }
    let renderer!: ReactTestRenderer
    await act(async () => {
      renderer = create(React.createElement(Tab))
    })
    renderers.push(renderer)
    return {
      selected,
      text: () => JSON.stringify(renderer.toJSON()),
      select: (key: string) => act(async () => { selected(id, key) }),
      start: () => act(async () => { started = true; renderer.update(React.createElement(Tab)) }),
      show: () => act(async () => { visible = true; renderer.update(React.createElement(Tab)) }),
    }
  }
  return { store, native, mount, openResource, components, registry, dispose: () => dispose.reverse().forEach(off => off()) }
}

describe('书房文档的原生 Markdown 预览', () => {
  it('保留内置 Markdown，打开方式追加编辑模式，卸载撤销菜单和渲染器', () => {
    const f = fixture()
    for (const path of ['章节.md', '章节.markdown', 'README.MD']) {
      const viewers = f.registry.candidates(path)
      expect(viewers.map(viewer => viewer.id)).toEqual([markdown, editor])
      expect(viewers.map(viewer => viewer.title())).toEqual(['Markdown', '编辑模式'])
      expect(viewers[1]).toMatchObject({ priority: 'builtin', loading: 'text-pages' })
    }
    expect(f.registry.candidates('笔记.txt')).toHaveLength(0)
    expect(f.components.has(body + '.action' + markdown)).toBe(false)
    expect(f.components.has(body + markdown)).toBe(false)
    expect(f.components.has(body + editor)).toBe(true)
    f.dispose()
    expect(f.registry.candidates('章节.md').map(viewer => viewer.id)).toEqual([markdown])
    expect(f.components.size).toBe(0)
  })

  it('原生读取已启动且标签可见时才自动选中编辑模式，保留用户手选', async () => {
    const f = fixture()
    f.store.receive('s', file)
    vi.mocked(callStudy).mockResolvedValue(file)
    const tab = await f.mount(address, { visible: false, started: false })
    await tab.show()
    expect(tab.selected).not.toHaveBeenCalled()
    await tab.start()
    expect(tab.selected).toHaveBeenCalledExactlyOnceWith('tab-1', editor)
    const hidden = await f.mount(address, { visible: false })
    expect(hidden.selected).not.toHaveBeenCalled()
    await hidden.select(markdown)
    await hidden.show()
    expect(hidden.selected).toHaveBeenCalledExactlyOnceWith('tab-2', markdown)
    expect(hidden.text()).toContain('已保存的正文')
  })

  it('书房识别迟到时不能抢回用户已选的 Markdown', async () => {
    const f = fixture()
    const pending = Promise.withResolvers<unknown>()
    vi.mocked(callStudy).mockReturnValueOnce(pending.promise)
    const tab = await f.mount()
    expect(callStudy).toHaveBeenCalledTimes(1)
    await tab.select(markdown)
    await act(async () => { pending.resolve(file); await pending.promise })
    expect(tab.selected).toHaveBeenCalledExactlyOnceWith('tab-1', markdown)
    expect(tab.text()).toContain('已保存的正文')
  })

  it('只切换当前标签，原封转交 DSH 的已保存内容，往返不覆盖修改或触发保存', async () => {
    const f = fixture()
    vi.mocked(callStudy).mockResolvedValue(file)
    const first = await f.mount(), second = await f.mount()
    const key = fileKey(file.ref)
    await act(async () => { f.store.updateBuffer('s', key, { text: '未写入磁盘' }) })
    expect(first.text()).toContain('书房编辑')
    expect(first.text()).toContain('未保存修改')
    f.native.mockClear()
    await first.select(markdown)
    expect(first.text()).toContain('未保存修改')
    expect(first.text()).toContain('已保存的正文')
    expect(first.text()).not.toContain('未写入磁盘')
    expect(f.native.mock.calls.at(-1)?.[0].content).toBe(content)
    expect(second.text()).toContain('书房编辑')
    await first.select(plain)
    expect(first.text()).toContain('版本: 1')
    expect(first.text()).toContain('~~~yaml')
    expect(first.text()).not.toContain('纯文本编辑')
    await first.select(editor)
    expect(first.text()).toContain('书房编辑')
    expect(f.store.get('s').buffers[key]?.text).toBe('未写入磁盘')
    expect(vi.mocked(callStudy).mock.calls.every(([, method]) => method === 'resolve')).toBe(true)
    expect(f.openResource).not.toHaveBeenCalled()
  })

  it('保存编号稿时切到原生预览，标签仍跟随刚生成的新稿', async () => {
    const f = fixture()
    vi.mocked(callStudy).mockResolvedValue(file)
    const tab = await f.mount()
    const key = fileKey(file.ref)
    const next = { ...file, ref: { ...file.ref, path: '稿2.md' }, absolutePath: 'D:\\书仓\\稿2.md', body: '新稿' }
    const pending = Promise.withResolvers<unknown>()
    vi.mocked(callStudy).mockReturnValueOnce(pending.promise)
    let saving!: Promise<void>
    await act(async () => {
      f.store.updateBuffer('s', key, { text: next.body })
      saving = f.store.save('s', key)
    })
    await tab.select(markdown)
    expect(tab.text()).toContain('已保存的正文')
    await act(async () => {
      pending.resolve({ changed: true, document: next })
      await saving
    })
    expect(f.openResource).toHaveBeenCalledExactlyOnceWith(sessionFileAddress('s', next.absolutePath), { replaceTab: true })
    expect(f.store.get('s').buffers[fileKey(next.ref)]?.text).toBe(next.body)
  })

  it('另一会话未认领的文档默认沿用原生组件', async () => {
    const f = fixture()
    f.store.receive('s', file)
    vi.mocked(callStudy).mockResolvedValue(null)
    const ordinary = await f.mount(sessionFileAddress('other', file.absolutePath))
    expect(ordinary.selected).not.toHaveBeenCalled()
    expect(ordinary.text()).toContain('已保存的正文')
    await ordinary.select(editor)
    expect(ordinary.text()).toContain('已保存的正文')
    expect(ordinary.text()).not.toContain('书房编辑')
    expect(f.native.mock.calls.at(-1)?.[0].content).toBe(content)
    expect(f.openResource).not.toHaveBeenCalled()
  })

  it('书房 .txt 仍由原文本编辑器处理，不选用 Markdown 的编辑模式', async () => {
    const f = fixture()
    const note = { ...file, name: '备忘.txt', ref: { ...file.ref, path: '备忘.txt' }, absolutePath: 'D:\\书仓\\备忘.txt' }
    vi.mocked(callStudy).mockResolvedValue(note)
    const tab = await f.mount(sessionFileAddress('s', note.absolutePath))
    expect(tab.selected).not.toHaveBeenCalled()
    expect(tab.text()).toContain('纯文本编辑')
  })

  it('同路径远程主机与非会话地址不查本地书房、不标记脏状态、不替换标签', async () => {
    const f = fixture()
    f.store.receive('s', file)
    f.store.updateBuffer('s', fileKey(file.ref), { text: '本地修改' })
    for (const target of [sessionFileAddress('s', file.absolutePath, 'remote'), absoluteFileAddress(file.absolutePath)]) {
      const remote = await f.mount(target)
      expect(remote.selected).not.toHaveBeenCalled()
      expect(remote.text()).not.toContain('未保存修改')
      expect(remote.text()).toContain('已保存的正文')
      await remote.select(editor)
      expect(remote.text()).not.toContain('未保存修改')
      expect(remote.text()).toContain('已保存的正文')
    }
    expect(callStudy).not.toHaveBeenCalled()
    expect(f.openResource).not.toHaveBeenCalled()
  })
})
