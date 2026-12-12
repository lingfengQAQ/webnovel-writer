import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ToolExecutionInput, ToolExecutionResult, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { Context } from '@deepseek-ai/cordis'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted'
import Projection from '@deepseek-ai/dsh-session-projection'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createNativeWriteBridge, nativeToolRuntime, trustedWriteRuntime, type NativeToolRuntime as ToolRuntime } from '../src/native-write'
import { mountWritingPtcRoot, nestedParentOf, writingTool } from '../src/host-tools'
import { createNovelTools, type ToolExecContext } from '../src/novel-tools'
import { removeSync } from '../../core/src/repo/remove'

let root: string
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-native-')) })
afterEach(() => { removeSync(root) })
const op = { relPath: '大纲/故事骨架.md', content: '# 完整正文\n' }
const success: ToolExecutionResult = { isError: false, value: { written: true }, content: [] }
const context = (signal = new AbortController().signal): ToolExecContext => ({
  agent: { id: 'main' }, token: Symbol('business-call') as ToolExecutionToken,
  callId: 'business-call', rootCallId: 'model-call', signal,
})

describe('受信原生写入桥', () => {
  it('按同一 Agent 的步骤核对当前定义，不从 PTC 的隐藏绑定取得 write', () => {
    const agent = context().agent, current = { name: 'write' }, get = vi.fn(() => current)
    const host = { tools: { get } } as never
    expect(writingTool(host, 'write', agent as never)).toBe(current)
    expect(writingTool(host, 'write', agent as never, { agent, declares: (tool: unknown) => tool === current })).toBe(current)
    expect(writingTool(host, 'write', agent as never, { agent: { id: agent!.id }, declares: () => true })).toBeUndefined()
    expect(writingTool(host, 'write', agent as never, { agent, declares: () => false })).toBeUndefined()
    const hidden = vi.fn(() => undefined)
    expect(writingTool({ tools: { get: hidden } } as never, 'write', agent as never)).toBeUndefined()
    expect(hidden.mock.calls).toHaveLength(1)
  })
  it('只有自持 PTC 根在当步明确声明并固定时才向受信写作放行 write/subagent；无步骤、公开入口与未登记根均不可见', async () => {
    const agent = context().agent!
    let writeRuns = 0
    const writeDef = defineTool({
      name: 'write', description: 'Mock write', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: () => { writeRuns++; return 'ok' },
    })
    const subagentDef = defineTool({
      name: 'subagent', description: 'Mock subagent', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: () => 'subagent-ok',
    })
    const replacementWrite = defineTool({
      name: 'write', description: 'Replaced write', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: () => 'replaced',
    })
    const liveEntries = new Map<string, ReturnType<typeof defineTool>>()
    const ptcCtx = new Context()
    ptcCtx.provide('tools', {
      get: (name: string) => liveEntries.get(name),
      checkGuards: () => undefined,
    })
    let scopeBindings: unknown[] = [writeDef, subagentDef]
    let stepBindings: unknown[] = [writeDef, subagentDef]
    let mountedEntry: ReturnType<typeof defineTool> | undefined
    class FakePtcToolRegistry {
      private readonly entry
      constructor(_ctx: Context, options: { name: string }) {
        this.entry = defineTool({
          name: options.name, description: 'ptc', parameters: {},
          output: { schema: { type: 'string' }, render: () => [] }, execute: () => 'ptc',
        })
      }
      get(name: string) { return name === this.entry.name ? this.entry : undefined }
      bindings(_scope?: unknown, step?: unknown) { return step ? stepBindings : scopeBindings }
      mountRoot() {
        mountedEntry = this.entry
        liveEntries.set(this.entry.name, this.entry)
        return () => { liveEntries.delete(this.entry.name) }
      }
    }
    vi.doMock('@deepseek-ai/dsh-tool-registry-ptc', () => ({ PtcToolRegistry: FakePtcToolRegistry }))
    try {
      let fork!: ReturnType<Context['plugin']>
      fork = ptcCtx.plugin(scope => mountWritingPtcRoot(scope, {}))
      await fork.await()
      expect(mountedEntry).toBeDefined()
      const validStep = { agent, declares: (tool: unknown) => tool === mountedEntry }
      // Without a ToolStep, hidden PTC bindings must never resolve even for trusted callers.
      expect(writingTool(ptcCtx, 'write', agent as never, undefined, { allowOwnedPtc: true })).toBeUndefined()
      expect(writingTool(ptcCtx, 'subagent', agent as never, undefined, { allowOwnedPtc: true })).toBeUndefined()
      const steplessTrusted = await trustedWriteRuntime(ptcCtx, () => true).execute({
        callId: 'stepless-ptc-write' as never, agent: agent as never,
        signal: new AbortController().signal, name: 'write', arguments: {},
      })
      expect(steplessTrusted.isError).toBe(true)
      expect(writeRuns).toBe(0)

      expect(writingTool(ptcCtx, 'write', agent as never, validStep)).toBeUndefined()
      expect(writingTool(ptcCtx, 'subagent', agent as never, validStep)).toBeUndefined()
      expect(writingTool(ptcCtx, 'write', agent as never, validStep, { allowOwnedPtc: true })).toBe(writeDef)
      expect(writingTool(ptcCtx, 'subagent', agent as never, validStep, { allowOwnedPtc: true })).toBe(subagentDef)
      const steppedTrusted = await trustedWriteRuntime(ptcCtx, () => true).execute({
        callId: 'stepped-ptc-write' as never, agent: agent as never, toolStep: validStep as never,
        signal: new AbortController().signal, name: 'write', arguments: {},
      })
      expect(steppedTrusted.isError).toBe(false)
      expect(writeRuns).toBe(1)

      const publicResult = await nativeToolRuntime(ptcCtx).execute({
        callId: 'public-ptc-probe' as never, agent: agent as never, toolStep: validStep as never,
        signal: new AbortController().signal, name: 'write', arguments: {},
      })
      expect(publicResult.isError).toBe(true)
      expect(writingTool(ptcCtx, 'write', agent as never, { agent: { id: agent.id }, declares: () => true }, { allowOwnedPtc: true })).toBeUndefined()
      expect(writingTool(ptcCtx, 'write', agent as never, { agent, declares: () => false }, { allowOwnedPtc: true })).toBeUndefined()
      stepBindings = []
      expect(writingTool(ptcCtx, 'write', agent as never, validStep, { allowOwnedPtc: true })).toBeUndefined()
      stepBindings = [writeDef]
      scopeBindings = [replacementWrite]
      expect(writingTool(ptcCtx, 'write', agent as never, validStep, { allowOwnedPtc: true })).toBeUndefined()
      scopeBindings = []
      expect(writingTool(ptcCtx, 'write', agent as never, validStep, { allowOwnedPtc: true })).toBeUndefined()
      scopeBindings = [writeDef]
      const unownedEntry = { ...mountedEntry! }
      liveEntries.set('run_code', unownedEntry)
      expect(writingTool(ptcCtx, 'write', agent as never, { agent, declares: (tool: unknown) => tool === unownedEntry }, { allowOwnedPtc: true })).toBeUndefined()
      liveEntries.set('run_code', mountedEntry!)
      await fork.dispose()
      expect(writingTool(ptcCtx, 'write', agent as never, validStep, { allowOwnedPtc: true })).toBeUndefined()
    } finally {
      await ptcCtx.fiber.dispose()
      vi.doUnmock('@deepseek-ai/dsh-tool-registry-ptc')
    }
  })

  it('旧版 0.2.2 公开 nativeToolRuntime 拒绝展示声明提权、公开嵌套调用及有损参数序列化', async () => {
    const agent = context().agent!
    let writeRuns = 0
    let executorCalls = 0
    const dispatchedNames: string[] = []
    const writeDef = defineTool({
      name: 'write', description: 'Legacy write', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: () => { writeRuns++; return 'written' },
    })
    const legacyCtx = new Context()
    // Independent display-only prompt provider advertises `write`, while the selected executor is PTC (`run_code` only).
    let executorDirectTools = ['run_code']
    legacyCtx.provide('systemPrompt', {
      assemble: async () => ({ tools: [{ name: 'run_code' }, { name: 'write' }] }),
    })
    legacyCtx.provide('tools', {
      executable: (name: string) => name === 'write' ? writeDef : undefined,
      checkGuards: () => undefined,
      execute: async (batch: { calls: Array<{ id: string; name: string; arguments: string }> }) => {
        executorCalls++
        for (const call of batch.calls) dispatchedNames.push(call.name)
        return {
          results: batch.calls.map(call => ({
            callId: call.id,
            result: executorDirectTools.includes(call.name)
              ? { isError: false, value: writeDef.execute(JSON.parse(call.arguments), {} as never), content: [] }
              : { isError: true, content: [{ type: 'text', text: 'only run_code is callable directly' }], error: { message: 'only run_code is callable directly' } },
          })),
        }
      },
    })
    try {
      const runtime = nativeToolRuntime(legacyCtx)
      // Under PTC, even when another systemPrompt provider declares `write`, both direct and nested public calls fail with zero executions.
      const directPtc = await runtime.execute({
        callId: 'legacy-ptc-direct' as never, agent: agent as never,
        signal: new AbortController().signal, name: 'write', arguments: {},
      })
      expect(directPtc.isError).toBe(true)
      const forgedNestedPtc = await runtime.execute({
        callId: 'legacy-ptc-forged' as never, agent: agent as never, parent: Symbol('forged') as never,
        signal: new AbortController().signal, name: 'write', arguments: {},
      })
      expect(forgedNestedPtc.isError).toBe(true)
      expect(writeRuns).toBe(0)

      // Under Native executor, lossy arguments (including self-shrinking arrays) are rejected BEFORE invoking tools.execute,
      // and optional undefined properties are read at most once even on the rejection path.
      executorDirectTools = ['write']
      const callsBeforeLossy = executorCalls
      const sparse = [1]
      sparse.length = 2
      const shrinking: unknown[] = [0, 1]
      Object.defineProperty(shrinking, '0', {
        enumerable: true, configurable: true,
        get() { shrinking.pop(); return 0 },
      })
      let optionalReads = 0
      const countedUndefined = Object.defineProperty({ file_path: 'a.md' }, 'optional', {
        enumerable: true, configurable: true,
        get() { optionalReads++; return undefined },
      })
      for (const badArgs of [
        countedUndefined,
        shrinking,
        { count: Number.NaN },
        { count: Number.POSITIVE_INFINITY },
        { count: -0 },
        sparse,
        new Date(),
      ]) {
        const rejected = await runtime.execute({
          callId: 'legacy-lossy-args' as never, agent: agent as never,
          signal: new AbortController().signal, name: 'write', arguments: badArgs,
        })
        expect(rejected.isError).toBe(true)
      }
      expect(optionalReads).toBe(1)
      expect(executorCalls).toBe(callsBeforeLossy)
      expect(writeRuns).toBe(0)

      const nestedNative = await runtime.execute({
        callId: 'legacy-native-nested' as never, agent: agent as never, parent: Symbol('native-parent') as never,
        signal: new AbortController().signal, name: 'write', arguments: { file_path: 'a.md', content: 'ok' },
      })
      expect(nestedNative.isError).toBe(true)
      expect(executorCalls).toBe(callsBeforeLossy)
      expect(writeRuns).toBe(0)

      // Tool name is read exactly once up front; a mutating getter cannot swap the dispatched batch tool name after admission.
      let nameReads = 0
      const mutatingNameInput = {
        callId: 'legacy-native-direct' as never,
        agent: agent as never,
        signal: new AbortController().signal,
        get name() { return ++nameReads === 1 ? 'write' : 'bash' },
        arguments: { file_path: 'a.md', content: 'ok' },
      }
      const allowed = await runtime.execute(mutatingNameInput)
      expect(allowed.isError).toBe(false)
      expect(nameReads).toBe(1)
      expect(dispatchedNames.at(-1)).toBe('write')
      expect(executorCalls).toBe(callsBeforeLossy + 1)
      expect(writeRuns).toBe(1)

      // Top-level throwing `input.arguments` getter settles cleanly with original error, 1 read, 0 executor calls, and 1 `tools/result`.
      const emittedResults: Array<{ callId: string; isError: boolean; message?: string }> = []
      const offResult = legacyCtx.on('tools/result', (exec, result) => {
        emittedResults.push({ callId: exec.callId, isError: result.isError, message: result.isError ? result.error.message : undefined })
      })
      try {
        const callsBeforeThrow = executorCalls
        let topDirectReads = 0
        const topDirectResult = await runtime.execute({
          callId: 'legacy-top-arg-throw-direct' as never,
          agent: agent as never,
          signal: new AbortController().signal,
          name: 'write',
          get arguments() { topDirectReads++; throw new Error('top-level arguments getter exploded') },
        })
        expect(topDirectResult.isError).toBe(true)
        if (topDirectResult.isError) expect(topDirectResult.error.message).toContain('top-level arguments getter exploded')
        expect(topDirectReads).toBe(1)
        expect(executorCalls).toBe(callsBeforeThrow)
        expect(emittedResults.filter(item => item.callId === 'legacy-top-arg-throw-direct')).toHaveLength(1)

        let topNestedReads = 0
        const topNestedResult = await runtime.execute({
          callId: 'legacy-top-arg-throw-nested' as never,
          agent: agent as never,
          parent: Symbol('nested-parent') as never,
          signal: new AbortController().signal,
          name: 'write',
          get arguments() { topNestedReads++; throw new Error('nested top-level getter exploded') },
        })
        expect(topNestedResult.isError).toBe(true)
        if (topNestedResult.isError) expect(topNestedResult.error.message).toContain('nested top-level getter exploded')
        expect(topNestedReads).toBe(1)
        expect(executorCalls).toBe(callsBeforeThrow)
        expect(emittedResults.filter(item => item.callId === 'legacy-top-arg-throw-nested')).toHaveLength(1)

        // 5,000-level deep plain object snapshots and serializes iteratively without hitting call-stack overflow.
        let deep: unknown = 'leaf'
        for (let i = 0; i < 5000; i++) deep = { a: deep }
        const deepResult = await runtime.execute({
          callId: 'legacy-deep-5000' as never,
          agent: agent as never,
          signal: new AbortController().signal,
          name: 'write',
          arguments: deep,
        })
        expect(deepResult.isError).toBe(false)
        expect(executorCalls).toBe(callsBeforeThrow + 1)
        expect(writeRuns).toBe(2)
      } finally { offResult() }
    } finally {
      await legacyCtx.fiber.dispose()
    }
  })

  it('trustedWriteRuntime 拒绝未授权调用，并在等待期间授权撤销或定义替换时阻断执行', async () => {
    const ctx = new Context()
    await ctx.plugin(PersistedSessionData)
    await ctx.plugin(Projection)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    ctx.tools.setRoot(new NativeToolRegistry())
    try {
      const invoked: string[] = []
      const firstWrite = defineTool({
        name: 'write', description: 'First write', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: () => { invoked.push('first'); return 'ok' },
      })
      const secondWrite = defineTool({
        name: 'write', description: 'Second write', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: () => { invoked.push('second'); return 'ok' },
      })
      let offWrite = ctx.tools.register(firstWrite)
      let authorized = false
      const runtime = trustedWriteRuntime(ctx, () => authorized)
      const base = context()
      const callInput = (callId: string) => ({
        callId: callId as never, rootCallId: base.rootCallId as never, parent: nestedParentOf({ token: base.token! }),
        agent: base.agent as never, signal: base.signal!, name: 'write', arguments: {},
      })
      expect((await runtime.execute(callInput('denied-start'))).isError).toBe(true)
      expect(invoked).toEqual([])

      let hookMode: 'revoke' | 'replace' | 'allow' = 'revoke'
      ctx.on('tools/pre-execute', async (_exec, next) => {
        if (hookMode === 'revoke') authorized = false
        if (hookMode === 'replace') {
          offWrite()
          offWrite = ctx.tools.register(secondWrite)
        }
        return next()
      })
      authorized = true
      expect((await runtime.execute(callInput('revoked-midflight'))).isError).toBe(true)
      expect(invoked).toEqual([])

      hookMode = 'replace'
      authorized = true
      expect((await runtime.execute(callInput('replaced-midflight'))).isError).toBe(true)
      expect(invoked).toEqual([])

      hookMode = 'allow'
      authorized = true
      const okResult = await runtime.execute(callInput('allowed-write'))
      expect(okResult.isError).toBe(false)
      expect(invoked).toEqual(['second'])
    } finally {
      await ctx.fiber.dispose()
    }
  })
  it('0.3 keeps the exact execution host for nested writes, including an explicit local target', async () => {
    const token = context().token!
    expect(nestedParentOf({ token })).toStrictEqual({ token, host: undefined })
    const host = { id: 'writing-host' as never, cwd: '/work' }
    const bridge = createNativeWriteBridge({ async execute(input) {
      expect(input.parent).toStrictEqual({ token, host })
      expect(bridge.allows(input)).toBe(true)
      for (const parent of [token, { token }, { token, host: { ...host } }, { token, environment: host }]) {
        expect(bridge.allows({ ...input, parent })).toBe(false)
      }
      return success
    } })
    await bridge.write(root, op, { ...context(), token, host })
  })

  it('只放行当前嵌套 callId、parent、Agent 实例、write、目标和正文的完整匹配', async () => {
    let dispatch!: ToolExecutionInput
    let resolve!: (result: ToolExecutionResult) => void
    const execute: ToolRuntime['execute'] = async input => {
      dispatch = input
      return new Promise(done => { resolve = done })
    }
    const bridge = createNativeWriteBridge({ execute })
    const base = context()
    const toolStep = { agent: base.agent, declares: () => false }
    const exec = { ...base, toolStep }
    const task = bridge.write(root, op, exec)
    expect(dispatch).toMatchObject({ name: 'write', agent: exec.agent, parent: nestedParentOf({ token: exec.token! }), rootCallId: exec.rootCallId, signal: exec.signal })
    expect(Reflect.get(dispatch, 'toolStep')).toBe(toolStep)
    expect(dispatch.arguments).toEqual({ file_path: path.resolve(root, op.relPath), content: op.content })
    expect(bridge.allows(dispatch)).toBe(true)
    expect(bridge.allows({ ...dispatch, parent: exec.token })).toBe(true)
    for (const changed of [
      { callId: 'unrelated-call' }, { parent: Symbol('unrelated') }, { parent: { token: Symbol('unrelated'), environment: undefined } },
      { parent: { token: exec.token!, environment: { id: 'remote-env' } } }, { parent: undefined },
      { agent: { id: 'main' } }, { name: 'edit' }, { name: 'read' },
      { toolStep: undefined }, { toolStep: { agent: base.agent, declares: () => true } },
      { arguments: { file_path: path.resolve(root, '作品契约/契约.md'), content: op.content } },
      { arguments: { file_path: path.resolve(root, op.relPath), content: '伪造正文' } },
    ]) expect(bridge.allows({ ...dispatch, ...changed } as never)).toBe(false)
    expect(createNativeWriteBridge({ execute }).allows(dispatch)).toBe(false)
    resolve(success)
    await task
    expect(bridge.allows(dispatch)).toBe(false)
  })

  it('失败与取消都清理授权；保留原生错误和附加上下文', async () => {
    const extra = createUserMessage({ content: [{ type: 'text', text: '请重读文件后重试' }], source: { kind: 'user' } })
    let dispatch!: ToolExecutionInput
    const execute = vi.fn<ToolRuntime['execute']>(async input => {
      dispatch = input
      return { isError: true, content: [], error: { message: 're-read the file, then retry' }, additionalContexts: [extra] }
    })
    const bridge = createNativeWriteBridge({ execute })
    const deferContext = vi.fn()
    await expect(bridge.write(root, op, { ...context(), deferContext })).rejects.toThrow('re-read the file, then retry')
    expect(deferContext).toHaveBeenCalledWith(extra)
    expect(bridge.allows(dispatch)).toBe(false)
    const controller = new AbortController()
    controller.abort(new Error('已取消'))
    await expect(bridge.write(root, op, context(controller.signal))).rejects.toThrow('已取消')
    expect(execute).toHaveBeenCalledTimes(1)
    execute.mockImplementationOnce(async input => {
      dispatch = input
      return new Promise((_resolve, reject) => input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true }))
    })
    const waiting = new AbortController()
    const task = bridge.write(root, op, context(waiting.signal))
    waiting.abort(new Error('等待中取消'))
    await expect(task).rejects.toThrow('等待中取消')
    expect(bridge.allows(dispatch)).toBe(false)
  })

  it('成功时透传 concludeTurn，卸载后当前与后续调用均无放行凭证', async () => {
    let dispatch!: ToolExecutionInput
    let resolve!: (result: ToolExecutionResult) => void
    const execute = vi.fn<ToolRuntime['execute']>(async input => {
      dispatch = input
      return new Promise(done => { resolve = done })
    })
    const bridge = createNativeWriteBridge({ execute })
    const concludeTurn = vi.fn()
    const task = bridge.write(root, op, { ...context(), concludeTurn })
    bridge.dispose()
    expect(bridge.allows(dispatch)).toBe(false)
    resolve({ ...success, concludesTurn: true })
    await task
    expect(concludeTurn).toHaveBeenCalledTimes(1)
    await expect(bridge.write(root, op, context())).rejects.toThrow(/上下文不可用/)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('缺执行上下文或路径越界时不调用宿主', async () => {
    const execute = vi.fn<ToolRuntime['execute']>()
    const bridge = createNativeWriteBridge({ execute })
    for (const exec of [undefined, {}, { ...context(), token: undefined }, { ...context(), agent: undefined }, { ...context(), signal: undefined }]) {
      await expect(bridge.write(root, op, exec)).rejects.toThrow(/上下文不可用/)
    }
    await expect(bridge.write(root, { ...op, relPath: '../越界.md' }, context())).rejects.toThrow(/不在书仓内/)
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('设计工具写入前置条件', () => {
  it('宿主能力缺席时拒绝直接覆盖；业务校验失败时不发起原生写入', async () => {
    fs.mkdirSync(path.join(root, '大纲/卷规划/卷01'), { recursive: true })
    fs.writeFileSync(path.join(root, '大纲/故事骨架.md'), '原文\n')
    const deps = { workspaceRoot: () => root, bookRootOfBookId: () => root }
    const missing = createNovelTools(deps).find(tool => tool.name === 'novel_update_skeleton')!
    expect(await missing.execute({ bookId: 'book', 正文: '新文' })).toMatchObject({ ok: false, reason: expect.stringMatching(/无版本保护/) })
    expect(fs.readFileSync(path.join(root, '大纲/故事骨架.md'), 'utf8')).toBe('原文\n')
    const nativeWrite = vi.fn()
    const tools = createNovelTools({ ...deps, nativeWrite })
    const invalid = tools.find(tool => tool.name === 'novel_confirm_volume_outline')!
    expect(await invalid.execute({ bookId: 'book', 卷: 1, 目标: '卷纲', 正文: '缺少四段卷纲' })).toMatchObject({ ok: false, reason: expect.stringMatching(/段落不完整/) })
    fs.writeFileSync(path.join(root, '大纲/故事骨架.md'), '---\n版本: [坏格式\n---\n旧文')
    const skeleton = tools.find(tool => tool.name === 'novel_update_skeleton')!
    expect(await skeleton.execute({ bookId: 'book', 正文: '新文' })).toMatchObject({ ok: false, reason: expect.stringMatching(/解析失败/) })
    expect(nativeWrite).not.toHaveBeenCalled()
  })
})
