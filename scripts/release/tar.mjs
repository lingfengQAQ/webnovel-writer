import assert from 'node:assert/strict'
import fs from 'node:fs'
import zlib from 'node:zlib'
import { checkDshCompatibility } from './dsh-compatibility.mjs'

/** Read regular package files without extracting an untrusted archive. */
export function packageFiles(filename) {
  const data = zlib.gunzipSync(fs.readFileSync(filename), { maxOutputLength: 64 * 1024 * 1024 })
  const files = new Map()
  const names = new Set()
  let offset = 0, pending
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const field = (start, size) => header.toString('utf8', start, start + size).replace(/\0[\s\S]*$/, '')
    const size = parseInt(field(124, 12), 8) || 0
    assert.ok(Number.isSafeInteger(size) && size >= 0 && offset + 512 + size <= data.length, 'Invalid tar entry size')
    const type = field(156, 1)
    const body = data.subarray(offset + 512, offset + 512 + size)
    if (type === 'x') {
      const pax = body.toString('utf8')
      assert.ok(!/\blinkpath=/.test(pax), 'Package links are forbidden')
      pending = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(pax)?.[1]
    } else if (type === 'L') pending = body.toString('utf8').replace(/\0[\s\S]*$/, '')
    else {
      assert.ok(['', '0', '5'].includes(type), `Package entry type is not permitted: ${type}`)
      const prefix = field(345, 155)
      const name = pending ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100))
      pending = undefined
      assert.ok(name.startsWith('package/') && !name.includes('\\') && !name.includes(':') && !name.split('/').some(part => part === '..' || part === '.'), `Unsafe package entry: ${name}`)
      if (type !== '5') {
        const relative = name.slice(8)
        assert.ok(relative && !names.has(relative.toLowerCase()), `Duplicate package entry: ${name}`)
        names.add(relative.toLowerCase())
        files.set(relative, body)
      }
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  assert.ok(files.size, 'Empty package')
  return files
}

export function checkPublishableManifest(manifest, { channel = 'stable' } = {}) {
  assert.ok(['stable', 'github-test'].includes(channel), 'Unknown package validation channel')
  checkDshCompatibility(manifest)
  assert.notEqual(manifest.private, true, 'Release packages must not be private')
  assert.equal(manifest.publishConfig?.access, 'public')
  if (channel === 'github-test') {
    assert.equal(manifest.name, '@linfengqaqtat/dsh-scriptor', 'GitHub test builds contain only the main plugin')
    assert.match(manifest.version ?? '', /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-preview\.[1-9]\d*$/, 'GitHub test builds require a numbered preview version')
  }
  assert.equal(manifest.publishConfig?.tag, channel === 'github-test' ? 'preview' : 'latest')
  assert.equal(manifest.publishConfig?.registry, 'https://registry.npmjs.org/')
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepublishOnly', 'prepack', 'postpack', 'publish', 'postpublish']) {
    assert.equal(manifest.scripts?.[hook], undefined, `Release packages must not run ${hook}`)
  }
  for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies })) {
    assert.ok(!name.startsWith('@webnovel/') && !/^(workspace:|file:|link:)/.test(version), 'Unpublished runtime dependency')
  }
}

export function checkEmbeddingPackage(filename, expectedVersion) {
  const files = packageFiles(filename)
  const read = file => { assert.ok(files.has(file), `Missing ${file}`); return files.get(file).toString('utf8') }
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.name, '@linfengqaqtat/dsh-scriptor-retrieval')
  assert.equal(manifest.version, expectedVersion)
  assert.equal(manifest.license, 'GPL-3.0-only')
  checkPublishableManifest(manifest)
  assert.ok(read('LICENSE').includes('GNU GENERAL PUBLIC LICENSE'))
  assert.ok(read('THIRD_PARTY_NOTICES.md').includes('Original notices'))
  for (const name of ['lib/index.js', 'lib/client.js', 'lib/scenes.js', 'lib/reranking.js', 'lib/graph.js', 'cordis.patch.yml', 'README.md', 'MODEL_DIMENSIONS.md']) read(name)
  for (const entry of ['scenes', 'reranking', 'graph']) {
    assert.equal(manifest.exports?.[`./${entry}`], `./lib/${entry}.js`, `Missing auxiliary export: ${entry}`)
  }
  assert.equal(read('cordis.patch.yml').replaceAll('\r\n', '\n').trim(),
    "- insert:\n    - id: webnovel-embeddings\n      name: '@linfengqaqtat/dsh-scriptor-retrieval'\n    - id: webnovel-scenes\n      name: '@linfengqaqtat/dsh-scriptor-retrieval/scenes'\n    - id: webnovel-reranking\n      name: '@linfengqaqtat/dsh-scriptor-retrieval/reranking'\n    - id: webnovel-graph\n      name: '@linfengqaqtat/dsh-scriptor-retrieval/graph'")
  assert.ok(read('lib/client.js').startsWith(`window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)},`), 'Embedding client identity must match its installed package name')
  for (const [file, data] of files) {
    assert.match(file, /^(package\.json|LICENSE|THIRD_PARTY_NOTICES\.md|README\.md|MODEL_DIMENSIONS\.md|cordis\.patch\.yml|lib\/(index|client|scenes|reranking|graph)\.js|licenses\/[^/]+\.txt)$/)
    assert.ok(!/-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9_-]{30,}/.test(data.toString('utf8')), `Possible credential in ${file}`)
  }
  for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })) {
    assert.ok(!name.startsWith('@webnovel/') && !/^(workspace:|file:|link:)/.test(version), 'Unpublished runtime dependency')
  }
  return { ok: true, files: files.size, version: manifest.version }
}

export function checkMetaPackage(filename, expectedVersion, embeddingVersion) {
  const files = packageFiles(filename)
  const read = name => { assert.ok(files.has(name), `Missing ${name}`); return files.get(name).toString('utf8') }
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.name, '@linfengqaqtat/dsh-scriptor-full')
  assert.equal(manifest.version, expectedVersion)
  assert.equal(manifest.license, 'GPL-3.0-only')
  checkPublishableManifest(manifest)
  assert.deepEqual(manifest.dependencies, {
    '@linfengqaqtat/dsh-scriptor': expectedVersion,
    '@linfengqaqtat/dsh-scriptor-retrieval': embeddingVersion,
  })
  assert.deepEqual(manifest.dsh?.bundle?.patch, ['./cordis.patch.yml', './presets/writing.patch.yml'])
  assert.equal(read('cordis.patch.yml').replaceAll('\r\n', '\n').trim(),
    "- insert:\n    - id: webnovel\n      name: '@linfengqaqtat/dsh-scriptor'\n    - id: webnovel-embeddings\n      name: '@linfengqaqtat/dsh-scriptor-retrieval'\n    - id: webnovel-scenes\n      name: '@linfengqaqtat/dsh-scriptor-retrieval/scenes'\n    - id: webnovel-reranking\n      name: '@linfengqaqtat/dsh-scriptor-retrieval/reranking'\n    - id: webnovel-graph\n      name: '@linfengqaqtat/dsh-scriptor-retrieval/graph'")
  assert.match(read('presets/writing.patch.yml'), /id: preset-scriptor[\s\S]*name: 写作模式/)
  assert.ok(read('LICENSE').includes('GNU GENERAL PUBLIC LICENSE'))
  assert.ok(read('THIRD_PARTY_NOTICES.md').includes('licenses/dsh-preset.txt'))
  assert.ok(read('licenses/dsh-preset.txt').includes('MIT License'))
  assert.ok(read('licenses/dsh-preset.txt').includes('Copyright (c) 2026 DeepSeek'))
  read('README.md')
  for (const file of files.keys()) assert.match(file, /^(package\.json|LICENSE|THIRD_PARTY_NOTICES\.md|licenses\/dsh-preset\.txt|README\.md|RELEASE_NOTES\.md|cordis\.patch\.yml|presets\/writing\.patch\.yml)$/)
  return { ok: true, files: files.size, version: manifest.version }
}

export function checkCompanionPackage(filename, expectedVersion) {
  const files = packageFiles(filename)
  const read = name => { assert.ok(files.has(name), `Missing ${name}`); return files.get(name).toString('utf8') }
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.name, '@linfengqaqtat/dsh-scriptor-companion')
  assert.equal(manifest.version, expectedVersion)
  checkPublishableManifest(manifest)
  assert.equal(manifest.license, 'GPL-3.0-only')
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh?.client?.platform, 'web')
  assert.equal(manifest.exports?.['./client'], './lib/client.js')
  assert.deepEqual([...files.keys()].sort(), ['package.json', 'lib/index.js', 'lib/client.js', 'assets/manifest.json', 'cordis.patch.yml', 'README.md', 'LICENSE', 'MEDIA.md'].sort())
  assert.ok(read('LICENSE').includes('GNU GENERAL PUBLIC LICENSE'))
  assert.ok(read('cordis.patch.yml').includes("name: '@linfengqaqtat/dsh-scriptor-companion'"))
  assert.ok(read('lib/client.js').startsWith(`window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)},`))
  return { ok: true, files: files.size, version: manifest.version }
}
