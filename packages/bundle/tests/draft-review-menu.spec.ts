import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { callStudy } from '../src/client/api'
import { DraftReviewMenu } from '../src/client/editor/DraftReviewMenu'
import type { DraftReviewStatus } from '../src/study/types'

vi.mock('../src/client/api', () => ({ callStudy: vi.fn() }))
const request = vi.mocked(callStudy)
const candidate = { ref: { space: 'book:a', path: '草稿区/草稿/卷01-开篇/稿2.md' }, hash: '稿件哈希' }
const confirm = vi.fn()
const props = { sessionId: 'session', candidate, refresh: 0, busy: false, confirm, sections: [{ id: 'edit', items: [] }],
  x: 0, y: 0, bounds: { width: 300, height: 400 }, header: '当前段落', onClose: vi.fn() }
let renderer: ReactTestRenderer
const button = () => renderer.root.findByProps({ role: 'menuitem', 'aria-label': '保存并送审…' })
const note = () => renderer.root.findByProps({ id: button().props['aria-describedby'] }).children.join('')
afterEach(() => { act(() => renderer.unmount()); vi.clearAllMocks() })

it('打开和刷新备选稿菜单时先禁用；已过期显示原因，只有新核对通过才能打开确认', async () => {
  let answer!: (status: DraftReviewStatus) => void
  const hold = () => request.mockReturnValueOnce(new Promise<DraftReviewStatus>(resolve => { answer = resolve }))
  hold()
  await act(async () => { renderer = create(React.createElement(DraftReviewMenu, props)) })
  expect(button().props.disabled).toBe(true)
  expect(note()).toContain('核对')
  expect(request).toHaveBeenCalledWith('session', 'draft-review-status', candidate, expect.any(AbortSignal))
  await act(async () => answer({ eligible: false, reason: '该章已有更新版本，请打开最新稿后继续修改' }))
  expect(button().props.disabled).toBe(true)
  expect(note()).toContain('已有更新版本')
  act(() => button().props.onClick())
  expect(confirm).not.toHaveBeenCalled()

  hold()
  await act(async () => renderer.update(React.createElement(DraftReviewMenu, { ...props, refresh: 1 })))
  await act(async () => answer({ eligible: true }))
  expect(button().props.disabled).toBe(false)
  act(() => button().props.onClick())
  expect(confirm).toHaveBeenCalledTimes(1)
  request.mockRejectedValueOnce(new Error('断开'))
  await act(async () => renderer.update(React.createElement(DraftReviewMenu, { ...props, refresh: 2 })))
  expect(button().props.disabled).toBe(true)
  expect(note()).toContain('重新打开菜单')
})

it('普通文档不查询；切换备选稿后忽略迟到的上一稿可送审答复', async () => {
  await act(async () => { renderer = create(React.createElement(DraftReviewMenu, { ...props, candidate: undefined })) })
  expect(request).not.toHaveBeenCalled()
  expect(renderer.root.findAllByProps({ 'aria-label': '保存并送审…' })).toHaveLength(0)
  let late!: (status: DraftReviewStatus) => void
  request.mockReturnValueOnce(new Promise<DraftReviewStatus>(resolve => { late = resolve }))
  await act(async () => renderer.update(React.createElement(DraftReviewMenu, props)))
  request.mockResolvedValueOnce({ eligible: false, reason: '另一份备选稿版本过低' })
  await act(async () => renderer.update(React.createElement(DraftReviewMenu, { ...props, candidate: { ...candidate, hash: '另一个版本' } })))
  await act(async () => late({ eligible: true }))
  expect(button().props.disabled).toBe(true)
  expect(note()).toBe('另一份备选稿版本过低')
})
