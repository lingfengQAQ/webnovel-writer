import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { loadSourceHost } from './dsh-source.mjs'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(packageRoot, '../..')
const require = createRequire(path.join(repoRoot, 'package.json'))
const args = process.argv.slice(2).filter(arg => arg !== '--')
const clientOnly = args.includes('--client')
const sourcePath = args.filter(arg => arg !== '--client')[0] ?? process.env.WEBNOVEL_DSH_SOURCE
if (sourcePath === undefined) throw new Error('Usage: pnpm test:dsh-source -- [--client] <DSH checkout>')
const host = loadSourceHost(sourcePath)
host.entry('@deepseek-ai/dsh-app-boot')
for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-user-questions/types', '@deepseek-ai/dsh-client-ui-primitives']) {
  if (host.typePaths[name] === undefined) throw new Error(`DSH declarations missing: ${name}`)
}
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'webnovel-dsh-types-'))
const config = path.join(temp, 'tsconfig.json')
try {
  for (const name of ['bundle', 'embedding-provider', 'companion']) {
    const src = path.join(repoRoot, 'packages', name, 'src')
    fs.writeFileSync(config, JSON.stringify({
      extends: path.join(repoRoot, 'packages', name, 'tsconfig.json'),
      compilerOptions: { paths: host.typePaths },
      ...(clientOnly ? { include: [path.join(src, name === 'bundle' ? 'client/index.tsx' : 'client.tsx'), path.join(src, '**/*.d.ts')] } : {}),
    }, null, 2))
    console.log(`[dsh-source] checking ${name} ${clientOnly ? 'client ' : ''}types against ${host.version} (${host.commit})`)
    execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', config], { cwd: repoRoot, stdio: 'inherit', windowsHide: true })
  }
  const slots = host.get('@deepseek-ai/dsh-client-ui-slots')
  const slotEntry = path.join(slots.directory, slots.metadata.exports?.['./client'] ? 'src/client/index.ts' : 'src/index.ts')
  const suites = ['packages/bundle/tests/workspace-slots.spec.ts']
  if (!clientOnly) suites.push('packages/bundle/tests/host-loader.spec.ts', 'packages/bundle/tests/worker-policy.spec.ts', 'packages/bundle/tests/client-styles.spec.ts', 'packages/embedding-provider/tests/graph-host.spec.ts')
  console.log(`[dsh-source] running ${clientOnly ? 'client slot regressions' : 'slot and real Loader regressions'} against the same checkout`)
  const vitest = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs')
  execFileSync(process.execPath, [vitest, 'run', ...suites, '--maxWorkers=1'], {
    cwd: repoRoot,
    env: { ...process.env, WEBNOVEL_DSH_SOURCE: host.root, WEBNOVEL_DSH_SLOT_ENTRY: fs.realpathSync(slotEntry) },
    stdio: 'inherit',
    windowsHide: true,
  })
} finally {
  fs.unlinkSync(config)
  fs.rmdirSync(temp)
}
