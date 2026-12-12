import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { checkDshCompatibility, dshBaseline, smokeHost } from '../dsh-compatibility.mjs'

const require = createRequire(new URL('../../../packages/bundle/package.json', import.meta.url))
const { evaluatePluginCompatibility } = require('@deepseek-ai/dsh-app-boot')
const manifest = JSON.parse(fs.readFileSync(new URL('../../../packages/bundle/package.json', import.meta.url), 'utf8'))
const semver = createRequire(require.resolve('@deepseek-ai/dsh-app-boot'))('semver')

test('tarball smoke opts into exact source pins without changing the release host or accepting npm tags', () => {
  assert.deepEqual(smokeHost(dshBaseline), { version: '0.3.0-alpha.1', packageManager: 'pnpm@11.28.5' })
  for (const version of dshBaseline.compatibility.testedVersions) {
    assert.equal(smokeHost(dshBaseline, version).version, version)
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version)
  }
  assert.deepEqual(smokeHost(dshBaseline, '0.2.2-rc.5'), { version: '0.2.2-rc.5', packageManager: 'pnpm@11.27.1' })
  assert.deepEqual(smokeHost(dshBaseline, '0.2.3-alpha.4'), { version: '0.2.3-alpha.4', packageManager: 'pnpm@11.28.5' })
  for (const value of ['alpha', 'latest', '*', '0.2.3-alpha.99']) assert.throws(() => smokeHost(dshBaseline, value), /exact validationSources/)
})

test('npm peers admit the supported 0.2 series and only the validated 0.3 prerelease', () => {
  for (const [peer, range] of Object.entries(manifest.peerDependencies)) {
    if (peer.startsWith('@deepseek-ai/dsh-')) {
      assert.equal(semver.satisfies('0.3.0-alpha.1', range), peer !== '@deepseek-ai/dsh-tool-executor-native', peer)
      assert.ok(!semver.satisfies('0.3.0-alpha.2', range), peer)
    }
    if (peer === '@deepseek-ai/dsh-tool-executor-native') {
      assert.ok(semver.satisfies('0.2.2-rc.1', range))
      assert.ok(semver.satisfies('0.2.2-rc.5', range))
      assert.ok(!semver.satisfies('0.2.3-alpha.4', range))
      assert.equal(manifest.peerDependenciesMeta[peer].optional, true)
    } else if (peer === '@deepseek-ai/dsh-tool-registry-ptc') {
      assert.ok(semver.satisfies('0.2.3-alpha.4', range))
      assert.ok(semver.satisfies('0.2.3-rc.1', range))
      assert.ok(!semver.satisfies('0.2.2-rc.5', range))
      assert.equal(manifest.peerDependenciesMeta[peer].optional, true)
    } else if (peer.startsWith('@deepseek-ai/dsh-')) {
      assert.ok(semver.satisfies('0.2.2-rc.1', range))
      assert.ok(semver.satisfies('0.2.2-rc.5', range))
      assert.ok(semver.satisfies('0.2.3-alpha.4', range))
      assert.ok(semver.satisfies('0.2.3-rc.1', range))
      assert.ok(!semver.satisfies('0.2.3-alpha.3', range))
    }
    if (peer === '@deepseek-ai/cordis') {
      assert.ok(semver.satisfies('4.1.0', range))
      assert.ok(semver.satisfies('4.2.0-alpha.3', range))
      assert.ok(semver.satisfies('4.2.0-alpha.4', range))
      assert.ok(semver.satisfies('4.2.0', range))
      assert.ok(!semver.satisfies('4.2.0-alpha.1', range))
      assert.ok(!semver.satisfies('5.0.0', range))
    }
    if (peer === 'react') {
      assert.ok(semver.satisfies('18.3.1', range))
      assert.ok(semver.satisfies('19.3.1', range))
      assert.ok(!semver.satisfies('18.2.0', range))
    }
  }
})

test('DSH official prerelease matching accepts the supported 0.2 series and only 0.3.0-alpha.1', () => {
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.5', '0.2.2', '0.2.3-alpha.4', '0.2.3-rc.1', '0.2.99', '0.3.0-alpha.1']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version)
  }
  for (const version of ['0.2.1-rc.3', '0.2.2-alpha.3', '0.2.2-rc.0', '0.3.0-alpha.0', '0.3.0-alpha.2', '0.3.0', '1.0.0']) {
    assert.ok(evaluatePluginCompatibility(manifest, {}, version), version)
  }
  assert.equal(evaluatePluginCompatibility(manifest, {}, dshBaseline.registry.version), undefined)
})

test('all four artifacts share compatibility while SDK development dependencies stay exact', () => {
  for (const name of ['bundle', 'meta', 'embedding-provider', 'companion']) {
    checkDshCompatibility(JSON.parse(fs.readFileSync(new URL(`../../../packages/${name}/package.json`, import.meta.url), 'utf8')))
  }
  assert.throws(() => checkDshCompatibility({ ...manifest, engines: { ...manifest.engines, dsh: dshBaseline.registry.version } }), /range/)
  assert.throws(() => checkDshCompatibility({ ...manifest, peerDependencies: { ...manifest.peerDependencies, '@deepseek-ai/dsh-tools': '*' } }), /drift/)
  assert.throws(() => checkDshCompatibility({ ...manifest, devDependencies: { ...manifest.devDependencies, '@deepseek-ai/dsh-tools': dshBaseline.compatibility.range } }), /pinned/)
})
