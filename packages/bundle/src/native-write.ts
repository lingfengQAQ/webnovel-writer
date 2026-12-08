import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import * as path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolExecutionInput, ToolExecutionResult, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { hostAdmission, hostStepOf, nestedParentOf, parentEnvironmentOf, parentTokenOf, writingTool } from './host-tools'
import { resolveInsideBook, type FileOp } from '@webnovel/core'
import type { PreToolExec } from './gates'
import type { ToolExecContext } from './novel-tools'

export type NativeWrite = (root: string, op: FileOp, exec?: ToolExecContext) => Promise<void>

export interface NativeToolRuntime { execute(input: ToolExecutionInput): Promise<ToolExecutionResult> }

interface LegacyToolsService {
  executable(name: string, scope?: unknown, toolSet?: unknown): ToolDefinition | undefined
  execute?(input: {
    readonly calls: readonly { readonly type: 'tool-call'; readonly id: ToolCallId; readonly name: string; readonly arguments: string }[]
    readonly signal: AbortSignal
    readonly agent?: unknown
    readonly toolSet?: unknown
  }): Promise<{ readonly results: readonly { readonly result: ToolExecutionResult }[] }>
}

function hasIntrinsicConstructor(prototype: object, name: 'Array' | 'Object'): boolean {
  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
  if (typeof constructor !== 'function') return false
  try {
    return constructor.name === name
      && constructor.prototype === prototype
      && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(name === 'Array' ? Array : Object)
  } catch { return false }
}

function isPlainObjectPrototype(prototype: unknown): boolean {
  return prototype === null || prototype === Object.prototype
    || (typeof prototype === 'object' && Object.getPrototypeOf(prototype) === null && hasIntrinsicConstructor(prototype, 'Object'))
}

function isPlainArrayPrototype(prototype: unknown): boolean {
  return prototype === Array.prototype
    || (Array.isArray(prototype) && hasIntrinsicConstructor(prototype, 'Array') && isPlainObjectPrototype(Object.getPrototypeOf(prototype)))
}

type JsonWalkFrame =
  | { kind: 'array'; source: unknown[]; length: number; index: number; key: number; target: unknown[] }
  | { kind: 'object'; source: Record<string, unknown>; keys: string[]; index: number; key: string; target: Record<string, unknown> }

/** Iteratively validate and detach lossless JSON matching DSH snapshotJsonValue without JS call-stack limits. */
function snapshotLosslessJson(value: unknown): unknown {
  const ancestors = new Set<object>()
  let root: unknown
  let parent: JsonWalkFrame | undefined
  const assign = (item: unknown): void => {
    if (parent === undefined) root = item
    else if (parent.kind === 'array') parent.target[parent.key] = item
    else Object.defineProperty(parent.target, parent.key, { value: item, enumerable: true, configurable: true, writable: true })
  }
  const frames: JsonWalkFrame[] = []
  let current: unknown = value
  for (;;) {
    if (current === null || typeof current === 'boolean' || typeof current === 'string') {
      assign(current)
    } else if (typeof current === 'number') {
      if (!Number.isFinite(current) || Object.is(current, -0)) return undefined
      assign(current)
    } else {
      if (typeof current !== 'object' || ancestors.has(current)) return undefined
      if (Array.isArray(current)) {
        if (!isPlainArrayPrototype(Object.getPrototypeOf(current))) return undefined
        const length = current.length
        if (!Number.isInteger(length) || length < 0 || Reflect.ownKeys(current).length !== length + 1) return undefined
        const target: unknown[] = []
        assign(target)
        frames.push({ kind: 'array', source: current, length, index: 0, key: 0, target })
      } else {
        if (!isPlainObjectPrototype(Object.getPrototypeOf(current))) return undefined
        const keys = Reflect.ownKeys(current)
        if (keys.some(key => typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(current, key))) return undefined
        const target: Record<string, unknown> = {}
        assign(target)
        frames.push({ kind: 'object', source: current as Record<string, unknown>, keys: keys as string[], index: 0, key: '', target })
      }
      ancestors.add(current)
    }

    for (;;) {
      const frame = frames.at(-1)
      if (frame === undefined) return root
      const length = frame.kind === 'array' ? frame.length : frame.keys.length
      if (frame.index >= length) {
        ancestors.delete(frame.source)
        frames.pop()
        continue
      }
      const index = frame.index++
      parent = frame
      if (frame.kind === 'array') {
        if (!Object.prototype.hasOwnProperty.call(frame.source, index)) return undefined
        frame.key = index
        current = frame.source[index]
      } else {
        const key = frame.keys[index]!
        frame.key = key
        current = frame.source[key]
      }
      break
    }
  }
}

/** Iteratively serialize an already-detached lossless JSON value without hitting V8 JSON.stringify stack limits. */
function stringifyJsonValue(root: unknown): string {
  const parts: string[] = []
  const stack: Array<{ kind: 'value'; value: unknown } | { kind: 'literal'; text: string }> = [{ kind: 'value', value: root }]
  while (stack.length > 0) {
    const frame = stack.pop()!
    if (frame.kind === 'literal') { parts.push(frame.text); continue }
    const value = frame.value
    if (value === null || typeof value !== 'object') { parts.push(JSON.stringify(value)); continue }
    if (Array.isArray(value)) {
      parts.push('[')
      stack.push({ kind: 'literal', text: ']' })
      for (let i = value.length - 1; i >= 0; i--) {
        stack.push({ kind: 'value', value: value[i] })
        if (i > 0) stack.push({ kind: 'literal', text: ',' })
      }
      continue
    }
    parts.push('{')
    stack.push({ kind: 'literal', text: '}' })
    const keys = Object.keys(value)
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i]!
      stack.push({ kind: 'value', value: (value as Record<string, unknown>)[key] })
      stack.push({ kind: 'literal', text: `${JSON.stringify(key)}:` })
      if (i > 0) stack.push({ kind: 'literal', text: ',' })
    }
  }
  return parts.join('')
}

/** A composite keeps its nested identity while using the host's policy, observation and settlement stages. */
export function nativeToolRuntime(ctx: Context): NativeToolRuntime {
  const tools = ctx.tools
  const legacy = 'executable' in tools && typeof tools.executable === 'function' ? tools as unknown as LegacyToolsService : undefined
  if (!legacy) {
    const pipeline = new ToolExecutionPipeline(ctx, { get(name, scope, step) {
      if (name !== 'write') return undefined
      return writingTool(ctx, name, scope, step)
    } })
    return { async execute(input) {
      const prepared = await pipeline.prepare(input)
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
      return pipeline.complete(prepared.exec, outcome)
    } }
  }
  // Legacy 0.2.2 exposes executor authority only through root batch execution; public nested calls fail closed.
  const deniedPipeline = new ToolExecutionPipeline(ctx, { get: () => undefined })
  const rejectThroughPipeline = async (frozen: ToolExecutionInput): Promise<ToolExecutionResult> => {
    const prepared = await deniedPipeline.prepare(frozen)
    const outcome = prepared.kind === 'dispatch' ? await deniedPipeline.dispatch(prepared.exec) : prepared
    return deniedPipeline.complete(prepared.exec, outcome)
  }
  const throwingArguments = (error: unknown) => Object.defineProperty({}, 'value', { enumerable: true, get() { throw error } })
  return { async execute(input) {
    // Capture caller-supplied identity fields once up front before touching `input.arguments`,
    // so a throwing top-level `arguments` getter settles cleanly through `deniedPipeline` with one `tools/result`.
    const { callId, rootCallId, name, agent, parent, signal, schema } = input
    const admission = hostAdmission(input)
    const toolSet = 'toolSet' in admission ? admission.toolSet : undefined
    const baseInput: ToolExecutionInput = {
      callId,
      name,
      signal,
      arguments: null,
      ...(rootCallId !== undefined ? { rootCallId } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(parent !== undefined ? { parent } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...admission,
    }
    if (name === 'write' && parent === undefined && typeof legacy.execute === 'function') {
      let detached: unknown
      let serialized: string | undefined
      let snapshotError: unknown
      let threw = false
      try {
        const rawArguments = input.arguments
        detached = snapshotLosslessJson(rawArguments)
        if (detached !== undefined) serialized = stringifyJsonValue(detached)
      } catch (error) { threw = true; snapshotError = error }
      if (threw || detached === undefined || serialized === undefined) {
        return rejectThroughPipeline({
          ...baseInput,
          arguments: threw ? throwingArguments(snapshotError) : undefined,
        })
      }
      try {
        const batch = await legacy.execute({
          calls: [{ type: 'tool-call', id: callId, name: 'write', arguments: serialized }],
          signal,
          ...(agent !== undefined ? { agent } : {}),
          ...(toolSet !== undefined ? { toolSet } : {}),
        })
        const first = batch.results[0]
        if (first) return first.result
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'TOOL_EXECUTOR_UNAVAILABLE')) throw error
      }
      return rejectThroughPipeline({ ...baseInput, arguments: detached })
    }
    let rawArguments: unknown
    try { rawArguments = input.arguments } catch (error) {
      return rejectThroughPipeline({ ...baseInput, arguments: throwingArguments(error) })
    }
    return rejectThroughPipeline({ ...baseInput, arguments: rawArguments })
  } }
}

/** Private runtime for exact bridge dispatches, admitting only the current step's write binding in an owned PTC root. */
export function trustedWriteRuntime(ctx: Context, authorized: (exec: PreToolExec) => boolean): NativeToolRuntime {
  const tools = ctx.tools
  return { async execute(input) {
    const step = hostStepOf(input)
    const resolve = (name: string, caller: unknown, callStep: unknown) => {
      if (name !== 'write' || caller !== input.agent || callStep !== step || !authorized(input)) return undefined
      const executable = Reflect.get(tools, 'executable')
      if (typeof executable === 'function') {
        return Reflect.apply(executable, tools, [name, input.agent, callStep]) as ToolDefinition | undefined
      }
      return writingTool(ctx, name, input.agent, callStep, { allowOwnedPtc: true })
    }
    const expected = resolve(input.name, input.agent, step)
    const pipeline = new ToolExecutionPipeline(ctx, {
      get: (name, caller, callStep) => expected !== undefined && resolve(name, caller, callStep) === expected ? expected : undefined,
    })
    const prepared = await pipeline.prepare(input)
    const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
    return pipeline.complete(prepared.exec, outcome)
  } }
}

/** One exact nested dispatch, scoped to this plugin's dependency lifetime. */
export function createNativeWriteBridge(runtime: NativeToolRuntime) {
  const pending = new Map<string, { parent: ToolExecutionToken; environment: unknown; agent: unknown; step: unknown; file: string; content: string }>()
  let disposed = false
  return {
    allows(exec: PreToolExec): boolean {
      if (disposed || exec.name !== 'write' || exec.callId === undefined) return false
      const grant = pending.get(exec.callId)
      const args = exec.arguments as Record<string, unknown> | undefined
      return grant !== undefined && parentTokenOf(exec.parent) === grant.parent && parentEnvironmentOf(exec.parent) === grant.environment
        && exec.agent === grant.agent && hostStepOf(exec) === grant.step
        && args?.['file_path'] === grant.file && args?.['content'] === grant.content
    },
    dispose() { disposed = true; pending.clear() },
    async write(root: string, op: FileOp, exec?: ToolExecContext): Promise<void> {
      if (disposed || exec?.agent === undefined || exec.token === undefined || exec.signal === undefined) {
        throw new Error('原生写入上下文不可用，拒绝无版本保护的写入')
      }
      exec.signal.throwIfAborted()
      const target = resolveInsideBook(root, op.relPath)
      if (!target.ok) throw new Error('原生写入目标不在书仓内')
      const file = path.resolve(root, target.relPath)
      const callId = brandString<ToolCallId>(`webnovel-write-${randomUUID()}`)
      pending.set(callId, { parent: exec.token, environment: exec.environment, agent: exec.agent, step: hostStepOf(exec), file, content: op.content })
      try {
        const result = await runtime.execute({
          callId, rootCallId: brandString<ToolCallId>(exec.rootCallId ?? exec.callId ?? callId),
          parent: nestedParentOf({ token: exec.token, environment: exec.environment }),
          agent: exec.agent as ToolExecutionInput['agent'], ...hostAdmission(exec),
          signal: exec.signal, name: 'write', arguments: { file_path: file, content: op.content },
        })
        for (const context of result.additionalContexts ?? []) exec.deferContext?.(context)
        if (result.isError) throw new Error(result.error.message)
        if (result.concludesTurn) exec.concludeTurn?.()
      } finally {
        pending.delete(callId)
      }
    },
  }
}
