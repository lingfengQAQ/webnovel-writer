import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import * as dshTools from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolExecution, ToolExecutionInput, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import * as pipeline from '@deepseek-ai/dsh-tools/pipeline'

type ToolScope = Parameters<Context['tools']['get']>[1]
// Local calls omit the target, so select the parent shape from the running SDK.
const targetKey = 'HostUnsupportedError' in dshTools ? 'host'
  : 'EnvironmentUnsupportedError' in dshTools ? 'environment' : undefined
export type HostTarget = {
  readonly [K in 'host' | 'environment']?: K extends keyof ToolExecution ? ToolExecution[K] : unknown
}
export type HostToolParent = ToolExecutionToken | ({ readonly token: ToolExecutionToken } & HostTarget)
export type HostAdmission = Pick<ToolExecutionInput, Extract<keyof ToolExecutionInput, 'toolSet' | 'toolStep'>>

export function nestedParentOf(exec: HostTarget & { readonly token: ToolExecutionToken }): NonNullable<ToolExecutionInput['parent']> {
  const parent = targetKey === undefined ? exec.token : { token: exec.token, [targetKey]: exec[targetKey] }
  return parent as unknown as NonNullable<ToolExecutionInput['parent']>
}

export function matchesParent(parent: HostToolParent | undefined, expected: HostTarget & { token: ToolExecutionToken }): boolean {
  if (typeof parent === 'symbol') return parent === expected.token && expected.host === undefined && expected.environment === undefined
  return parent?.token === expected.token && parent.host === expected.host && parent.environment === expected.environment
}

export function hostAdmission(exec: HostAdmission): HostAdmission {
  const admission: Record<string, unknown> = {}
  if ('toolSet' in exec) {
    const toolSet = exec.toolSet
    if (toolSet !== undefined) admission['toolSet'] = toolSet
  }
  if ('toolStep' in exec) {
    const toolStep = exec.toolStep
    if (toolStep !== undefined) admission['toolStep'] = toolStep
  }
  return admission as HostAdmission
}
export function hostStepOf(exec: object): unknown {
  if ('toolStep' in exec) {
    const toolStep = exec.toolStep
    if (toolStep !== undefined) return toolStep
  }
  if ('toolSet' in exec) {
    const toolSet = exec.toolSet
    if (toolSet !== undefined) return toolSet
  }
  return undefined
}
interface ProgramRegistry {
  get(name: string): ToolDefinition | undefined
  bindings(scope?: ToolScope, step?: unknown): readonly ToolDefinition[]
  mountRoot(): () => void
}
const owners = new WeakMap<ToolDefinition, ProgramRegistry>()
const ptcPackage = '@deepseek-ai/dsh-tool-registry-ptc'

export async function mountWritingPtcRoot(ctx: Context, config: unknown): Promise<void> {
  const { PtcToolRegistry } = await import(ptcPackage)
  const registry: ProgramRegistry = new PtcToolRegistry(ctx, { name: 'run_code', config })
  const entry = registry.get('run_code')
  if (!entry || owners.has(entry)) throw new Error('Expected a unique run_code entry from the owning PTC registry')
  ctx.effect(function* () {
    owners.set(entry, registry)
    yield () => { owners.delete(entry) }
    yield registry.mountRoot()
  })
}

function stepDeclares(step: unknown, scope: ToolScope, definition: ToolDefinition): boolean {
  return step !== null && typeof step === 'object' && 'agent' in step && step.agent === scope
    && 'declares' in step && typeof step.declares === 'function' && step.declares(definition) === true
}

/** Registration-only lookup for mirroring subagent's schema on native or self-owned PTC roots. */
export function writingDelegationBase(ctx: Context, scope: ToolScope): ToolDefinition | undefined {
  try {
    const direct = ctx.tools.get('subagent', scope)
    if (direct) return direct
    const entry = ctx.tools.get('run_code', scope)
    const owner = entry && owners.get(entry)
    return owner?.bindings(scope).find(tool => tool.name === 'subagent')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'TOOL_REGISTRY_UNAVAILABLE') return undefined
    throw error
  }
}

export function writingTool(
  ctx: Context,
  name: 'subagent' | 'write',
  scope: ToolScope,
  step?: unknown,
  options?: { readonly allowOwnedPtc?: boolean },
): ToolDefinition | undefined {
  try {
    const direct = ctx.tools.get(name, scope)
    if (direct) return step === undefined || stepDeclares(step, scope, direct) ? direct : undefined
    if (options?.allowOwnedPtc !== true || step === undefined) return undefined
    const entry = ctx.tools.get('run_code', scope)
    const owner = entry && owners.get(entry)
    if (!entry || !owner || !stepDeclares(step, scope, entry)) return undefined
    const pinned = owner.bindings(scope, step).find(tool => tool.name === name)
    if (!pinned || !owner.bindings(scope).includes(pinned)) return undefined
    return pinned
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'TOOL_REGISTRY_UNAVAILABLE') return undefined
    throw error
  }
}

interface WorkerTools {
  setRoot?(root: object): () => void
  getAll?(scope: ToolScope): readonly { name: string }[]
  setExecutor?(executor: object): () => void
  schemas?(scope: ToolScope): readonly { name: string }[]
}
export function workerNative(ctx: Context, agent: ToolScope) {
  const tools: WorkerTools = ctx.tools
  if (tools.setRoot && tools.getAll) {
    const Registry = Reflect.get(pipeline, 'NativeToolRegistry')
    if (typeof Registry !== 'function') throw new Error('Native tool registry is unavailable')
    return { stop: tools.setRoot(new Registry()), entries: () => tools.getAll!(agent) }
  }
  if (!tools.setExecutor || !tools.schemas) throw new Error('Native tool executor is unavailable')
  const { NativeToolExecutor } = createRequire(import.meta.url)(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-tool-executor-native')))
  return { stop: tools.setExecutor(new NativeToolExecutor(ctx)), entries: () => tools.schemas!(agent) }
}
