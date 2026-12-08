import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AgentLike } from './novel-tools'
import { hostAdmission, hostStepOf, nestedParentOf, writingDelegationBase, writingTool } from './host-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'

import { WRITING_DELEGATE_TOOL } from './tool-catalog'
export { WRITING_DELEGATE_TOOL } from './tool-catalog'
export const WRITING_ROLES = ['drafting', 'polish', 'revision', 'review', 'settle'] as const
export type WritingRole = typeof WRITING_ROLES[number]
export interface WritingAssignment { role: WritingRole; bookId?: string; chapter?: number }
interface Creation { parent: AgentLike; assignment: WritingAssignment; prompt: string; claimed?: AgentLike }
const creationRole = new AsyncLocalStorage<Creation>()
const pendingChildren = new WeakMap<AgentLike, Creation>()
const awaitingRole = new WeakMap<AgentLike, WritingRole>()
const initialAssignments = new WeakMap<AgentLike, { assignment: WritingAssignment; messageId: UserMessage['id'] }>()
const isRole = (value: unknown): value is WritingRole => WRITING_ROLES.some(role => role === value)
const marker = (role: WritingRole) => `<!-- scriptor-worker:v1:${role} -->\n`

/** Explicit role only: never infer a worker's job from its title or prose. */
export function writingRoleOf(agent: AgentLike): WritingRole | undefined {
  return writingAssignmentOf(agent)?.role
}

export function noteWritingCreation(agent: AgentLike): void {
  const active = creationRole.getStore()
  if (active && !active.claimed && typeof agent.session?.header?.parentSession === 'string' && agent.session.header.parentSession === active.parent.session?.header?.id) {
    pendingChildren.set(agent, active)
    awaitingRole.set(agent, active.assignment.role)
  }
}

export function installingWritingRole(agent: AgentLike): WritingRole | undefined {
  return awaitingRole.get(agent) ?? writingRoleOf(agent)
}

export function acceptWritingTask(agent: AgentLike, message: UserMessage): boolean {
  const active = pendingChildren.get(agent)
  if (!active || active.claimed) return false
  const source: { kind: string; form?: unknown; senderSessionId?: unknown } = message.source
  if (source.kind !== 'user' && source.kind !== 'agent-message') return false
  pendingChildren.delete(agent)
  const relay = source.kind === 'agent-message'
  if (relay ? source.form !== 'relay' || source.senderSessionId !== agent.session?.header?.parentSession || message.content[0]?.type !== 'text' : source.kind !== 'user') return false
  const task = message.content[relay ? 1 : 0]
  if (task?.type !== 'text' || task.text !== active.prompt) return false
  active.claimed = agent
  initialAssignments.set(agent, { assignment: active.assignment, messageId: message.id })
  awaitingRole.delete(agent)
  return true
}

export function discardWritingTask(agent: AgentLike, message: UserMessage): void {
  const initial = initialAssignments.get(agent)
  if (initial && initial.messageId === message.id) {
    awaitingRole.set(agent, initial.assignment.role)
    initialAssignments.delete(agent)
  }
}

export function writingAssignmentOf(agent: AgentLike): WritingAssignment | undefined {
  if (awaitingRole.has(agent)) return undefined
  const initial = initialAssignments.get(agent)
  if (initial) return initial.assignment
  const session = agent.session as Session | undefined
  if (typeof session?.eventAt !== 'function' || typeof session.seq !== 'number') return undefined
  // Skip forked parent history. The initial task message is the durable role;
  // later messages and quoted materials cannot retag this worker.
  for (let seq: number = session.inheritedEventCount ?? 0; seq < session.seq; seq++) {
    const event = session.eventAt(seq as SessionSeq)
    if (event?.type !== 'user/message') continue
    const source: { kind: string; form?: unknown; senderSessionId?: unknown } = event.data.source
    if (source.kind !== 'user' && source.kind !== 'agent-message') continue
    const relay = source.kind === 'agent-message'
    if (relay && (source.form !== 'relay' || !session.header.parentSession || source.senderSessionId !== session.header.parentSession || event.data.content[0]?.type !== 'text')) return undefined
    const first = event.data.content[relay ? 1 : 0]
    if (first?.type !== 'text') return undefined
    const role = WRITING_ROLES.find(role => first.text.startsWith(marker(role)))
    if (!role) return undefined
    const assignment = /^<!-- scriptor-assignment:v1:(.+) -->\n/.exec(first.text.slice(marker(role).length))
    if (!assignment) return { role }
    try {
      const value = JSON.parse(assignment[1]!) as { bookId?: unknown; chapter?: unknown }
      return { role, ...(typeof value.bookId === 'string' && value.bookId.trim() ? { bookId: value.bookId } : {}),
        ...(typeof value.chapter === 'number' && Number.isSafeInteger(value.chapter) && value.chapter > 0 ? { chapter: value.chapter } : {}) }
    } catch { return { role } }
  }
  return undefined
}

/** Add one typed role field while reusing the native tool's routing and lifecycle. */
export function attachWritingDelegationToAgent(agent: AgentLike): (() => Promise<void>) | undefined {
  const context = agent.ctx as Context | undefined
  if (typeof context?.inject !== 'function') return undefined
  const fiber = context.inject(['tools'], scope => {
    scope.effect(function* () {
      let native: ToolDefinition | undefined
      let off: (() => void) | undefined
      let updating = false
      const refresh = () => {
        if (updating) return
        const current = writingDelegationBase(scope, agent as Parameters<typeof scope.tools.get>[1])
        if (current === native) return
        updating = true
        try {
          off?.(); off = undefined
          native = current
          if (!current) return
          const parameters = current.parameters as { properties?: Record<string, unknown>; required?: string[] }
          off = scope.tools.register({
            ...current,
            name: WRITING_DELEGATE_TOOL,
            description: '委派小说生产任务，按 role 绑定该实例的规约和权限。drafting 为起草，polish 为润色，revision 为改稿。review 为审读，settle 为沉淀对账。明确目标书和章节时填写 bookId、chapter，供进度归属；未明确时不要猜填。普通研究和工具任务使用 subagent。\n' + current.description,
            parameters: {
              ...current.parameters,
              properties: { ...parameters.properties, role: { type: 'string', enum: [...WRITING_ROLES] },
                bookId: { type: 'string', description: '已明确的目标书id；仅用于任务归属' },
                chapter: { type: 'integer', minimum: 1, description: '已明确的全书章号；仅用于任务归属' } },
              required: [...parameters.required ?? [], 'role'],
            },
            output: {
              ...current.output,
              presentationMeta(args, value) {
                const nativeMeta = current.output.presentationMeta?.(args, value)
                // rc.1 renders a text receipt without metadata; rc.3 uses a name.
                // Derive identity only from the validated value, never rendered prose.
                if (value && typeof value === 'object' && !Array.isArray(value) && value.kind === 'activation') {
                  const identity: Record<string, string> | undefined = typeof value.subagentId === 'string' && value.subagentId
                    ? { subagentId: value.subagentId }
                    : typeof value.name === 'string' && value.name ? { name: value.name } : undefined
                  if (identity) return { ...(nativeMeta && typeof nativeMeta === 'object' && !Array.isArray(nativeMeta) ? nativeMeta : {}), kind: 'activation', ...identity }
                }
                return nativeMeta ?? null
              },
            },
            async execute(args, exec) {
              const { role, bookId, chapter, ...task } = args as Record<string, unknown>
              if (!isRole(role) || typeof task['prompt'] !== 'string' || exec.agent !== agent) {
                throw new Error('写作委派须指定有效 role、任务 prompt 和当前主控。')
              }
              if (bookId !== undefined && (typeof bookId !== 'string' || !bookId.trim() || bookId.length > 256 || /[\r\n<>]/.test(bookId))
                || chapter !== undefined && (typeof chapter !== 'number' || !Number.isSafeInteger(chapter) || chapter < 1)) throw new Error('委派的书id或章号无效')
              const assignment = { ...(typeof bookId === 'string' ? { bookId: bookId.trim() } : {}), ...(typeof chapter === 'number' ? { chapter } : {}) }
              const attribution = Object.keys(assignment).length ? `<!-- scriptor-assignment:v1:${JSON.stringify(assignment)} -->\n` : ''
              const request = { ...task, prompt: marker(role) + attribution + task['prompt'] }
              const creation = { parent: agent, assignment: { role, ...assignment }, prompt: request.prompt }
              const step = hostStepOf(exec)
              const resolveSubagent = (caller: unknown, callStep: unknown): ToolDefinition | undefined => {
                const executable = Reflect.get(scope.tools, 'executable')
                if (typeof executable === 'function') {
                  return Reflect.apply(executable, scope.tools, ['subagent', caller, callStep]) as ToolDefinition | undefined
                }
                return writingTool(scope, 'subagent', caller as Parameters<typeof scope.tools.get>[1], callStep, { allowOwnedPtc: true })
              }
              if (resolveSubagent(exec.agent, step) !== current) throw new Error('当前步骤未提供原生 subagent，未创建助手。')
              const pipeline = new ToolExecutionPipeline(scope, { get(name, caller, callStep) {
                if (name !== 'subagent' || caller !== agent || callStep !== step) return undefined
                return resolveSubagent(caller, callStep) === current ? current : undefined
              } })
              const prepared = await pipeline.prepare({
                name: 'subagent', arguments: request, agent: exec.agent, signal: exec.signal,
                callId: brandString<ToolCallId>(`webnovel-delegate-${randomUUID()}`), rootCallId: exec.rootCallId, parent: nestedParentOf(exec),
                ...hostAdmission(exec),
              })
              const outcome = prepared.kind === 'dispatch' ? await creationRole.run(creation, () => pipeline.dispatch(prepared.exec)) : prepared
              const result = await pipeline.complete(prepared.exec, outcome)
              for (const context of result.additionalContexts ?? []) exec.deferContext(context)
              if (result.isError) throw new Error(result.error.message)
              if (result.concludesTurn) exec.concludeTurn()
              return result.value
            },
          })
        } finally { updating = false }
      }
      yield () => { off?.() }
      yield scope.on('tools/change', refresh)
      refresh()
    })
  })
  return async () => { await fiber.dispose() }
}
