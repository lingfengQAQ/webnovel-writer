import { afterAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { removeSync } from '../src/repo/remove'
import { removeFixtureSync } from './helpers/remove-fixture'

const roots: string[] = []
function mkRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-remove-'))
  roots.push(dir)
  return dir
}
afterAll(() => { for (const r of roots) { try { removeFixtureSync(r) } catch { /* Windows 句柄延迟释放，%TEMP% 残留无害 */ } } })

describe('removeSync', () => {
  it('删除含中文路径的文件与目录，ENOENT 不抛', () => {
    const root = mkRoot()
    const dir = path.join(root, '记忆', '灵感')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, '纸条.md')
    fs.writeFileSync(file, '夜里忽然想到的金手指', 'utf-8')

    removeSync(file)
    expect(fs.existsSync(file)).toBe(false)

    removeSync(path.join(root, '记忆'))
    expect(fs.existsSync(path.join(root, '记忆'))).toBe(false)

    expect(() => removeSync(file)).not.toThrow()
  })
})

describe('removeFixtureSync', () => {
  it('短暂 EPERM/EBUSY 锁定重试后仍可删除中文夹具目录', () => {
    const root = mkRoot()
    const nested = path.join(root, '记忆', '纸条.md')
    fs.mkdirSync(path.dirname(nested), { recursive: true })
    fs.writeFileSync(nested, '短锁复现', 'utf-8')

    const delays: number[] = []
    let calls = 0
    removeFixtureSync(root, {
      maxRetries: 3,
      retryDelayMs: 15,
      sleep: (ms) => { delays.push(ms) },
      remove: (target) => {
        calls += 1
        if (calls === 1) throw Object.assign(new Error('locked'), { code: 'EPERM' })
        if (calls === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        removeSync(target)
      },
    })

    expect(calls).toBe(3)
    expect(delays).toEqual([15, 15])
    expect(fs.existsSync(root)).toBe(false)
  })

  it('非瞬时错误立即抛出；超出重试次数后原样抛出', () => {
    const sleepCalls: number[] = []
    expect(() => removeFixtureSync('unused', {
      maxRetries: 3,
      sleep: (ms) => { sleepCalls.push(ms) },
      remove: () => { throw Object.assign(new Error('invalid'), { code: 'EINVAL' }) },
    })).toThrow('invalid')
    expect(sleepCalls).toEqual([])

    let attempts = 0
    expect(() => removeFixtureSync('unused', {
      maxRetries: 2,
      retryDelayMs: 5,
      sleep: (ms) => { sleepCalls.push(ms) },
      remove: () => {
        attempts += 1
        throw Object.assign(new Error('still locked'), { code: 'EPERM' })
      },
    })).toThrow('still locked')
    expect(attempts).toBe(3)
    expect(sleepCalls).toEqual([5, 5])
  })
})
