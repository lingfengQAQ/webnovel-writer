import * as path from 'node:path'
import { expect, it, vi } from 'vitest'
import { sessionWorkspaceDirectory } from '../src/session-workspace'

it('obeys the host boundary even when the Session has no header cwd and never falls back on policy errors', () => {
  const root = path.resolve('fixture-worktree')
  const resolve = vi.fn(() => ({ workspaceRoot: root }))
  const agent = { session: { header: {} }, ctx: { get: () => ({ resolve }) } }
  expect(sessionWorkspaceDirectory(agent)).toBe(root)
  expect(resolve).toHaveBeenCalledWith({ session: agent.session })
  resolve.mockReturnValueOnce({ workspaceRoot: '../other' })
  expect(() => sessionWorkspaceDirectory(agent)).toThrow()
  resolve.mockImplementationOnce(() => { throw new Error('policy unavailable') })
  expect(() => sessionWorkspaceDirectory(agent)).toThrow('policy unavailable')
})
