import { createPresetAgent, resumePresetAgent, mainAgents } from './preset-agents.mjs'
import { createSettingsProfile } from './settings-profile.mjs'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { parse } from 'yaml'
import { baseline, loadSourceHost } from '../../scripts/dsh-source.mjs'
import { checkNativeWrites } from './native-write-checks.mjs'
import { checkReliability } from './reliability-checks.mjs'
import { checkMemoryCatalog } from './memory-catalog-checks.mjs'
import { checkMaterialSupplements } from './material-supplement-checks.mjs'
import { checkMinimalExport } from './export-checks.mjs'
import { checkSearch } from './retrieval-checks.mjs'
import { checkSaveLoop } from './save-loop-check.mjs'
import { checkReferences } from './reference-checks.mjs'
import { checkDraftLength } from './draft-length-checks.mjs'
import { checkWorkerPolicy } from './worker-policy-checks.mjs'
import { checkMaintenanceReadonly } from './maintenance-readonly-checks.mjs'
import { checkMaintenanceUpgrade } from './maintenance-upgrade-checks.mjs'
import { checkPtcNativeWrites } from './ptc-native-write-checks.mjs'

const root = path.resolve(process.argv[2])
const bundleUrl = pathToFileURL(path.resolve(process.argv[3])).href
const { NOVEL_TOOL_NAMES, NOVEL_CONDITIONAL_TOOL_NAMES, NOVEL_PRODUCTION_TOOL_NAMES } = await import(bundleUrl)
const toolCatalog = { business: NOVEL_TOOL_NAMES, conditional: NOVEL_CONDITIONAL_TOOL_NAMES, production: NOVEL_PRODUCTION_TOOL_NAMES }
const workspace = path.join(root, 'workspace')
const require = createRequire(import.meta.url)
const host = process.env.WEBNOVEL_DSH_SOURCE === undefined ? undefined : loadSourceHost(process.env.WEBNOVEL_DSH_SOURCE)
const appBoot = await import(host === undefined ? '@deepseek-ai/dsh-app-boot' : pathToFileURL(host.entry('@deepseek-ai/dsh-app-boot')).href)
const expectedVersion = host?.version ?? baseline.registry.version
const startedAt = performance.now()
const report = { node: process.version, checks: {}, versions: {}, timings: [], baseline: { version: expectedVersion, sourceCommit: host?.commit ?? null, kind: host === undefined ? 'npm' : 'source' } }
const timing = step => {
  report.elapsedMs = Math.round(performance.now() - startedAt)
  report.timings.push({ check: report.running, step, elapsedMs: report.elapsedMs })
}
const check = async (name, fn) => {
  report.running = name
  timing('start')
  fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(report, null, 2))
  try {
    await fn(step => {
      report.runningStep = step
      timing(step)
      fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(report, null, 2))
    })
    report.checks[name] = { ok: true }
  } catch (error) {
    report.checks[name] = { ok: false, error: error.stack ?? String(error) }
  }
  delete report.runningStep
  timing('finished')
  fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(report, null, 2))
}

const profile = [
  { id: 'persona', name: '@deepseek-ai/dsh-persona', config: parse(
    fs.readFileSync(new URL('../../presets/writing.patch.yml', import.meta.url), 'utf8'),
    { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] },
  )[0].insert[0].config.plugins.find(row => row.id === 'persona').config },
  ...(process.argv[4] === 'worker-policy' ? [
    { id: 'subagents', name: '@deepseek-ai/dsh-subagent' },
    { id: 'spawn', name: '@deepseek-ai/dsh-subagent-spawn-in-process' },
    { id: 'session-query', name: '@deepseek-ai/dsh-session-query' },
    { id: 'subagent-tool', name: '@deepseek-ai/dsh-tool-subagent', config: {
      provider: 'spawn', toolName: 'subagent', allowedAgentPresets: ['standard'],
    } },
  ] : []),
  { id: 'llm', name: '@deepseek-ai/dsh-llm' },
  { id: 'session', name: '@deepseek-ai/dsh-session-store' },
  { id: 'session-data-persisted', name: '@deepseek-ai/dsh-session-data-persisted' },
  { id: 'agent', name: '@deepseek-ai/dsh-agent' },
  { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
  { id: 'tools', name: '@deepseek-ai/dsh-tools' },
  { id: 'native-tools', name: '@deepseek-ai/dsh-tool-registry-native' },
  { id: 'skills', name: '@deepseek-ai/dsh-skill' },
  { id: 'session-projection', name: '@deepseek-ai/dsh-session-projection' },
  { id: 'agent-loop', name: '@deepseek-ai/dsh-agent-loop' },
  { id: 'approval', name: '@deepseek-ai/dsh-user-approval', config: { policy: 'ask' } },
  { id: 'user-questions', name: '@deepseek-ai/dsh-user-questions' },
  { id: 'fs', name: '@deepseek-ai/dsh-fs-local', config: { cwd: workspace } },
  ...(['worker-policy', 'draft-length', 'ptc-native-write'].includes(process.argv[4]) ? [
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'read-only', workspaceRoot: workspace } },
    { id: 'session-environment', name: '@deepseek-ai/dsh-session-environment' },
    { id: 'ptc-runtime', name: '@deepseek-ai/dsh-ptc-runtime-node' },
  ] : [
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace } },
    { id: 'session-environment', name: '@deepseek-ai/dsh-session-environment' },
  ]),
  { id: 'working-directory', name: '@deepseek-ai/dsh-working-directory', config: { defaultDirectory: workspace } },
  { id: 'working-directory-context', name: '@deepseek-ai/dsh-working-directory-context' },
  { id: 'fs-observation-policy', name: '@deepseek-ai/dsh-fs-observation-policy' },
  { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
  { id: 'storage', name: '@deepseek-ai/dsh-storage' },
  { id: 'storage-json', name: '@deepseek-ai/dsh-storage-json', config: { root: path.join(root, 'storage') } },
  { id: 'storage-domain', name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'json' } },
  { id: 'persistence', name: '@deepseek-ai/dsh-session-persistence-jsonl', config: { root: path.join(root, 'sessions'), compression: 'none' } },
  { id: 'workspace', name: '@deepseek-ai/dsh-workspace' },
  { id: 'config-editor', name: '@deepseek-ai/dsh-config-editor' },
  { id: 'settings', name: '@deepseek-ai/dsh-settings' },
  { id: 'credentials', name: '@deepseek-ai/dsh-credentials-local', config: { path: path.join(root, 'credentials.yaml'), watch: false } },
  { id: 'webnovel-embeddings', name: pathToFileURL(path.join(root, 'embedding-provider.mjs')).href },
  { id: 'webnovel-scenes', name: pathToFileURL(path.join(root, 'scenes.mjs')).href },
  { id: 'webnovel-reranking', name: pathToFileURL(path.join(root, 'reranking.mjs')).href },
  { id: 'webnovel', name: bundleUrl },
  { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: 'scriptor' } },
  { id: 'preset-scriptor', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'scriptor', name: '写作模式', plugins: [
    { id: 'scriptor-agent', name: new URL('./preset.mjs', bundleUrl).href, isolate: { webnovelWriting: true } },
  ] } },
  { id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: [] } },
]
const configuredProfile = host === undefined ? profile : profile.map(row => row.name.startsWith('@deepseek-ai/')
  ? { ...row, name: pathToFileURL(host.entry(row.name)).href }
  : row)
const settingsProfile = createSettingsProfile(root, configuredProfile, appBoot)
const book = path.join(workspace, '测试书')
fs.mkdirSync(path.join(book, '作品契约'), { recursive: true })
fs.writeFileSync(path.join(book, '作品契约', '契约.md'), '---\n书id: loader-book\n---\n\n# 测试书\n')
const chapter = path.join(book, '定稿', '卷01', '0001-开篇.md')
fs.mkdirSync(path.dirname(chapter), { recursive: true })
fs.writeFileSync(chapter, '---\n身份:\n  卷: 1\n  章: 1\n  章名: 开篇\n角色: 已定稿\n版本: 1\n---\n\n原定稿正文。\n')
fs.writeFileSync(path.join(book, '.gitignore'), '草稿区/\n.webnovel/\n')
const git = (...args) => execFileSync('git', args, { cwd: book, encoding: 'utf8', windowsHide: true })
git('init', '--quiet')
git('config', 'user.name', 'Loader Test')
git('config', 'user.email', 'loader-test@example.invalid')
git('config', 'commit.gpgsign', 'false')
git('config', 'core.autocrlf', 'false')
git('add', '.')
git('commit', '--quiet', '-m', 'ch: fixture')

const ctx = await settingsProfile.start('webnovel-loader-test')
const service = name => ctx.get(name)
const schemas = agent => service('tools').getAll(agent).map(tool => tool.name).filter(name => name.startsWith('novel_')).sort()
let sequence = 0
const execute = async (agent, name, args, signal = new AbortController().signal) => {
  const batch = await service('tools').execute({ agent, signal,
    calls: [{ type: 'tool-call', name, arguments: JSON.stringify(args), id: `loader-call-${++sequence}` }],
  })
  assert.equal(batch.results.length, 1)
  return batch.results[0].result
}
const events = agent => Array.from({ length: agent.session.seq }, (_, index) => agent.session.eventAt(index))
const entry = id => [...service('loader').entries()].find(item => item.options.id === id)
const presentation = async agent => {
  const assembled = await service('systemPrompt').assemble({ agent, scope: agent })
  return {
    persona: assembled.sections.filter(section => section.name === 'deployment:persona-prefix'),
    status: assembled.contexts.filter(context => context.name === 'webnovel.status'),
    worker: assembled.sections.filter(section => section.name === 'webnovel.worker-policy'),
  }
}
const toggle = async (id, disabled) => {
  await entry(id).update({ disabled }, false, true)
  await service('loader').await()
}
let turn = 0
const withTurn = async (agent, action) => {
  const number = ++turn
  agent.session.append('turn/start', { turn: number })
  try { return await action() }
  finally { agent.session.append('turn/end', { turn: number, reason: { kind: 'completed' } }) }
}
const retconArgs = { bookId: 'loader-book', 卷: 1, 章: 1, 章名: '开篇', 更正后正文: '取消后不得出现的正文。', 摘要: 'Loader cancellation probe' }
const pendingChapter = { 卷: 1, 章: 2, 章名: '待审续章' }

try {
  if (process.argv[4] === 'save-loop') {
    await checkSaveLoop({ root, book, workspace, ctx, service, git, check, report, host })
  } else if (process.argv[4] === 'draft-length') {
    await checkDraftLength({ root, book, workspace, ctx, service, check, report, host, execute, toggle, settingsProfile })
  } else if (process.argv[4] === 'worker-policy') {
    await checkWorkerPolicy({ root, book, workspace, ctx, service, check, report, host, execute, toggle, settingsProfile, toolCatalog })
  } else if (process.argv[4] === 'book-upgrade') {
    await checkMaintenanceUpgrade({ workspace, ctx, service, execute, withTurn, check, report })
  } else if (process.argv[4] === 'ptc-native-write') {
    await checkPtcNativeWrites({ root, book, workspace, ctx, service, git, check, report, host, toggle })
  } else {
  await check('真实 Loader 与基线版本', async () => {
    for (const row of profile.filter(row => row.name.startsWith('@deepseek-ai/dsh-'))) {
      const metadata = host === undefined ? require(`${row.name}/package.json`) : host.get(row.name).metadata
      report.versions[metadata.name] = metadata.version
      assert.equal(metadata.version, expectedVersion)
    }
    assert.equal(entry('webnovel').options.name, bundleUrl)
    for (const name of ['agents', 'agentLoop', 'sessions', 'sessionProjections', 'userQuestions', 'approval', 'workspaceRegistry']) assert.ok(service(name), name)
    await service('workspaceRegistry').create(workspace)
  })

  const main = (await createPresetAgent(service('agents'), { sessionId: 'loader-main', meta: { cwd: workspace } })).agent
  const child = (await createPresetAgent(main.ctx.get('agents'), {
    parentAgent: main, sessionId: 'loader-child', meta: { cwd: workspace, origin: 'subagent', parentSession: main.id, delegationDepth: 1 },
  })).agent
  report.identities = { main: main.id, child: child.id, sessionFormat: main.session.header.version, runtimeRoots: mainAgents(service('agents')).map(agent => agent.id) }

  await check('写作模式与普通模式并存且普通文件遵循宿主路径', async () => {
    const ordinaryCwd = path.join(root, 'ordinary-workspace')
    fs.mkdirSync(ordinaryCwd)
    const ordinary = await createPresetAgent(service('agents'), { sessionId: 'ordinary-main', meta: { cwd: ordinaryCwd } }, 'standard')
    const delegated = await createPresetAgent(ordinary.agent.ctx.get('agents'), { parentAgent: ordinary.agent, sessionId: 'ordinary-child', meta: { cwd: ordinaryCwd } })
    let approvals = 0
    const off = ctx.on('approval/request', async () => { approvals++; return 'rejected' })
    try {
      assert.deepEqual(schemas(ordinary.agent), [])
      assert.deepEqual(schemas(delegated.agent), [])
      const ordinaryPrompt = await presentation(ordinary.agent)
      assert.equal(ordinaryPrompt.persona.some(section => section.text.includes('写作工作台')), false)
      assert.deepEqual(ordinaryPrompt.status, [])
      assert.equal((await service('skills').list({ cwd: ordinaryCwd, scope: ordinary.agent })).filter(skill => skill.name.startsWith('novel-')).length, 0)
      assert.equal(service('approval').overrideOf(delegated.agent.session), undefined)
      const written = await execute(ordinary.agent, 'write', { file_path: 'relative.md', content: 'ordinary' })
      assert.equal(written.isError, false, JSON.stringify(written))
      assert.equal(fs.readFileSync(path.join(ordinaryCwd, 'relative.md'), 'utf8'), 'ordinary')
      assert.equal(fs.existsSync(path.join(workspace, 'relative.md')), false)
      assert.equal(approvals, 0)
      // 先预读定稿绕过宿主 createIfAbsent 未观察拒写，确保 write 与 apply_patch 均真正命中我方定稿区只读门禁
      const readChapter = await execute(ordinary.agent, 'read', { file_path: chapter })
      assert.equal(readChapter.isError, false, JSON.stringify(readChapter))
      const denied = await execute(ordinary.agent, 'write', { file_path: chapter, content: 'cannot overwrite a book' })
      assert.equal(denied.isError, true, JSON.stringify(denied))
      assert.match(JSON.stringify(denied), /定稿区只读/)
      assert.ok(fs.readFileSync(chapter, 'utf8').includes('原定稿正文'))
      // 标准模式默认启用 apply_patch：普通文件正常放行，受管定稿与移入定稿均被门禁拒绝
      const patchOrdinary = await execute(ordinary.agent, 'apply_patch', {
        input: '*** Begin Patch\n*** Add File: patched-ordinary.md\n+ordinary patch ok\n*** End Patch',
      })
      assert.equal(patchOrdinary.isError, false, JSON.stringify(patchOrdinary))
      assert.equal(fs.readFileSync(path.join(ordinaryCwd, 'patched-ordinary.md'), 'utf8'), 'ordinary patch ok\n')
      const patchBook = await execute(ordinary.agent, 'apply_patch', {
        input: `*** Begin Patch\n*** Update File: ${chapter}\n@@\n-原定稿正文。\n+被补丁篡改。\n*** End Patch`,
      })
      assert.equal(patchBook.isError, true, JSON.stringify(patchBook))
      assert.match(JSON.stringify(patchBook), /定稿区只读/)
      assert.ok(fs.readFileSync(chapter, 'utf8').includes('原定稿正文'))
      const patchMoveIntoBook = await execute(ordinary.agent, 'apply_patch', {
        input: `*** Begin Patch\n*** Update File: patched-ordinary.md\n*** Move to: ${chapter}\n@@\n-ordinary patch ok\n+moved into final\n*** End Patch`,
      })
      assert.equal(patchMoveIntoBook.isError, true, JSON.stringify(patchMoveIntoBook))
      assert.match(JSON.stringify(patchMoveIntoBook), /定稿区只读/)
      assert.ok(fs.readFileSync(chapter, 'utf8').includes('原定稿正文'))
      assert.equal(schemas(main).length, toolCatalog.business.length)
      report.writingMode = { separateTools: true, separateContext: true, separateSkills: true, ordinaryRelativePath: true, bookStillProtected: true, applyPatchProtected: true }
    } finally { off(); await delegated.dispose(); await ordinary.dispose() }
  })

  await check('主 Agent 工具与全局隔离', async () => {
    assert.equal(main.session.header.version, host === undefined ? baseline.registry.sessionFormat : baseline.source.sessionFormat)
    assert.equal(schemas(main).length, toolCatalog.business.length)
    assert.deepEqual(schemas(undefined), [])
    const result = await execute(main, 'novel_select_book', { bookId: 'loader-book' })
    assert.equal(result.value.ok, true, JSON.stringify(result))
    assert.match(result.value.message, /【当前书】/)
    assert.equal(typeof result.value.近况, 'string')
    assert.ok(result.value.近况.length > 0)
  })
  await check('当前目录变更与恢复不改变书仓保护或同级目录', async () => {
    const directories = service('workingDirectory')
    const original = main.session.header.cwd
    const before = fs.readFileSync(chapter, 'utf8')
    const ephemeral = path.join(workspace, 'temporary-cwd')
    fs.mkdirSync(ephemeral)
    try {
      await directories.set(main, book)
      assert.equal(main.session.header.cwd, original)
      assert.equal(directories.get(child.session), original)
      const relative = path.relative(book, chapter)
      assert.equal((await execute(main, 'read', { file_path: relative })).isError, false)
      const denied = await execute(main, 'write', { file_path: relative, content: '不能按旧目录判断后覆盖定稿' })
      assert.equal(denied.isError, true)
      assert.equal(fs.readFileSync(chapter, 'utf8'), before)
      assert.equal((await execute(main, 'novel_select_book', { bookId: 'loader-book' })).value.ok, false)
      const linkedShelf = path.join(root, 'linked-shelf')
      const linkedBook = path.join(linkedShelf, '测试书')
      fs.mkdirSync(linkedShelf)
      git('worktree', 'add', '--detach', linkedBook, 'HEAD')
      try {
        await directories.set(main, linkedShelf)
        const { bookRootOfBookIdFor } = await import(bundleUrl)
        assert.equal(fs.realpathSync(bookRootOfBookIdFor('loader-book', main)), fs.realpathSync(linkedBook))
        assert.equal((await execute(main, 'novel_select_book', { bookId: 'loader-book' })).value.ok, true)
        await directories.set(main, original)
        assert.equal(fs.realpathSync(bookRootOfBookIdFor('loader-book', main)), fs.realpathSync(book))
      } finally { git('worktree', 'remove', linkedBook) }
      await directories.set(main, ephemeral)
      const saved = await execute(main, 'write', { file_path: 'relative.txt', content: 'current directory' })
      assert.equal(saved.isError, false, JSON.stringify(saved))
      assert.equal(fs.readFileSync(path.join(ephemeral, 'relative.txt'), 'utf8'), 'current directory')
      assert.equal(fs.existsSync(path.join(workspace, 'relative.txt')), false)
      fs.unlinkSync(path.join(ephemeral, 'relative.txt'))
      fs.rmdirSync(ephemeral)
      assert.equal(await directories.ensure(main), original)
      assert.equal(directories.get(child.session), original)
      report.workingDirectory = { relativeTargetProtected: true, originalProjectRetained: true, siblingUnchanged: true, removedDirectoryRecovered: true }
    } finally { await directories.set(main, original) }
  })
  await check('子 Agent 工具拒绝且保留宿主审批策略', async () => {
    assert.deepEqual(schemas(child), [])
    const result = await execute(child, 'novel_select_book', { bookId: 'loader-book' })
    assert.equal(result.isError, true)
    assert.match(JSON.stringify(result), /UNKNOWN_TOOL/)
    const editor = await execute(child, 'novel_editor_suggest', { requestId: 'abcdef', kind: 'none' })
    assert.equal(editor.isError, true)
    assert.match(JSON.stringify(editor), /UNKNOWN_TOOL/)
    assert.equal(service('approval').overrideOf(child.session), undefined)
  })
  await check('真实问答拒绝受委派调用', async () => {
    await assert.rejects(service('userQuestions').ask({ agent: child, questions: [{ id: 'test', question: '继续？' }] }), { code: 'DELEGATED_CALLER' })
  })
  await check('作者裁决与本次调用绑定', async () => {
    const core = await import(pathToFileURL(path.join(root, 'native-write-core.mjs')).href)
    core.settlementPack(book, 'loader-book', pendingChapter)
    let seen
    const off = ctx.on('user-questions/request', async request => {
      seen = request
      return { answers: request.questions.map(question => ({ id: question.id, selected: ['退回'] })) }
    })
    try {
      const result = await execute(main, 'novel_settle_chapter', { bookId: 'loader-book', ...pendingChapter, summary: '测试' })
      assert.match(JSON.stringify(result), /未获作者批准/)
      assert.equal(seen.agent, main)
      assert.ok(seen.signal instanceof AbortSignal)
    } finally { off() }
  })
  await check('随包技能发现、资源、覆盖优先级与卸载重载', async () => {
    const skills = () => service('skills').list({ cwd: workspace, scope: main })
    const names = (await skills()).map(skill => skill.name).sort()
    assert.equal(names.length, 12)
    assert.ok(names.includes('novel-maintenance'))
    for (const name of names) {
      const skill = await service('skills').get(name, { cwd: workspace, scope: main })
      assert.equal(skill.provider, 'webnovel-bundled')
      assert.ok(skill.content.length > 100)
      assert.ok(skill.resourceBase.path.startsWith(path.join(root, 'skills')))
    }
    const local = path.join(workspace, '.agents', 'skills', names[0])
    fs.mkdirSync(local, { recursive: true })
    fs.writeFileSync(path.join(local, 'SKILL.md'), `---\nname: ${names[0]}\ndescription: 本地覆盖验收\n---\n本地技能覆盖。\n`)
    let project
    for (let attempt = 0; attempt < 25; attempt += 1) {
      project = await service('skills').get(names[0], { cwd: workspace, scope: main })
      if (project?.content.includes('本地技能覆盖。')) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.equal(project.provider, 'webnovel-bundled')
    assert.ok(project.content.includes('本地技能覆盖。'), project.content.slice(0, 180))
    fs.unlinkSync(path.join(local, 'SKILL.md'))
    await toggle('webnovel', true)
    assert.equal((await skills()).length, 0)
    await toggle('webnovel', false)
    assert.deepEqual((await skills()).map(skill => skill.name).sort(), names)
    await toggle('skills', true)
    await toggle('skills', false)
    assert.deepEqual((await skills()).map(skill => skill.name).sort(), names)
  })
  await check('Loader 卸载重载等价', async () => {
    const before = schemas(main)
    const prompt = await presentation(main)
    const hostPrompt = await presentation(undefined)
    assert.equal(prompt.persona.length, 1)
    assert.equal(prompt.status.length, 1)
    const row = entry('webnovel')
    await row.update({ disabled: true }, false, true)
    await service('loader').await()
    let absentTools
    let absentPrompt
    try {
      absentTools = schemas(main)
      absentPrompt = await presentation(main)
    } finally {
      await row.update({ disabled: false }, false, true)
      await service('loader').await()
    }
    assert.deepEqual(absentTools, [])
    assert.deepEqual(absentPrompt, hostPrompt)
    assert.deepEqual(schemas(main), before)
    assert.deepEqual(schemas(child), [])
    assert.deepEqual(await presentation(main), prompt)
  })
  await check('当前宿主的主控与委派身份边界', async () => {
    const unmarked = await createPresetAgent(main.ctx.get('agents'), { parentAgent: main, sessionId: 'loader-unmarked-child', meta: { cwd: workspace } })
    const restoredRoot = await createPresetAgent(service('agents'), { sessionId: 'loader-lineage-root', meta: { cwd: workspace, origin: 'subagent', parentSession: main.id } })
    const ordinaryFork = await createPresetAgent(service('agents'), { sessionId: 'loader-ordinary-fork', meta: { cwd: workspace, parentSession: main.id } })
    try {
      assert.ok(!mainAgents(service('agents')).includes(unmarked.agent))
      assert.equal(mainAgents(service('agents')).includes(restoredRoot.agent), false)
      assert.deepEqual(schemas(unmarked.agent), [])
      assert.equal(schemas(restoredRoot.agent).length, 0)
      assert.equal(schemas(ordinaryFork.agent).length, toolCatalog.business.length)
      assert.equal(service('approval').overrideOf(unmarked.agent.session), undefined)
      assert.equal((await presentation(unmarked.agent)).worker.length, 0)
      assert.equal((await presentation(restoredRoot.agent)).worker.length, 0)
      assert.notEqual(service('approval').overrideOf(restoredRoot.agent.session), 'never')
    } finally {
      await unmarked.dispose()
      await restoredRoot.dispose()
      await ordinaryFork.dispose()
    }
  })
  await check('同一会话恢复后重新装机', async () => {
    const registry = service('agents')
    const previous = await createPresetAgent(registry, { sessionId: 'loader-resume', meta: { cwd: workspace } })
    assert.equal(registry.get('loader-resume'), previous.agent)
    assert.equal(schemas(previous.agent).length, toolCatalog.business.length)
    await service('sessionPersistence').flush()
    await previous.dispose()
    assert.equal(registry.get('loader-resume'), undefined)
    const resumed = await resumePresetAgent(registry, { resumeSessionId: 'loader-resume' })
    try {
      assert.equal(registry.get('loader-resume'), resumed.agent)
      assert.equal(schemas(resumed.agent).length, toolCatalog.business.length)
      assert.match((await presentation(resumed.agent)).status[0].text, /【工作区总览】/)
    }
    finally { await resumed.dispose() }
  })
  await check('问答依赖卸载与重载', async () => {
    await toggle('user-questions', true)
    const whileMissing = schemas(main)
    await toggle('user-questions', false)
    assert.deepEqual(whileMissing, [])
    assert.equal(schemas(main).length, toolCatalog.business.length)
    assert.deepEqual(schemas(child), [])
  })
  await check('审批依赖重启不改写会话策略', async () => {
    await toggle('approval', true)
    const late = await createPresetAgent(main.ctx.get('agents'), { parentAgent: main, sessionId: 'loader-late-child', meta: { cwd: workspace, origin: 'subagent' } })
    await toggle('approval', false)
    let asked = 0
    const off = ctx.on('approval/request', async () => { asked++; return 'allowed-once' })
    try {
      const outcome = await withTurn(late.agent, () => service('approval').request({ agent: late.agent, toolName: 'write' }))
      assert.equal(outcome, 'allowed-once')
      assert.equal(asked, 1)
      assert.equal(service('approval').overrideOf(late.agent.session), undefined)
    } finally { off(); await late.dispose() }
  })
  await check('真实文件工具动作授权与审计', async () => {
    const destination = path.join(root, 'outside-approved.md')
    const ask = main.ctx.on('tools/pre-execute', (exec, next) => exec.name === 'write' && exec.arguments.file_path === destination
      ? { kind: 'ask', reason: 'Host fixture requires approval for this operation' } : next())
    let asked = 0
    const off = ctx.on('approval/request', async request => {
      asked++
      assert.equal(request.agent, main)
      return 'allowed-once'
    })
    try {
      const result = await withTurn(main, () => execute(main, 'write', { file_path: destination, content: 'approved once' }))
      assert.equal(result.isError, false, JSON.stringify(result))
      assert.equal(fs.readFileSync(destination, 'utf8'), 'approved once')
      assert.equal(asked, 1)
      const audit = events(main).filter(event => event.type === 'approval/asked' || event.type === 'approval/decided').slice(-2)
      assert.equal(audit[0].data.toolName, 'write')
      assert.equal(audit[1].data.outcome, 'allowed-once')
      assert.equal(audit[0].data.id, audit[1].data.id)
      const before = fs.readFileSync(chapter, 'utf8')
      const denied = await execute(main, 'write', { file_path: chapter, content: 'forbidden' })
      assert.equal(denied.isError, true)
      assert.equal(fs.readFileSync(chapter, 'utf8'), before)
    } finally { off(); ask() }
  })
  await check('文件动作预取消与等待中取消', async () => {
    const destination = path.join(root, 'outside-cancelled.md')
    const ask = main.ctx.on('tools/pre-execute', (exec, next) => exec.name === 'write' && exec.arguments.file_path === destination
      ? { kind: 'ask', reason: 'Host fixture requires approval for this operation' } : next())
    let called = 0
    let entered
    let answer
    const waiting = new Promise(resolve => { entered = resolve })
    const off = ctx.on('approval/request', async () => {
      called++
      entered()
      return await new Promise(resolve => { answer = resolve })
    })
    try {
      const cancelled = new AbortController()
      cancelled.abort()
      await withTurn(main, () => execute(main, 'write', { file_path: destination, content: 'cancelled' }, cancelled.signal))
      assert.equal(called, 0)
      assert.equal(fs.existsSync(destination), false)
      const controller = new AbortController()
      const pending = withTurn(main, () => execute(main, 'write', { file_path: destination, content: 'cancelled' }, controller.signal))
      await waiting
      controller.abort()
      answer('allowed-once')
      const result = await pending
      assert.equal(result.isError, true)
      assert.equal(fs.existsSync(destination), false)
      assert.equal(events(main).filter(event => event.type === 'approval/decided').at(-1).data.outcome, 'cancelled')
    } finally { off(); ask() }
  })
  await check('作者裁决预取消与迟到批准', async () => {
    const before = fs.readFileSync(chapter, 'utf8')
    const head = git('rev-parse', 'HEAD')
    let called = 0
    let entered
    let answer
    const waiting = new Promise(resolve => { entered = resolve })
    const off = ctx.on('user-questions/request', async request => {
      called++
      entered()
      await new Promise(resolve => { answer = resolve })
      return { answers: request.questions.map(question => ({ id: question.id, selected: ['批准'] })) }
    })
    try {
      const cancelled = new AbortController()
      cancelled.abort()
      await execute(main, 'novel_apply_retcon', retconArgs, cancelled.signal)
      assert.equal(called, 0)
      assert.equal(fs.readFileSync(chapter, 'utf8'), before)
      const controller = new AbortController()
      const pending = execute(main, 'novel_apply_retcon', retconArgs, controller.signal)
      await waiting
      controller.abort()
      answer()
      await pending
      assert.equal(fs.readFileSync(chapter, 'utf8'), before)
      assert.equal(git('rev-parse', 'HEAD'), head)
    } finally { off() }
  })
  await check('工作区注册、多目录环境、别名与非法 cwd', async () => {
    const registry = service('workspaceRegistry')
    const registered = await registry.resolveByPath(workspace)
    assert.ok(registered)
    assert.equal(registered.path, undefined)
    assert.equal(typeof registered.defaultEnvironmentId, 'string')
    assert.equal(fs.realpathSync.native(registry.environments.mainDirectory(registered.defaultEnvironmentId)), fs.realpathSync.native(workspace))
    await registered.attachSession(main.id)
    const extraDir = path.join(root, 'workspace-extra-folder')
    const nestedDir = path.join(workspace, 'nested-extra-folder')
    const extraControl = path.join(extraDir, '普通笔记.md')
    const extraNewRef = path.join(extraDir, '书房', '参考书', '新样本.md')
    const extraExistingRef = path.join(extraDir, '书房', '参考书', '受保护样本.md')
    const extraPrivate = path.join(extraDir, '书房', '参考书', 'ref-1', '.analysis', 'manifest.json')
    const nestedNewRef = path.join(nestedDir, '书房', '参考书', '嵌套样本.md')
    fs.mkdirSync(path.dirname(extraPrivate), { recursive: true })
    fs.mkdirSync(path.dirname(nestedNewRef), { recursive: true })
    fs.writeFileSync(extraExistingRef, '原参考书内容', 'utf8')
    fs.writeFileSync(extraPrivate, '{"secret":"private"}', 'utf8')
    await registry.environments.setResources(registered.defaultEnvironmentId, [
      { kind: 'dir', path: workspace },
      { kind: 'dir', path: extraDir },
      { kind: 'dir', path: nestedDir },
    ])
    const resultText = res => JSON.stringify(res)
    try {
      // 经真实 DSH 0.4 session-environment 触发 step=1，将附加目录注册到当前轮 sandboxPolicy
      await ctx.waterfall('agent/pre-step', { agent: main, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'continue', messages: [] }))
      const policyStep1 = service('sandboxPolicy').resolve({ session: main.session })
      assert.ok(policyStep1.additionalWritableRoots?.some(dir => fs.realpathSync.native(dir) === fs.realpathSync.native(extraDir)))

      // 对照：附加目录内的普通文件写入必须成功（证明不是宿主沙箱或 observation policy 拒写）
      const allowedControl = await execute(main, 'write', { file_path: extraControl, content: '附加目录普通笔记' })
      assert.equal(allowedControl.isError, false, resultText(allowedControl))
      assert.equal(fs.readFileSync(extraControl, 'utf8'), '附加目录普通笔记')

      // 全新参考书文件写操作必须命中我方文件门禁原因
      const deniedNew = await execute(main, 'write', { file_path: extraNewRef, content: '不得新建附加目录参考书' })
      assert.equal(deniedNew.isError, true)
      assert.match(resultText(deniedNew), /参考库由拆书工具维护/)
      assert.equal(fs.existsSync(extraNewRef), false)

      // 既有参考书文件先读后写（绕过宿主未读拒写）仍必须命中我方文件门禁原因
      const readExisting = await execute(main, 'read', { file_path: extraExistingRef })
      assert.equal(readExisting.isError, false, resultText(readExisting))
      const deniedExisting = await execute(main, 'write', { file_path: extraExistingRef, content: '不得覆盖附加目录参考书' })
      assert.equal(deniedExisting.isError, true)
      assert.match(resultText(deniedExisting), /参考库由拆书工具维护/)
      assert.equal(fs.readFileSync(extraExistingRef, 'utf8'), '原参考书内容')

      // 附加目录参考库私有 .analysis 状态文件连 read 也必须被我方门禁拒绝
      const deniedPrivate = await execute(main, 'read', { file_path: extraPrivate })
      assert.equal(deniedPrivate.isError, true)
      assert.match(resultText(deniedPrivate), /受管原文与机器状态仅供参考工具读取/)

      // 轮内移除附加目录和嵌套目录（DSH session-environment 在当前轮 step=2 仍保留授权）
      await registry.environments.setResources(registered.defaultEnvironmentId, [{ kind: 'dir', path: workspace }])
      await ctx.waterfall('agent/pre-step', { agent: main, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'continue', messages: [] }))
      const policyStep2 = service('sandboxPolicy').resolve({ session: main.session })
      assert.ok(policyStep2.additionalWritableRoots?.some(dir => fs.realpathSync.native(dir) === fs.realpathSync.native(extraDir)))

      const deniedPrivateMidTurn = await execute(main, 'read', { file_path: extraPrivate })
      assert.equal(deniedPrivateMidTurn.isError, true)
      assert.match(resultText(deniedPrivateMidTurn), /受管原文与机器状态仅供参考工具读取/)

      const deniedNewMidTurn = await execute(main, 'write', { file_path: extraNewRef, content: '轮内移除后仍不得写入' })
      assert.equal(deniedNewMidTurn.isError, true)
      assert.match(resultText(deniedNewMidTurn), /参考库由拆书工具维护/)
      assert.equal(fs.existsSync(extraNewRef), false)

      const deniedNestedMidTurn = await execute(main, 'write', { file_path: nestedNewRef, content: '嵌套目录轮内移除后仍不得写入' })
      assert.equal(deniedNestedMidTurn.isError, true)
      assert.match(resultText(deniedNestedMidTurn), /参考库由拆书工具维护/)
      assert.equal(fs.existsSync(nestedNewRef), false)
    } finally {
      await registry.environments.setResources(registered.defaultEnvironmentId, [{ kind: 'dir', path: workspace }])
      // 进入下一轮清理 session-environment 的当前轮授权，不污染后续检查
      await ctx.waterfall('agent/pre-step', { agent: main, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'continue', messages: [] }))
      fs.rmSync(nestedDir, { recursive: true, force: true })
    }
    const alias = path.join(root, 'workspace-alias')
    fs.symlinkSync(workspace, alias, 'junction')
    try {
      assert.equal((await registry.resolveByPath(alias)).id, registered.id)
      const agent = await createPresetAgent(service('agents'), { sessionId: 'loader-alias', meta: { cwd: alias } })
      try {
        const result = await execute(agent.agent, 'novel_select_book', { bookId: 'loader-book' })
        assert.equal(result.value.ok, true, JSON.stringify(result))
      } finally { await agent.dispose() }
    } finally { fs.unlinkSync(alias) }
    await assert.rejects(createPresetAgent(service('agents'), { sessionId: 'loader-relative', meta: { cwd: 'relative/path' } }))
    const unowned = path.join(root, 'unowned')
    fs.mkdirSync(unowned)
    assert.equal(await registry.resolveByPath(unowned), undefined)
    await assert.rejects(registry.resolveByPath(path.join(root, 'missing')))
  })
  await check('裁决服务失败不写真源', async () => {
    for (const [name, args] of [
      ['novel_apply_retcon', retconArgs],
      ['novel_settle_chapter', { bookId: 'loader-book', ...pendingChapter, summary: 'no provider' }],
    ]) {
      const before = fs.readFileSync(chapter, 'utf8')
      const result = await execute(main, name, args)
      assert.equal(result.isError, true)
      assert.match(JSON.stringify(result), /NO_PROVIDER/)
      assert.equal(fs.readFileSync(chapter, 'utf8'), before)
    }
  })
  await check('真实提案与补偿提交', async () => {
    const proposal = await execute(main, 'novel_record_proposal', {
      bookId: 'loader-book', 域: '吃书补偿', 类型: '事实更正', 内容: '更正开篇事实', 来源: 'Loader 验收', 影响分析: '已定稿命中：开篇；未定稿下游：无。',
    })
    assert.equal(proposal.value.ok, true)
    const decided = await execute(main, 'novel_resolve_proposal', { bookId: 'loader-book', 提案编号: proposal.value.编号, 决定: '通过', 裁决记录: '验收答复器批准本次测试更正' })
    assert.equal(decided.value.ok, true)
    let authorQuestions = 0
    let actionQuestions = 0
    const offAction = ctx.on('approval/request', async () => { actionQuestions++; return 'allowed-once' })
    const offAuthor = ctx.on('user-questions/request', async request => {
      authorQuestions++
      return { answers: request.questions.map(question => ({ id: question.id, selected: ['批准'] })) }
    })
    try {
      const result = await withTurn(main, () => execute(main, 'novel_apply_retcon', { ...retconArgs, 提案编号: proposal.value.编号, 更正后正文: '作者批准的更正正文。', 摘要: 'Loader 真实补偿验收' }))
      assert.equal(result.value.ok, true, JSON.stringify(result))
      assert.equal(authorQuestions, 1)
      assert.match(fs.readFileSync(chapter, 'utf8'), /作者批准的更正正文/)
      assert.match(git('log', '-1', '--format=%s'), /^retcon:/)
      assert.ok(fs.existsSync(path.join(book, result.value.补偿事件)))
      report.axes = { retconAuthorQuestions: authorQuestions, retconActionQuestions: actionQuestions }
    } finally { offAction(); offAuthor() }
  })
  await checkMaintenanceReadonly({ workspace, main, child, ctx, execute, check, report })
  await checkNativeWrites({ root, book, main, ctx, service, execute, git, check, report })
  await checkReliability({ root, book, main, ctx, service, execute, git, check, report, withTurn })
  await checkMemoryCatalog({ host, ctx, workspace, book, service, execute, check, report, withTurn })
  await checkMaterialSupplements({ root, workspace, main, execute, check, report, withTurn })
  await checkReferences({ workspace, main, service, execute, check, host })
  await checkMinimalExport({ root, workspace, check, report })
  // The next profile-wide switch also applies to earlier retcon/export
  // fixtures. Pause those existing books before checkSearch creates its two
  // target chapters; request counts remain exact for the selected input.
  report.searchIsolationPausedBooks = []
  for (const directory of fs.readdirSync(workspace, { withFileTypes: true })) {
    if (!directory.isDirectory()) continue
    const contract = path.join(workspace, directory.name, '作品契约/契约.md')
    if (!fs.existsSync(contract)) continue
    const header = fs.readFileSync(contract, 'utf8').match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/)?.[1]
    if (!header) continue
    const id = parse(header)?.['书id']
    if (typeof id !== 'string') continue
    const paused = await execute(main, 'novel_index_manage', { bookId: id, action: 'pause' })
    assert.equal(paused.value.ok, true, JSON.stringify(paused))
    assert.equal(paused.value.index.paused, true)
    report.searchIsolationPausedBooks.push(id)
  }
  await checkSearch({ root, workspace, main, child, ctx, service, execute, check, toggle, host })
  await check('工作区依赖重启交回旧根', async () => {
    const bundle = await import(bundleUrl)
    for (const name of ['workspace-next', 'workspace-final']) {
      const next = path.join(root, name)
      fs.mkdirSync(next)
      await service('workspaceRegistry').create(next)
      await toggle('workspace', true)
      await toggle('workspace', false)
      assert.equal(bundle.currentWorkspaceRoot(), fs.realpathSync.native(next))
    }
  })
  await check('写作能力停用与技能依赖中断期间即时撤销', async () => {
    // Inspect the exact capability owner; newer presets expose detached inventory only.
    const capability = service('agentPresets').serviceFor(main, 'webnovelWriting')
    const implementation = Object.getOwnPropertySymbols(ctx.reflect.store)
      .map(key => ctx.reflect.store[key]).find(item => item?.value === capability)
    const writingEntry = implementation?.fiber?.entry ?? implementation?.ctx?.fiber.entry
    assert.equal(writingEntry?.options.id, 'scriptor-agent')
    const tree = writingEntry.parent.tree
    const assertInactive = async () => {
      assert.equal(service('agentPresets').serviceFor(main, 'webnovelWriting'), undefined)
      assert.deepEqual(schemas(main), [])
      const prompt = await presentation(main)
      assert.equal(prompt.persona.some(section => section.text.includes('写作工作台')), false)
      assert.deepEqual(prompt.status, [])
      const rejected = await execute(main, 'novel_select_book', { bookId: 'loader-book' })
      assert.equal(rejected.isError, true)
      assert.match(JSON.stringify(rejected), /UNKNOWN_TOOL/)
      const before = fs.readFileSync(chapter, 'utf8')
      assert.equal((await execute(main, 'write', { file_path: chapter, content: '不能绕过保护' })).isError, true)
      assert.equal(fs.readFileSync(chapter, 'utf8'), before)
    }
    try {
      await writingEntry.update({ disabled: true }, false, true)
      await tree.await()
      await assertInactive()
    } finally {
      await writingEntry.update({ disabled: false }, false, true)
      await tree.await()
    }
    assert.equal(schemas(main).length, toolCatalog.business.length)
    try { await toggle('skills', true); await assertInactive() }
    finally { await toggle('skills', false) }
    assert.equal(schemas(main).length, toolCatalog.business.length)
  })
  await check('空白切换与同名预设代际保持隔离', async () => {
    const blank = await createPresetAgent(service('agents'), { sessionId: 'preset-switch', meta: { cwd: workspace } }, 'standard')
    const presets = service('agentPresets')
    const declaration = entry('preset-scriptor')
    const original = structuredClone(declaration.options.config)
    let newer
    try {
      assert.deepEqual(schemas(blank.agent), [])
      await presets.select(blank.agent, 'scriptor')
      assert.equal(schemas(blank.agent).length, toolCatalog.business.length)
      await presets.select(blank.agent, 'standard')
      assert.deepEqual(schemas(blank.agent), [])
      assert.equal((await presentation(blank.agent)).status.length, 0)
      const originalCapability = presets.serviceFor(main, 'webnovelWriting')
      await declaration.update({ config: { ...original, description: '同 ID 的新代际' } }, false, true)
      await service('loader').await()
      newer = await createPresetAgent(service('agents'), { sessionId: 'preset-new-revision', meta: { cwd: workspace } })
      assert.notEqual(presets.serviceFor(newer.agent, 'webnovelWriting'), originalCapability)
      assert.equal(presets.serviceFor(main, 'webnovelWriting'), originalCapability)
      assert.equal(schemas(main).length, toolCatalog.business.length)
      assert.equal(schemas(newer.agent).length, toolCatalog.business.length)
      assert.deepEqual(schemas(blank.agent), [])
    } finally {
      await newer?.dispose()
      await declaration.update({ config: original }, false, true)
      await service('loader').await()
      await blank.dispose()
    }
    assert.equal(schemas(main).length, toolCatalog.business.length)
  })
  await check('原生文件工具对子 Agent 的边界', async () => {
    const denied = await execute(child, 'write', { file_path: chapter, content: '不应覆盖定稿' })
    assert.equal(denied.isError, true)
    const outside = path.join(root, 'child-outside.md')
    const ordinary = await withTurn(child, () => execute(child, 'write', { file_path: outside, content: '普通文件由宿主管理' }))
    assert.equal(ordinary.isError, false)
    assert.equal(fs.readFileSync(outside, 'utf8'), '普通文件由宿主管理')
    const read = await execute(child, 'read', { file_path: chapter })
    assert.equal(read.isError, false, JSON.stringify(read))
    report.nativeFileBoundary = { sourceWriteDenied: true, ordinaryFileDelegated: true, sourceReadStillVisible: true, sandboxBackend: 'fs-local (no OS sandbox)' }
  })
  await check('工具服务重启后重新装机', async () => {
    await toggle('tools', true)
    assert.equal(service('agents').list().length, 0)
    await toggle('tools', false)
    const fresh = await createPresetAgent(service('agents'), { sessionId: 'loader-after-tools', meta: { cwd: workspace } })
    const delegated = await createPresetAgent(fresh.agent.ctx.get('agents'), { parentAgent: fresh.agent, sessionId: 'loader-after-tools-child', meta: { cwd: workspace, origin: 'subagent' } })
    try {
      assert.equal(schemas(fresh.agent).length, toolCatalog.business.length)
      assert.deepEqual(schemas(delegated.agent), [])
      assert.equal((await presentation(fresh.agent)).status.length, 1)
      assert.equal((await execute(fresh.agent, 'novel_select_book', { bookId: 'loader-book' })).value.ok, true)
    } finally { await delegated.dispose(); await fresh.dispose() }
  })
  await check('原生对话恢复后继续', async () => {
    const { LlmAdapter, createUserMessage } = await import(host === undefined
      ? '@deepseek-ai/dsh-llm' : pathToFileURL(host.entry('@deepseek-ai/dsh-llm')).href)
    const textResponse = text => [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const callResponse = (id, name, args) => {
      const argumentsJson = JSON.stringify(args)
      return [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: argumentsJson },
        { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: argumentsJson } },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]
    }
    const script = [
      callResponse('native-select', 'novel_select_book', { bookId: 'loader-book' }),
      callResponse('native-settle', 'novel_settle_chapter', { bookId: 'loader-book', ...pendingChapter, summary: '原生上下文恢复测试' }),
      textResponse('已读取近况；作者退回定稿，等待继续。'),
      textResponse('收到继续，沿用前文处理。'),
    ]
    class ScriptedAdapter extends LlmAdapter {
      requests = []
      async * stream(options) {
        this.requests.push(options)
        const chunks = script.shift()
        assert.ok(chunks, 'unexpected model request')
        for (const chunk of chunks) yield chunk
      }
    }
    const adapter = new ScriptedAdapter()
    const options = { provider: 'loader-native', model: 'fixture' }
    const completeTurn = async (context, agent, text) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { off(); reject(new Error('native turn did not finish')) }, 10_000)
        const off = context.on('agent/status', ({ agent: subject, status }) => {
          if (subject !== agent || status !== 'idle') return
          clearTimeout(timer)
          off()
          resolve()
        })
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      })
      assert.equal(events(agent).filter(event => event.type === 'turn/end').at(-1).data.reason.kind, 'completed')
    }
    service('llm').registerAdapter(['loader-native'], adapter)
    // Another provider changes its runtime context between model steps. The memory catalog
    // must not be repeated just because the host emits a new combined runtime snapshot.
    service('systemPrompt').context({ name: 'acceptance.changed-context', order: 999, text: () => `验收状态${adapter.requests.length}` })
    let authorQuestions = 0
    ctx.on('user-questions/request', async request => {
      authorQuestions++
      return { answers: request.questions.map(question => ({ id: question.id, selected: ['退回'] })) }
    })
    const previous = await createPresetAgent(service('agents'), { sessionId: 'loader-native-resume', meta: { cwd: workspace }, agentOptions: options })
    await completeTurn(ctx, previous.agent, '继续写《测试书》，保留原生上下文标记。')
    assert.equal(authorQuestions, 1)
    assert.equal(adapter.requests.length, 3)
    // 15A：作者记忆目录只在第一次模型输入的快照里出现一次；同会话后续请求沿用历史，不重复注入
    const snapshotMessages = request => request.messages.filter(message => message.role === 'user'
      && (message.content ?? []).some(part => part.type === 'text' && part.text.includes('【作者记忆目录】会话开始时')))
    const catalogHits = adapter.requests.map(request => snapshotMessages(request).length)
    assert.deepEqual(catalogHits, [1, 1, 1], JSON.stringify(catalogHits))
    assert.equal(snapshotMessages(adapter.requests[0])[0].source?.form, 'snapshot')
    assert.equal(snapshotMessages(adapter.requests[0])[0].source?.kind, 'plugin:webnovel-memory-catalog')
    assert.match(JSON.stringify(adapter.requests[0].messages), /- 冷开场 — 作者偏好 \{\{冷开场\}\} 直接入戏/)
    assert.match(JSON.stringify(adapter.requests[1].messages), /【本书记忆目录】选书时/)
    assert.ok(events(previous.agent).some(event => event.type === 'tool/result'))
    assert.ok(events(previous.agent).every(event => !event.type.startsWith('novel/')))
    await ctx.fiber.dispose()

    const restoredHost = await settingsProfile.start('webnovel-native-resume')
    try {
      restoredHost.get('llm').registerAdapter(['loader-native'], adapter)
      const restored = await resumePresetAgent(restoredHost.get('agents'), { resumeSessionId: 'loader-native-resume', agentOptions: options })
      await completeTurn(restoredHost, restored.agent, '继续')
      assert.equal(adapter.requests.length, 4)
      const history = JSON.stringify(adapter.requests.at(-1).messages)
      assert.match(history, /保留原生上下文标记/)
      assert.match(history, /loader-book/)
      assert.match(history, /近况/)
      assert.match(history, /未获作者批准/)
      assert.match(history, /继续/)
      // The plugin recognizes its already delivered ordinary message; changed runtime
      // context in the restored Host does not append another author catalog.
      assert.equal(snapshotMessages(adapter.requests.at(-1)).length, 1)
      assert.equal(adapter.requests.at(-1).messages.filter(message => JSON.stringify(message).includes('【本书记忆目录】选书时')).length, 1)
      assert.ok(events(restored.agent).every(event => !event.type.startsWith('novel/')))
      report.nativeContinuation = { restored: true, previousUserText: true, bookAndProgress: true, priorToolOutcome: true, customEvents: 0 }
    } finally { await restoredHost.fiber.dispose() }
  })
  }
} finally {
  await ctx.fiber.dispose()
  delete report.running
  fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
}
