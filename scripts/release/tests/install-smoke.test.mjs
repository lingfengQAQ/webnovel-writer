import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { root } from '../version.mjs'
import { canonicalPath, isStrictSubpath, permissionGrantsFor, prepareIsolationRoot } from '../install-smoke.mjs'

test('prepareIsolationRoot expands Windows 8.3 short temp paths via native realpath without granting parent temp wildcard', () => {
  const shortTemp = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp'
  const longTemp = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp'
  const existing = new Set([shortTemp, longTemp, 'D:\\a\\webnovel-writer\\webnovel-writer'])
  const created = []
  const expand = target => target.replace(/^C:\\Users\\RUNNER~1\\/i, 'C:\\Users\\runneradmin\\')
  const isolation = prepareIsolationRoot({
    checkouts: ['D:\\a\\webnovel-writer\\webnovel-writer'],
    tmpdir: shortTemp,
    platform: 'win32',
    pathApi: path.win32,
    existsSync: target => existing.has(target) || existing.has(expand(target)),
    readdirSync: () => [],
    mkdirSync: target => { existing.add(target); created.push(target) },
    mkdtempSync: prefix => {
      assert.equal(prefix, `${longTemp}\\scriptor-install-`)
      const dir = `${prefix}BWKtvm`
      existing.add(dir)
      return dir
    },
    realpathNative: target => expand(target),
  })
  assert.equal(isolation.root, `${longTemp}\\scriptor-install-BWKtvm`)
  assert.equal(isolation.rawTemp, shortTemp)
  assert.equal(isolation.canonicalTemp, longTemp)
  assert.deepEqual(created, [`${longTemp}\\scriptor-install-BWKtvm`])

  const grants = permissionGrantsFor('read', { ...isolation, platform: 'win32', pathApi: path.win32 })
  assert.ok(grants.includes(`--allow-fs-read=${longTemp}\\scriptor-install-BWKtvm`))
  assert.ok(grants.includes(`--allow-fs-read=${shortTemp}\\scriptor-install-BWKtvm`))
  assert.ok(!grants.some(flag => flag.endsWith('*')), 'Windows permission grants must never widen to parent temp wildcard')
  assert.ok(!grants.includes(`--allow-fs-read=${shortTemp}`))
  assert.ok(!grants.includes(`--allow-fs-read=${longTemp}`))
})

test('prepareIsolationRoot canonicalizes an explicit 8.3 --root and rejects checkout overlap or canonical spaces on Windows before mkdir', () => {
  const shortRoot = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\explicit-smoke'
  const longTemp = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp'
  const fixtureCheckout = 'D:\\fixtures\\book shelf\\project'
  const existing = new Set(['C:\\Users\\RUNNER~1\\AppData\\Local\\Temp', longTemp, fixtureCheckout, 'C:\\Program Files'])
  const expand = target => target
    .replace(/^C:\\Users\\RUNNER~1\\/i, 'C:\\Users\\runneradmin\\')
    .replace(/^C:\\PROGRA~1(?=\\|$)/i, 'C:\\Program Files')
    .replace(/^D:\\fixtures\\BOOKSH~1(?=\\|$)/i, 'D:\\fixtures\\book shelf')
  const io = {
    platform: 'win32',
    pathApi: path.win32,
    existsSync: target => existing.has(target) || existing.has(expand(target)),
    readdirSync: () => [],
    realpathNative: target => expand(target),
  }

  let mkdirCalls = 0
  const isolation = prepareIsolationRoot({
    ...io,
    rootArg: shortRoot,
    checkouts: [fixtureCheckout],
    tmpdir: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp',
    mkdirSync: target => { mkdirCalls += 1; existing.add(target) },
  })
  assert.equal(mkdirCalls, 1)
  assert.equal(isolation.root, `${longTemp}\\explicit-smoke`)
  assert.equal(isolation.requestedRoot, shortRoot)

  let blockedMkdir = 0
  assert.throws(() => prepareIsolationRoot({
    ...io,
    rootArg: 'D:\\fixtures\\BOOKSH~1\\project\\nested',
    checkouts: [fixtureCheckout],
    tmpdir: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp',
    mkdirSync: () => { blockedMkdir += 1 },
  }), /outside the source checkout/)
  assert.equal(blockedMkdir, 0)

  assert.throws(() => prepareIsolationRoot({
    ...io,
    rootArg: 'C:\\PROGRA~1\\scriptor-smoke',
    checkouts: [fixtureCheckout],
    tmpdir: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp',
    mkdirSync: () => { blockedMkdir += 1 },
  }), /without spaces/)
  assert.equal(blockedMkdir, 0)
})

test('prepareIsolationRoot allows spaces on POSIX including symlinked TMPDIR while still rejecting checkout overlap', () => {
  const linkTemp = '/tmp/smoke-link'
  const physicalTemp = '/var/tmp/my space temp'
  const checkout = '/srv/book shelf/project'
  const existing = new Set([linkTemp, physicalTemp, checkout])
  const expand = target => target.replace(/^\/tmp\/smoke-link(?=\/|$)/, physicalTemp)
  const io = {
    platform: 'linux',
    pathApi: path.posix,
    existsSync: target => existing.has(target) || existing.has(expand(target)),
    readdirSync: () => [],
    realpathNative: target => expand(target),
  }

  const fromTemp = prepareIsolationRoot({
    ...io,
    checkouts: [checkout],
    tmpdir: linkTemp,
    mkdirSync: target => { existing.add(target) },
    mkdtempSync: prefix => {
      assert.equal(prefix, `${physicalTemp}/scriptor-install-`)
      const dir = `${prefix}abc123`
      existing.add(dir)
      return dir
    },
  })
  assert.equal(fromTemp.root, `${physicalTemp}/scriptor-install-abc123`)

  const explicitSpace = prepareIsolationRoot({
    ...io,
    rootArg: '/var/tmp/explicit space root',
    checkouts: [checkout],
    tmpdir: linkTemp,
    mkdirSync: target => { existing.add(target) },
  })
  assert.equal(explicitSpace.root, '/var/tmp/explicit space root')

  let blockedMkdir = 0
  assert.throws(() => prepareIsolationRoot({
    ...io,
    rootArg: `${checkout}/nested`,
    checkouts: [checkout],
    tmpdir: linkTemp,
    mkdirSync: () => { blockedMkdir += 1 },
  }), /outside the source checkout/)
  assert.equal(blockedMkdir, 0)
})

test('canonicalPath handles nonexistent roots, isStrictSubpath handles volume roots, and grants stay root-scoped', () => {
  assert.equal(
    canonicalPath('Z:\\missing\\child', { existsSync: () => false, realpathNative: value => value, pathApi: path.win32 }),
    'Z:\\missing\\child',
  )
  assert.equal(isStrictSubpath('E:\\', 'E:\\home\\pkg', path.win32), true)
  assert.equal(isStrictSubpath('E:\\', 'E:\\', path.win32), false)
  assert.equal(isStrictSubpath('E:\\root', 'E:\\root-other\\pkg', path.win32), false)
  assert.equal(isStrictSubpath('/', '/home/pkg', path.posix), true)
  assert.equal(isStrictSubpath('/', '/', path.posix), false)

  assert.deepEqual(
    permissionGrantsFor('write', { root: '/tmp/scriptor-install-1', rawTemp: '/tmp', canonicalTemp: '/tmp', platform: 'linux' }),
    ['--allow-fs-write=/tmp/scriptor-install-1'],
  )
  const outsideWin = permissionGrantsFor('read', {
    root: 'D:\\fixtures\\smoke-1',
    requestedRoot: 'D:\\fixtures\\smoke-1',
    rawTemp: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp',
    canonicalTemp: 'C:\\Users\\runneradmin\\AppData\\Local\\Temp',
    platform: 'win32',
  })
  assert.ok(outsideWin.includes('--allow-fs-read=D:\\fixtures\\smoke-1'))
  assert.ok(!outsideWin.some(flag => flag.includes('RUNNER~1')))
})

test('real Node --permission process denies sibling checkout in the same temp parent via both canonical and alias paths', () => {
  const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'scriptor-perm-boundary-')))
  const physicalTemp = path.join(sandbox, 'physical-temp')
  const aliasTemp = path.join(sandbox, 'ALIAS~1')
  const siblingCheckout = path.join(physicalTemp, 'sibling-checkout')
  const sentinelCanonical = path.join(siblingCheckout, 'secret-source.ts')
  const sentinelAlias = path.join(aliasTemp, 'sibling-checkout', 'secret-source.ts')
  try {
    fs.mkdirSync(siblingCheckout, { recursive: true })
    fs.writeFileSync(sentinelCanonical, 'export const secret = true\n')
    fs.symlinkSync(physicalTemp, aliasTemp, process.platform === 'win32' ? 'junction' : 'dir')

    const isolation = prepareIsolationRoot({
      checkouts: [siblingCheckout],
      tmpdir: aliasTemp,
    })
    assert.equal(isolation.canonicalTemp, physicalTemp)
    assert.equal(isolation.rawTemp, aliasTemp)
    assert.ok(isStrictSubpath(physicalTemp, isolation.root))

    const rootFile = path.join(isolation.root, 'ok.txt')
    const probeScript = path.join(isolation.root, 'probe.mjs')
    fs.writeFileSync(rootFile, 'inside-root')
    fs.writeFileSync(probeScript, [
      "import assert from 'node:assert/strict'",
      "import fs from 'node:fs'",
      'const [insideFile, insideWrite, blockedCanonical, blockedAlias] = process.argv.slice(2)',
      "assert.equal(process.permission.has('fs.read', insideFile), true)",
      "assert.equal(process.permission.has('fs.write', insideWrite), true)",
      "assert.equal(fs.readFileSync(insideFile, 'utf8'), 'inside-root')",
      "fs.writeFileSync(insideWrite, 'written')",
      "for (const target of [blockedCanonical, blockedAlias]) {",
      "  assert.equal(process.permission.has('fs.read', target), false, `read should be denied: ${target}`)",
      "  assert.equal(process.permission.has('fs.write', target), false, `write should be denied: ${target}`)",
      "  assert.throws(() => fs.readFileSync(target), { code: 'ERR_ACCESS_DENIED' })",
      '}',
      "console.log('boundary-ok')",
    ].join('\n'))

    const output = execFileSync(
      process.execPath,
      [
        '--permission',
        ...permissionGrantsFor('read', isolation),
        ...permissionGrantsFor('write', isolation),
        probeScript,
        rootFile,
        path.join(isolation.root, 'out.txt'),
        sentinelCanonical,
        sentinelAlias,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
    )
    assert.equal(output.trim(), 'boundary-ok')
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
})

test('packaging-isolation fixture uses fs.realpathSync.native for Host peer and skill path checks', () => {
  const fixture = fs.readFileSync(path.join(root, 'packages/bundle/tests/fixtures/packaging-isolation.mjs'), 'utf8')
  assert.doesNotMatch(fixture, /\bfs\.realpathSync\s*\(/, 'packaging-isolation.mjs must use fs.realpathSync.native instead of JS fs.realpathSync')
  assert.match(fixture, /fs\.realpathSync\.native\(resolvePluginResource\(peer, parent\)\)/)
  assert.match(fixture, /fs\.realpathSync\.native\(require\.resolve\(peer\)\)/)
  assert.match(fixture, /fs\.realpathSync\.native\(loaded\.resourceBase\.path\)/)
})
