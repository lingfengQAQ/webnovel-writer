import { isFullyQualifiedPath } from '@webnovel/core'

interface WorkspaceSession { readonly header?: { readonly cwd?: string } }
interface WorkspaceServices {
  get(name: 'sandboxPolicy'): { resolve(request: { session: WorkspaceSession }): { workspaceRoot: string } } | undefined
  get(name: 'workingDirectory'): {
    get(session: WorkspaceSession): string
    host?(session: WorkspaceSession): { readonly id: string; readonly cwd: string } | undefined
  } | undefined
}

/** The local sandbox root remains available to file guards even while the session targets a remote host. */
export function sessionHasRemoteHost(agent: { ctx?: unknown; session: WorkspaceSession }): boolean {
  const context = agent.ctx as Partial<WorkspaceServices> | undefined
  return context?.get?.('workingDirectory')?.host?.(agent.session) != null
}

export function canSwitchSessionWorkspace(agent?: { ctx?: unknown; session?: WorkspaceSession }): boolean {
  if (!agent?.session) return false
  const context = agent.ctx as Partial<WorkspaceServices> | undefined
  return Boolean(context?.get?.('sandboxPolicy') || context?.get?.('workingDirectory'))
}

export function sessionWorkspaceDirectory(agent?: { ctx?: unknown; session?: WorkspaceSession }): string | undefined {
  if (!agent?.session) return undefined
  const session = agent.session
  const context = agent.ctx as Partial<WorkspaceServices> | undefined
  const policy = context?.get?.('sandboxPolicy')
  const directories = !policy ? context?.get?.('workingDirectory') : undefined
  if (!policy && !directories) return session.header?.cwd
  const cwd = policy ? policy.resolve({ session }).workspaceRoot : directories!.get(session)
  if (typeof cwd !== 'string' || !isFullyQualifiedPath(cwd)) throw new Error('未取得有效的会话工作区')
  return cwd
}
