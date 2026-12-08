import assert from 'node:assert/strict'
import fs from 'node:fs'

export const dshBaseline = JSON.parse(fs.readFileSync(new URL('../../dsh-baseline.json', import.meta.url), 'utf8'))

/** Installation compatibility is a range; reproducible development still uses exact SDK versions. */
export function checkDshCompatibility(manifest) {
  const compatibility = dshBaseline.compatibility
  assert.ok(compatibility?.range && compatibility.minimum, 'Missing DSH compatibility policy')
  assert.equal(manifest.engines?.dsh, compatibility.range, 'Package DSH range differs from the shared policy')
  assert.equal(manifest.engines?.node, compatibility.nodeRange, 'Package Node range differs from the supported DSH runtime')
  for (const [name, version] of Object.entries(manifest.peerDependencies ?? {})) {
    if (name === '@deepseek-ai/dsh-tool-executor-native') {
      assert.equal(version, compatibility.legacyNativeExecutorRange, `DSH legacy executor peer range drift: ${name}`)
      assert.equal(manifest.peerDependenciesMeta?.[name]?.optional, true)
    } else if (name === '@deepseek-ai/dsh-tool-registry-ptc') {
      assert.equal(version, compatibility.ptcRegistryRange, `DSH PTC peer range drift: ${name}`)
      assert.equal(manifest.peerDependenciesMeta?.[name]?.optional, true)
    } else if (name.startsWith('@deepseek-ai/dsh-')) {
      assert.equal(version, compatibility.peerRange, `DSH peer range drift: ${name}`)
    }
    if (name === '@deepseek-ai/cordis') assert.equal(version, compatibility.cordisRange, 'Cordis peer must admit compatible 4.x updates')
    if (name === 'react') assert.equal(version, compatibility.reactRange, 'React peer must match supported DSH client runtimes')
  }
  for (const [name, version] of Object.entries(manifest.devDependencies ?? {})) {
    if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(version, dshBaseline.registry.version, `Development SDK must remain pinned: ${name}`)
  }
}

export function smokeHost(baseline, requested) {
  const version = requested ?? baseline.registry.version
  const source = baseline.validationSources.find(item => item.version === version)
  if (requested !== undefined) {
    assert.ok(source, `Host smoke requires an exact validationSources version, got ${requested}`)
  }
  return { version, packageManager: source?.packageManager ?? 'pnpm@11.27.1' }
}
