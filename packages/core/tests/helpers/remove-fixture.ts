import { removeSync } from '../../src/repo/remove'

const TRANSIENT_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY'])
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(sleepBuffer, 0, 0, ms)
}

export interface RemoveFixtureOptions {
  readonly maxRetries?: number
  readonly retryDelayMs?: number
  readonly remove?: (abs: string) => void
  readonly sleep?: (ms: number) => void
}

/**
 * Remove a test fixture directory or file, retrying briefly on transient Windows
 * file locks while preserving CJK-safe unlink/rmdir semantics via removeSync.
 */
export function removeFixtureSync(abs: string, options: RemoveFixtureOptions = {}): void {
  const maxRetries = options.maxRetries ?? 10
  const retryDelayMs = options.retryDelayMs ?? 100
  const remove = options.remove ?? removeSync
  const sleep = options.sleep ?? sleepSync
  for (let attempt = 0; ; attempt += 1) {
    try {
      remove(abs)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (attempt >= maxRetries || !code || !TRANSIENT_CODES.has(code)) {
        throw err
      }
      sleep(retryDelayMs)
    }
  }
}
