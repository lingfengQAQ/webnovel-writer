import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { root as sourceRoot } from './version.mjs'
import { packageFiles } from './tar.mjs'
import { smokeHost } from './dsh-compatibility.mjs'

const isInsidePath = (parent, child, pathApi = path) => {
  const relative = pathApi.relative(parent, child)
  return relative === '' || (!pathApi.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`))
}

export const isStrictSubpath = (parent, child, pathApi = path) => {
  const relative = pathApi.relative(parent, child)
  return relative !== '' && !pathApi.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`)
}

export function canonicalPath(target, { existsSync = fs.existsSync, realpathNative = fs.realpathSync.native, pathApi = path } = {}) {
  let ancestor = pathApi.resolve(target)
  const suffix = []
  while (!existsSync(ancestor)) {
    const parent = pathApi.dirname(ancestor)
    if (parent === ancestor) return pathApi.resolve(target)
    suffix.unshift(pathApi.basename(ancestor))
    ancestor = parent
  }
  return pathApi.join(realpathNative(ancestor), ...suffix)
}

export function prepareIsolationRoot({
  rootArg,
  checkouts,
  tmpdir = os.tmpdir(),
  platform = process.platform,
  existsSync = fs.existsSync,
  readdirSync = fs.readdirSync,
  mkdirSync = fs.mkdirSync,
  mkdtempSync = fs.mkdtempSync,
  realpathNative = fs.realpathSync.native,
  pathApi = platform === 'win32' ? path.win32 : path.posix,
}) {
  const io = { existsSync, realpathNative, pathApi }
  const rawTemp = pathApi.resolve(tmpdir)
  const canonicalTemp = canonicalPath(rawTemp, io)
  const canonicalCheckouts = checkouts.map(checkout => canonicalPath(checkout, io))
  const assertOutsideCheckouts = candidate => {
    const resolved = canonicalPath(candidate, io)
    for (const checkout of canonicalCheckouts) {
      assert.ok(!isInsidePath(checkout, resolved, pathApi), 'Use an isolated directory outside the source checkout')
    }
  }
  const assertNoWindowsSpaces = (...candidates) => {
    if (platform !== 'win32') return
    for (const candidate of candidates) {
      assert.ok(!candidate.includes(' '), 'The current Windows DSH plugin installer requires a path without spaces')
    }
  }
  if (!rootArg) {
    assertNoWindowsSpaces(canonicalTemp)
    assertOutsideCheckouts(pathApi.join(canonicalTemp, 'scriptor-install-'))
  }
  const requestedRoot = rootArg ? pathApi.resolve(rootArg) : mkdtempSync(pathApi.join(canonicalTemp, 'scriptor-install-'))
  const plannedRoot = canonicalPath(requestedRoot, io)
  assertOutsideCheckouts(requestedRoot)
  assertNoWindowsSpaces(requestedRoot, plannedRoot)
  if (existsSync(requestedRoot)) assert.equal(readdirSync(requestedRoot).length, 0, 'Isolation directory must be empty')
  mkdirSync(requestedRoot, { recursive: true })
  const root = realpathNative(requestedRoot)
  assertOutsideCheckouts(root)
  assertNoWindowsSpaces(root)
  return { root, requestedRoot, rawTemp, canonicalTemp }
}

// Node matches permission resources after canonicalizing them. On a Windows volume with 8.3
// short names (hosted runners keep that setting) an isolation root under TEMP is also spelled
// with RUNNER~1, so grant the canonical root and its short/requested root spellings without
// ever granting access to the outer TEMP parent tree. Other platforms keep the single exact grant.
export function permissionGrantsFor(access, {
  root,
  requestedRoot = root,
  rawTemp = os.tmpdir(),
  canonicalTemp = canonicalPath(rawTemp),
  platform = process.platform,
  pathApi = platform === 'win32' ? path.win32 : path.posix,
}) {
  if (platform !== 'win32') return [`--allow-fs-${access}=${root}`]
  const withTrailingSep = value => (value.endsWith(pathApi.sep) ? value : `${value}${pathApi.sep}`)
  const spellings = [root, requestedRoot, withTrailingSep(root), withTrailingSep(requestedRoot)]
  if (rawTemp !== canonicalTemp && isInsidePath(canonicalTemp, root, pathApi)) {
    const relative = pathApi.relative(canonicalTemp, root)
    const shortRoot = relative ? pathApi.join(rawTemp, relative) : rawTemp
    spellings.push(shortRoot, withTrailingSep(shortRoot))
  }
  // Node takes one resource per flag; a path-list form is not accepted.
  return [...new Set(spellings)].map(value => `--allow-fs-${access}=${value}`)
}

async function mainCli() {
  const fromRegistry = process.argv.includes('--registry')
  const rawArgs = process.argv.slice(2).filter(value => value !== '--' && value !== '--registry')
  const positional = []
  let companion
  let rootArg
  let sourceArg
  let requestedHost
  for (let i = 0; i < rawArgs.length; i += 1) {
    if (rawArgs[i] === '--companion') { companion = path.resolve(rawArgs[++i]); continue }
    if (rawArgs[i] === '--root') { rootArg = path.resolve(rawArgs[++i]); continue }
    if (rawArgs[i] === '--source') { sourceArg = path.resolve(rawArgs[++i]); continue }
    if (rawArgs[i] === '--host-version') {
      assert.ok(!fromRegistry && requestedHost === undefined && rawArgs[i + 1] && !rawArgs[i + 1].startsWith('-'), '--host-version requires one exact version in tarball mode')
      requestedHost = rawArgs[++i]
      continue
    }
    positional.push(rawArgs[i])
  }
  assert.ok(positional[0], 'Usage: pnpm release:smoke <main.tgz> [embedding.tgz] [meta.tgz] [--registry | --host-version <version>] [--companion <companion.tgz>] [--root <new-directory>] [--source <source-root>]')
  const main = path.resolve(positional[0])
  const embedding = positional[1] ? path.resolve(positional[1]) : undefined
  const meta = positional[2] ? path.resolve(positional[2]) : undefined
  const effectiveSourceRoot = sourceArg ?? sourceRoot
  const effectiveBaseline = JSON.parse(fs.readFileSync(path.join(effectiveSourceRoot, 'dsh-baseline.json'), 'utf8'))
  const hostTarget = smokeHost(effectiveBaseline, requestedHost)
  const isolation = prepareIsolationRoot({ rootArg, checkouts: [sourceRoot, effectiveSourceRoot] })
  const { root } = isolation
  const host = path.join(root, 'host')
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'workspace')
  const tmp = path.join(root, 'tmp')
  for (const directory of [host, home, workspace, tmp]) fs.mkdirSync(directory)
  fs.writeFileSync(path.join(host, 'package.json'), JSON.stringify({ name: 'scriptor-isolated-host', private: true, type: 'module' }))
  fs.writeFileSync(path.join(root, 'npmrc'), '')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm_|pnpm_|TEMP$|TMP$|TMPDIR$)|TOKEN|API_KEY|SECRET|DSH_|AGENTS_HOME|NODE_PATH/i.test(key)))
  Object.assign(env, { DSH_HOME: home, DSH_AGENTS_HOME: path.join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1', NPM_CONFIG_USERCONFIG: path.join(root, 'npmrc'), TEMP: tmp, TMP: tmp, TMPDIR: tmp })
  const run = (entry, rest, cwd = workspace, timeout = 240000) => execFileSync(process.execPath, [entry, ...rest], { cwd, env, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 24 * 1024 * 1024 })
  const permissionGrants = access => permissionGrantsFor(access, isolation)
  const npmCandidates = [process.env.NPM_CLI_ENTRY, path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')].filter(Boolean)
  const npm = npmCandidates.find(file => fs.existsSync(file))
  assert.ok(npm, 'npm-cli.js was not found; set NPM_CLI_ENTRY to the installed npm CLI')
  const report = { ok: false, node: process.version, hostVersion: hostTarget.version, hostPackageManager: hostTarget.packageManager, packageSha256: createHash('sha256').update(fs.readFileSync(main)).digest('hex'), checks: {} }
  const reportPath = path.join(root, 'install-report.json')
  const log = (name, output) => { fs.writeFileSync(path.join(root, `${name}.log`), output); console.log(`[install] ${name}`) }
  const packageSpec = file => {
    const manifest = JSON.parse(packageFiles(file).get('package.json'))
    return `${manifest.name}@${manifest.version}`
  }
  let fixtureRegistry
  let fixtureRegistryUrl
  try {
    // Hosted Windows runners with a cold npm cache reached ~15 minutes for the DSH tree; give the network/unpack step 25 minutes without weakening checks.
    log('install-host', run(npm, ['install', '--prefix', host, '--save-exact', '--no-audit', '--no-fund', `@deepseek-ai/dsh@${hostTarget.version}`, hostTarget.packageManager], host, 25 * 60 * 1000))
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH'
    env[pathKey] = path.join(host, 'node_modules/.bin') + path.delimiter + (env[pathKey] ?? '')
    const require = createRequire(path.join(host, 'package.json'))
    const hostAnchor = require.resolve('@deepseek-ai/dsh/package.json')
    const cli = path.join(path.dirname(hostAnchor), 'lib/bin.js')
    assert.equal(run(cli, ['--version']).trim(), hostTarget.version)
    report.checks.freshHost = true
    log('web-profile', run(cli, ['--profile', 'scriptor-test', '--from-default-profile', 'web', '--dump-config']))
    const copiedMain = path.join(root, 'main.tgz')
    fs.copyFileSync(main, copiedMain)
    const mainSpec = fromRegistry ? packageSpec(main) : copiedMain
    log('add-main', run(cli, ['plugin', '--profile', 'scriptor-test', 'add', mainSpec]))
    report.installSource = fromRegistry ? 'npm' : 'tarball'
    const profile = path.join(home, 'profiles/scriptor-test')
    const dump = run(cli, ['--profile', 'scriptor-test', '--dump-config'])
    assert.ok(dump.includes('@linfengqaqtat/dsh-scriptor'))
    report.checks.configuration = true
    const installed = require.resolve('@linfengqaqtat/dsh-scriptor/package.json', { paths: [profile] })
    const installedRoot = fs.realpathSync.native(path.dirname(installed))
    assert.ok(isStrictSubpath(root, installedRoot))
    const prepare = path.join(root, 'prepare-profile.mjs')
    fs.copyFileSync(path.join(effectiveSourceRoot, 'packages/bundle/tests/fixtures/packaging-prepare.mjs'), prepare)
    log('prepare-profile', run(prepare, [profile, hostAnchor]))
    const script = path.join(root, 'isolation.mjs')
    fs.copyFileSync(path.join(effectiveSourceRoot, 'packages/bundle/tests/fixtures/packaging-isolation.mjs'), script)
    const isolatedReport = path.join(root, 'source-isolation.json')
    const blocked = path.join(effectiveSourceRoot, 'packages/bundle/src/index.ts')
    const output = execFileSync(process.execPath, ['--permission', '--allow-addons', ...permissionGrants('read'), ...permissionGrants('write'), `--allow-fs-read=${path.dirname(process.execPath)}`, script, profile, hostAnchor, blocked, isolatedReport], { cwd: workspace, env, encoding: 'utf8', windowsHide: true, timeout: 45000 })
    log('source-isolation', output)
    assert.equal(JSON.parse(fs.readFileSync(isolatedReport, 'utf8')).ok, true)
    report.checks.sourceDeniedRealLoader = true
    report.checks.skills = JSON.parse(fs.readFileSync(isolatedReport, 'utf8')).skills
    if (companion) {
      const companionName = 'scriptor-companion-test'
      log('companion-web-profile', run(cli, ['--profile', companionName, '--from-default-profile', 'web', '--dump-config']))
      const copied = path.join(root, 'companion.tgz')
      fs.copyFileSync(companion, copied)
      const spec = fromRegistry ? packageSpec(companion) : copied
      log('add-companion', run(cli, ['plugin', '--profile', companionName, 'add', spec]))
      const companionDump = () => run(cli, ['--profile', companionName, '--dump-config'])
      assert.ok(companionDump().includes('@linfengqaqtat/dsh-scriptor-companion'))
      log('remove-companion', run(cli, ['plugin', '--profile', companionName, 'remove', '@linfengqaqtat/dsh-scriptor-companion']))
      assert.ok(!companionDump().includes('@linfengqaqtat/dsh-scriptor-companion'))
      log('reinstall-companion', run(cli, ['plugin', '--profile', companionName, 'add', spec]))
      assert.ok(companionDump().includes('@linfengqaqtat/dsh-scriptor-companion'))
      report.checks.companionStandaloneLifecycle = true
    }
    if (embedding) {
      const copiedEmbedding = path.join(root, 'embedding.tgz')
      fs.copyFileSync(embedding, copiedEmbedding)
      log('add-embedding', run(cli, ['plugin', '--profile', 'scriptor-test', 'add', fromRegistry ? packageSpec(embedding) : copiedEmbedding]))
      assert.ok(run(cli, ['--profile', 'scriptor-test', '--dump-config']).includes('@linfengqaqtat/dsh-scriptor-retrieval'))
      report.checks.embeddingInstalled = true
    }
    fs.writeFileSync(path.join(workspace, 'author-sentinel.txt'), 'synthetic author asset')
    log('remove-main', run(cli, ['plugin', '--profile', 'scriptor-test', 'remove', '@linfengqaqtat/dsh-scriptor']))
    assert.ok(!/@linfengqaqtat\/dsh-scriptor(?!-)/.test(run(cli, ['--profile', 'scriptor-test', '--dump-config'])))
    assert.equal(fs.readFileSync(path.join(workspace, 'author-sentinel.txt'), 'utf8'), 'synthetic author asset')
    log('reinstall-main', run(cli, ['plugin', '--profile', 'scriptor-test', 'add', mainSpec]))
    assert.ok(/@linfengqaqtat\/dsh-scriptor(?!-)/.test(run(cli, ['--profile', 'scriptor-test', '--dump-config'])))
    assert.equal(fs.readFileSync(path.join(workspace, 'author-sentinel.txt'), 'utf8'), 'synthetic author asset')
    report.checks.uninstallReinstall = true
    if (meta) {
      assert.ok(embedding, 'Full package validation requires the embedding tarball')
      const fullName = 'scriptor-full-test'
      log('full-web-profile', run(cli, ['--profile', fullName, '--from-default-profile', 'web', '--dump-config']))
      const fullProfile = path.join(home, 'profiles', fullName)
      assert.ok(!run(cli, ['--profile', fullName, '--dump-config']).includes('id: webnovel'))
      const copiedMeta = path.join(root, 'meta.tgz')
      fs.copyFileSync(meta, copiedMeta)
      if (!fromRegistry) {
        // Serve the two exact tarballs without changing their manifests or adding
        // workspace configuration to a user profile. Other packages use npmjs.
        fixtureRegistry = spawn(process.execPath, [path.join(sourceRoot, 'scripts/release/fixture-registry.mjs'), copiedMain, path.join(root, 'embedding.tgz')], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
        fixtureRegistryUrl = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Fixture registry startup timed out')), 10000)
          let output = ''
          fixtureRegistry.once('error', error => { clearTimeout(timer); reject(error) })
          fixtureRegistry.once('exit', code => { clearTimeout(timer); reject(new Error(`Fixture registry exited: ${code}`)) })
          fixtureRegistry.stdout.on('data', data => {
            output += data
            if (output.includes('\n')) { clearTimeout(timer); resolve(output.trim()) }
          })
        })
        assert.match(fixtureRegistryUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/)
      }
      const fullSpec = fromRegistry ? packageSpec(meta) : copiedMeta
      const registryArgs = fixtureRegistryUrl ? ['--registry', fixtureRegistryUrl] : []
      const fullDump = () => run(cli, ['--profile', fullName, '--dump-config'])
      const verifyFull = label => {
        const config = fullDump()
        assert.equal((config.match(/id: webnovel(?:\r?\n|$)/g) ?? []).length, 1)
        assert.equal((config.match(/id: webnovel-embeddings(?:\r?\n|$)/g) ?? []).length, 1)
        assert.equal((config.match(/id: webnovel-graph(?:\r?\n|$)/g) ?? []).length, 1)
        log(`${label}-prepare`, run(prepare, [fullProfile, hostAnchor]))
        const fullReport = path.join(root, `${label}-isolation.json`)
        log(`${label}-loader`, execFileSync(process.execPath, ['--permission', '--allow-addons', ...permissionGrants('read'), ...permissionGrants('write'), `--allow-fs-read=${path.dirname(process.execPath)}`, script, fullProfile, hostAnchor, blocked, fullReport, '--embedding'], { cwd: workspace, env, encoding: 'utf8', windowsHide: true, timeout: 45000 }))
        assert.equal(JSON.parse(fs.readFileSync(fullReport, 'utf8')).embeddingLoaded, true)
        assert.equal(JSON.parse(fs.readFileSync(fullReport, 'utf8')).graphLoaded, true)
      }
      log('add-meta', run(cli, ['plugin', '--profile', fullName, 'add', fullSpec, ...registryArgs]))
      verifyFull('full')
      // pnpm remove has no --registry option, but removing one package re-resolves
      // the remaining tree, so the unpublished dependencies are located through the
      // profile's own npmrc instead.
      if (fixtureRegistryUrl) fs.writeFileSync(path.join(fullProfile, '.npmrc'), `registry=${fixtureRegistryUrl}\n`)
      log('remove-meta', run(cli, ['plugin', '--profile', fullName, 'remove', '@linfengqaqtat/dsh-scriptor-full']))
      assert.ok(!fullDump().includes('@linfengqaqtat/dsh-scriptor'))
      assert.ok(!fullDump().includes('@linfengqaqtat/dsh-scriptor-retrieval'))
      log('reinstall-meta', run(cli, ['plugin', '--profile', fullName, 'add', fullSpec, ...registryArgs]))
      verifyFull('full-reinstall')
      report.checks.metaFreshProfile = true
      report.checks.metaUninstallReinstall = true
    }
    report.ok = true
  } finally {
    fixtureRegistry?.kill()
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
    console.log(JSON.stringify({ ...report, report: reportPath }))
  }
}

if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  await mainCli()
}
