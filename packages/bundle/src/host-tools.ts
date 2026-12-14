import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallParent, ToolDefinition, ToolExecutionInput, ToolExecutionToken, ToolHostTarget } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'

type ToolScope = Parameters<Context['tools']['get']>[1]
export type HostToolStep = ToolExecutionInput['toolStep']

export function nestedParentOf(exec: {
  readonly token: ToolExecutionToken
  readonly host?: ToolHostTarget
}): ToolCallParent {
  return { token: exec.token, host: exec.host }
}

interface ProgramRegistry {
  get(name: string): ToolDefinition | undefined
  bindings(scope?: ToolScope, step?: HostToolStep): readonly ToolDefinition[]
  mountRoot(): () => void
}
const owners = new WeakMap<ToolDefinition, ProgramRegistry>()
const ptcPackage = '@deepseek-ai/dsh-tool-registry-ptc'

export async function mountWritingPtcRoot(ctx: Context, config: unknown): Promise<void> {
  const { PtcToolRegistry } = await import(ptcPackage)
  const registry: ProgramRegistry = new PtcToolRegistry(ctx, { name: 'run_code', config, host: 'bound' })
  const entry = registry.get('run_code')
  if (!entry || owners.has(entry)) throw new Error('Expected a unique run_code entry from the owning PTC registry')
  ctx.effect(function* () {
    owners.set(entry, registry)
    yield () => { owners.delete(entry) }
    yield registry.mountRoot()
  })
}

function stepDeclares(step: HostToolStep, scope: ToolScope, definition: ToolDefinition): boolean {
  return step !== undefined && step.agent === scope && step.declares(definition)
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
  step?: HostToolStep,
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

export function workerNative(ctx: Context, agent: ToolScope) {
  return {
    stop: ctx.tools.setRoot(new NativeToolRegistry()),
    entries: () => ctx.tools.getAll(agent),
  }
}
