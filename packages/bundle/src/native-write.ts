import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import * as path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallParent, ToolDefinition, ToolExecutionInput, ToolExecutionResult, ToolExecutionToken, ToolHostTarget } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { nestedParentOf, writingTool, type HostToolStep } from './host-tools'
import { resolveInsideBook, type FileOp } from '@webnovel/core'
import type { PreToolExec } from './gates'
import type { ToolExecContext } from './novel-tools'

export type NativeWrite = (root: string, op: FileOp, exec?: ToolExecContext) => Promise<void>

export interface NativeToolRuntime { execute(input: ToolExecutionInput): Promise<ToolExecutionResult> }

type ParentSnapshot =
  | { readonly ok: true; readonly input: ToolExecutionInput }
  | { readonly ok: false; readonly input: ToolExecutionInput; readonly error: unknown }

function withFixedParent(input: ToolExecutionInput, parent: ToolCallParent | undefined): ToolExecutionInput {
  // Clone property descriptors without invoking getters (e.g. `arguments`), and pin `parent` as a data property.
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(input)
  descriptors['parent'] = { configurable: true, enumerable: parent !== undefined, writable: false, value: parent }
  return Object.defineProperties(Object.create(Object.getPrototypeOf(input)), descriptors)
}

function snapshotParent(input: ToolExecutionInput): ParentSnapshot {
  let rawParent: unknown
  try {
    rawParent = input.parent
  } catch (error: unknown) {
    return { ok: false, input: withFixedParent(input, undefined), error }
  }
  if (rawParent === undefined) {
    return { ok: true, input: withFixedParent(input, undefined) }
  }
  const shapeError = () => new TypeError('tool execution parent must be a structured ToolCallParent ({ token, host })')
  if (typeof rawParent !== 'object' || rawParent === null) {
    return { ok: false, input: withFixedParent(input, undefined), error: shapeError() }
  }
  let token: unknown
  let host: unknown
  try {
    token = (rawParent as { readonly token?: unknown }).token
    host = (rawParent as { readonly host?: unknown }).host
  } catch (error: unknown) {
    return { ok: false, input: withFixedParent(input, undefined), error }
  }
  if (typeof token !== 'symbol') {
    return { ok: false, input: withFixedParent(input, undefined), error: shapeError() }
  }
  if (host !== undefined) {
    let hostId: unknown
    try {
      hostId = typeof host === 'object' && host !== null ? (host as { readonly id?: unknown }).id : undefined
    } catch (error: unknown) {
      return { ok: false, input: withFixedParent(input, undefined), error }
    }
    if (typeof hostId !== 'string') {
      return { ok: false, input: withFixedParent(input, undefined), error: shapeError() }
    }
  }
  // Freeze the single-read { token, host } snapshot while preserving the exact `host` object reference identity.
  const fixedParent: ToolCallParent = Object.freeze({ token: token as ToolExecutionToken, host: host as ToolHostTarget | undefined })
  return { ok: true, input: withFixedParent(input, fixedParent) }
}

/**
 * Public write runtime: resolves only visible `write` (never hidden PTC bindings),
 * captures `parent` once into a validated immutable snapshot, rejects malformed/legacy
 * parent shapes or read errors through unified pipeline settlement, and runs full host
 * policy, observation and settlement. Ordinary nested callers may pass a valid structured
 * `ToolCallParent` correlation handle; protected book sources still require an exact trusted
 * write bridge grant.
 */
export function nativeToolRuntime(ctx: Context): NativeToolRuntime {
  return {
    async execute(input) {
      const snapshot = snapshotParent(input)
      const pipeline = new ToolExecutionPipeline(ctx, {
        get(name, scope, step) {
          if (!snapshot.ok || name !== 'write') return undefined
          return writingTool(ctx, name, scope, step)
        },
        reject() {
          if (!snapshot.ok) throw snapshot.error
          return undefined
        },
      })
      const prepared = await pipeline.prepare(snapshot.input)
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
      return pipeline.complete(prepared.exec, outcome)
    },
  }
}

/** Private runtime for exact bridge dispatches, admitting only the current step's write binding in an owned PTC root. */
export function trustedWriteRuntime(ctx: Context, authorized: (exec: PreToolExec) => boolean): NativeToolRuntime {
  return {
    async execute(input) {
      const snapshot = snapshotParent(input)
      let pinned: ToolDefinition | undefined
      let resolved = false
      let expectedAgent: unknown
      let expectedStep: HostToolStep
      let preparedExec: PreToolExec | undefined
      const pipeline = new ToolExecutionPipeline(ctx, {
        get(name, caller, callStep) {
          if (!snapshot.ok || name !== 'write') return undefined
          if (!resolved) {
            resolved = true
            expectedAgent = caller
            expectedStep = callStep
            if (!authorized(snapshot.input)) return undefined
            pinned = writingTool(ctx, name, caller as Parameters<Context['tools']['get']>[1], callStep, { allowOwnedPtc: true })
            return pinned
          }
          if (pinned === undefined || caller !== expectedAgent || callStep !== expectedStep) return undefined
          if (!authorized(preparedExec ?? snapshot.input)) return undefined
          const current = writingTool(ctx, name, caller as Parameters<Context['tools']['get']>[1], callStep, { allowOwnedPtc: true })
          return current === pinned ? pinned : undefined
        },
        reject() {
          if (!snapshot.ok) throw snapshot.error
          return undefined
        },
      })
      const prepared = await pipeline.prepare(snapshot.input)
      preparedExec = prepared.exec
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
      return pipeline.complete(prepared.exec, outcome)
    },
  }
}

/** One exact nested dispatch, scoped to this plugin's dependency lifetime. */
export function createNativeWriteBridge(runtime: NativeToolRuntime) {
  const pending = new Map<string, {
    parent: ToolExecutionToken
    host: ToolHostTarget | undefined
    agent: unknown
    step: HostToolStep
    file: string
    content: string
  }>()
  let disposed = false
  return {
    allows(exec: PreToolExec): boolean {
      if (disposed || exec.name !== 'write' || exec.callId === undefined) return false
      const grant = pending.get(exec.callId)
      const args = exec.arguments as Record<string, unknown> | undefined
      return grant !== undefined
        && exec.parent?.token === grant.parent
        && exec.parent?.host === grant.host
        && exec.agent === grant.agent
        && exec.toolStep === grant.step
        && args?.['file_path'] === grant.file
        && args?.['content'] === grant.content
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
      pending.set(callId, { parent: exec.token, host: exec.host, agent: exec.agent, step: exec.toolStep, file, content: op.content })
      try {
        const result = await runtime.execute({
          callId,
          rootCallId: brandString<ToolCallId>(exec.rootCallId ?? exec.callId ?? callId),
          parent: nestedParentOf({ token: exec.token, ...(exec.host === undefined ? {} : { host: exec.host }) }),
          agent: exec.agent as ToolExecutionInput['agent'],
          ...(exec.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
          signal: exec.signal,
          name: 'write',
          arguments: { file_path: file, content: op.content },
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
