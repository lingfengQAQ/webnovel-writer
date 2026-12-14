/** A capability owned by one live, isolated preset revision. */
export interface WritingCapability {
  readonly mode: 'writing'
  /** Invalid as soon as teardown begins, before Cordis removes the service slot. */
  readonly disposed?: boolean
}

interface AgentContext {
  readonly ctx?: unknown
}

export interface MainAgentRegistry {
  get(id: string): unknown
}

export function isLiveMainAgent(agent: { readonly id: string; readonly session?: { readonly header?: { readonly origin?: string } } }, registry: MainAgentRegistry): boolean {
  return registry.get(agent.id) === agent && agent.session?.header?.origin !== 'subagent'
}

/** Exact live identity from the agent registry; fail closed if the registry is missing, unreadable, or revoked. */
export function isMainAgent(agent: {
  readonly id: string
  readonly ctx?: unknown
  readonly session?: { readonly header?: { readonly origin?: string } }
} | undefined): boolean {
  if (!agent) return false
  try {
    const agentCtx = agent.ctx as { get?(name: string): unknown; readonly agents?: unknown } | undefined
    const registry = (typeof agentCtx?.get === 'function' ? agentCtx.get('agents') : agentCtx?.agents) as Partial<MainAgentRegistry> | undefined
    if (typeof registry?.get !== 'function') return false
    return isLiveMainAgent(agent, registry as MainAgentRegistry)
  } catch {
    return false
  }
}

/** Use the live preset binding; titles, cwd, and historical origin are not mode evidence. */
export function writingCapabilityOf(agent: AgentContext | undefined): WritingCapability | undefined {
  try {
    const ctx = agent?.ctx as { get?(name: string): unknown } | undefined
    const registry = ctx?.get?.('agentPresets') as { serviceFor?(agent: AgentContext, name: string): unknown } | undefined
    if (!agent || typeof registry?.serviceFor !== 'function') return undefined
    const capability = registry.serviceFor(agent, 'webnovelWriting')
    return capability !== null && typeof capability === 'object' && 'mode' in capability && capability.mode === 'writing'
      && !('disposed' in capability && capability.disposed === true)
      ? capability as WritingCapability : undefined
  } catch { return undefined }
}

export function isWritingAgent(agent: AgentContext | undefined): boolean {
  return writingCapabilityOf(agent) !== undefined
}
