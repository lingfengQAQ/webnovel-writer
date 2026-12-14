/** Compose through the same public setup seam used by the real session controller. */
export function createPresetAgent(registry, options, preset = 'scriptor') {
  const { parentAgent: parent, ...creation } = options
  const selected = parent?.ctx.get('agentPresets')?.composedPreset(parent.ctx) ?? preset
  // Direct non-driving child specimens remain useful for denial checks.
  // worker-policy exercises real Activations.
  return registry.create({ ...creation,
    meta: { ...options.meta, agentPreset: selected, ...(parent ? { origin: 'subagent', parentSession: parent.id } : {}) },
    setup: async ctx => {
      if (parent) ctx.get('agentPresets').composeFrom(ctx, parent.ctx)
      else await ctx.get('agentPresets').mount(ctx, selected)
      return options.setup?.(ctx)
    },
  })
}

export function resumePresetAgent(registry, options, preset = 'scriptor') {
  const { parentAgent: parent, ...resume } = options
  return registry.resume({ ...resume, setup: async ctx => {
    if (parent) ctx.get('agentPresets').composeFrom(ctx, parent.ctx)
    else await ctx.get('agentPresets').mount(ctx, preset)
    return options.setup?.(ctx)
  } })
}

export function mainAgents(registry) {
  return registry.list().filter(agent => agent.session.header.origin !== 'subagent')
}
