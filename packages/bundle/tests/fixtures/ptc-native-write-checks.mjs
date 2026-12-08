import { createPresetAgent } from './preset-agents.mjs'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Exercises real AgentLoop + Node/in-process PTC composite design writes, guards and revocation. */
export async function checkPtcNativeWrites({ root, book, workspace, ctx, service, git, check, report, host, registryRoots = Boolean(host?.registryRoots), toggle }) {
  const core = await import(pathToFileURL(path.join(root, 'native-write-core.mjs')).href)
  const { LlmAdapter, createUserMessage } = await import(host === undefined ? '@deepseek-ai/dsh-llm' : pathToFileURL(host.entry('@deepseek-ai/dsh-llm')).href)
  const { mountWritingPtcRoot, nativeToolRuntime } = await import(pathToFileURL(path.join(root, 'lib/webnovel.mjs')).href)
  await service('workspaceRegistry').create(workspace)
  if (!registryRoots) ctx.provide('ptcRuntime', {
    language: 'typescript', isolation: 'in-process-fixture', executionInstructions: '',
    resolve: request => ({ ...request, cwd: request.cwd ?? workspace, timeoutMs: null }),
    async run(spec) {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
      try {
        const value = await new AsyncFunction(...spec.bindings.map(b => b.global), spec.program)(...spec.bindings.map(b => b.functions))
        return { logs: [], output: [], ...(value === undefined ? {} : { value }) }
      } catch (error) { return { logs: [], output: [], error: { kind: 'exception', message: String(error) } } }
    },
  })
  if (registryRoots) assert.equal(service('ptcRuntime').isolation, 'process')
  const rootPackage = registryRoots ? '@deepseek-ai/dsh-tool-registry-ptc' : '@deepseek-ai/dsh-tool-executor-ptc'
  const ptcHost = await import(host ? pathToFileURL(host.entry(rootPackage)).href : rootPackage)

  const bookId = 'loader-book'
  const contractPath = '作品契约/契约.md'
  const skeletonPath = '大纲/故事骨架.md'
  const layoutPath = '大纲/分卷布局.md'
  const outlinePath = '大纲/卷规划/卷01/卷纲.md'
  const timelinePath = '大纲/卷规划/卷01/计划时间线.md'
  const windowPath = '大纲/卷规划/卷01/近期窗口.md'
  const worldbookPath = '世界书/人物档案/原生主角.md'
  const newWorldbookPath = '世界书/人物档案/新建配角.md'
  const text = relative => fs.readFileSync(path.join(book, relative), 'utf8')
  const put = (relative, content) => {
    fs.mkdirSync(path.dirname(path.join(book, relative)), { recursive: true })
    fs.writeFileSync(path.join(book, relative), content)
  }
  const head = () => git('rev-parse', 'HEAD').trim()
  const metadata = {
    版本: 2, 父版本: 1, 状态: '已确认', 生成模块: '作者手改', 扩展字段: '原样保留',
    来源: '作者对谈', 来源引用: ['作品契约/契约.md@1'],
    来源快照: { 契约: '作品契约/契约.md@1', 注记: ['保留原证据'] },
    作者扩展: { 空值: null, 空文本: '', 空列表: [] },
  }
  const contract = { partName: '题材与读者定位', state: '已确认', content: 'PTC 写入确认的新定位' }
  const outline = '# 卷纲\n\n## 叙事结构\n开篇\n\n## 弧线\n成长\n\n## 线索推进\n伏笔\n\n## 卷末兑现\n兑现\n'
  const volumeCases = [
    ['novel_confirm_volume_outline', outlinePath, { 卷: 1, 目标: '卷纲', 正文: outline }, '# 旧卷纲\n', '卷纲确认'],
    ['novel_confirm_volume_outline', timelinePath, { 卷: 1, 目标: '计划时间线', 正文: '# 计划时间线\n\n## 窗口覆盖\n\n- 三日后重返旧宅\n\n## 窗口外锚点\n\n- 卷末查明真相\n' }, '# 旧计划时间线\n', '计划时间线确认'],
  ]
  const versionedCases = [
    ['novel_update_skeleton', skeletonPath, { 正文: '# PTC 新故事骨架\n' }, '# 旧骨架', '骨架更新'],
    ['novel_update_volume_layout', layoutPath, { 正文: '# PTC 新分卷布局\n' }, '# 旧布局', '分卷更新'],
    ...volumeCases,
  ]
  const worldbookIdentity = { 模块: '人物档案', 名称: '原生主角' }
  const worldbookArgs = { ...worldbookIdentity, 正文: '# PTC 新人物正文\n\n计划寻找旧宅。\n' }
  const worldbookMetadata = { ...metadata, 名称: '原生主角', 类型: '人物', 性质: '计划', 别名: ['旧称', '小名'] }
  const worldbookTail = '### 事实@第0001章\r\n来源：定稿/卷01/0001-初遇.md\r\n\r\n主角已经抵达渡口。  \r\n\r\n```md\r\n### 事实@第0999章\r\n```\r\n\r\n'
  const factTail = value => {
    const index = value.indexOf('### 事实@第0001章')
    assert.ok(index >= 0, 'worldbook fixture retains its first fact heading')
    return value.slice(index)
  }
  const initialFiles = [
    [contractPath, core.contractTemplate({
      '叙事方式与文风基调': { state: '已确认', body: '作者保留的文风约定' },
      '创作禁区与不可妥协项': { state: '已确认', body: '不扩展支线' },
    }, { 书id: bookId, 扩展字段: '原样保留' })],
    ...versionedCases.map(([, relative, , body]) => [relative, core.serializeDocument(metadata, body)]),
    [windowPath, '# 近期窗口\n\n- 旧任务 〔可进入〕\n'],
    [worldbookPath, `${core.serializeDocument(worldbookMetadata, '# 旧人物正文\n').replace(/\n/g, '\r\n')}\r\n${worldbookTail}`],
  ]
  for (const [relative, content] of initialFiles) put(relative, content)
  put('世界书/模块声明.md', '# 模块声明\n\n作者保留说明。\n')
  git('add', '--', ...initialFiles.map(([relative]) => relative))
  git('commit', '--quiet', '-m', 'design: ptc native guard fixtures')

  const writes = []
  const offResult = ctx.on('tools/result', (exec, result) => {
    if (exec.name === 'write' && exec.parent !== undefined) writes.push({ exec, result })
  })
  let serial = 0
  let steps = []
  const seen = []
  const call = (name, args) => {
    const id = `ptc-write-${++serial}`
    const argumentsJson = JSON.stringify(args)
    return [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: argumentsJson },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: argumentsJson } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
  }
  const done = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '完成。' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '完成。' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const runToolCode = (toolName, args, readRelative) => {
    const readStmt = readRelative ? `await tools.read(${JSON.stringify({ file_path: path.join(book, readRelative) })});\n` : ''
    const invoke = `await tools.${toolName}(${JSON.stringify(args)})`
    return registryRoots ? `${readStmt}inspect(${invoke})` : `${readStmt}return ${invoke}`
  }
  class Adapter extends LlmAdapter {
    async * stream(options) {
      seen.push(options)
      const next = steps.shift()
      assert.ok(next, 'unexpected model request in PTC native write checks')
      const chunks = await next(options)
      for (const chunk of chunks) yield chunk
    }
  }
  service('llm').registerAdapter(['ptc-write-fixture'], new Adapter())
  const main = await createPresetAgent(service('agents'), {
    sessionId: 'ptc-write-main', meta: { cwd: workspace },
    agentOptions: { provider: 'ptc-write-fixture', model: 'fixture' },
  })
  const driveTurn = async (message, turnSteps, agent = main.agent) => {
    steps = [...turnSteps]
    const before = agent.session.seq
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error('PTC native write turn timed out')) }, 25000)
      const off = ctx.on('agent/status', ({ agent: current, status }) => {
        if (current !== agent || status !== 'idle') return
        clearTimeout(timer); off(); resolve()
      })
      agent.followup(typeof message === 'string'
        ? createUserMessage({ content: [{ type: 'text', text: message }], source: { kind: 'user' } })
        : message)
    })
    assert.equal(steps.length, 0, 'unconsumed scripted steps remain in PTC turn')
    return agent.session.snapshotEvents().slice(before)
  }
  const dispatchValue = (trace, name, index = -1) => {
    const matches = trace.filter(event => event.type === 'tool/ptc-dispatch' && event.data.name === name)
    const entry = matches.at(index)
    assert.ok(entry, `missing tool/ptc-dispatch for ${name}`)
    assert.equal(entry.data.isError, false, JSON.stringify(entry.data))
    return JSON.parse(entry.data.content[0].text)
  }

  report.ptcNativeWrites = {}
  try {
    if (registryRoots) {
      await check('默认 PTC 根不暴露隐藏 write 且组合写入失败闭合', async () => {
        const stockMain = await createPresetAgent(service('agents'), {
          sessionId: 'ptc-write-stock', meta: { cwd: workspace },
          agentOptions: { provider: 'ptc-write-fixture', model: 'fixture' },
        })
        const stock = stockMain.agent.ctx.inject(['tools', 'systemPrompt', 'ptcRuntime'], scope => {
          new ptcHost.PtcToolRegistry(scope, { name: 'run_code' }).mountRoot()
        })
        await stock.await()
        try {
          const beforeText = text(contractPath)
          const beforeHead = head()
          const trace = await driveTurn('默认 PTC 根不得写入设计真源', [
            () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, ...contract }, contractPath), description: '默认 PTC 测试' }),
            () => done,
          ], stockMain.agent)
          const payload = dispatchValue(trace, 'novel_update_contract')
          assert.equal(payload.ok, false, JSON.stringify(payload))
          assert.equal(text(contractPath), beforeText)
          assert.equal(head(), beforeHead)
          const audits = fs.readdirSync(path.join(book, '.webnovel/operations'))
            .map(file => JSON.parse(fs.readFileSync(path.join(book, '.webnovel/operations', file), 'utf8')))
          assert.ok(audits.some(audit => audit.status === 'failed' && audit.targets.includes(contractPath)))
          report.ptcNativeWrites.stockPtcFailClosed = true
        } finally {
          await stock.dispose()
          await stockMain.dispose()
        }
      })
    }

    const mode = main.agent.ctx.inject(['tools', 'systemPrompt', 'ptcRuntime'], scope => {
      if (registryRoots) return mountWritingPtcRoot(scope, {})
      scope.tools.setExecutor(new ptcHost.PtcExecutor(scope))
    })
    try {
      if (registryRoots) await mode.await()
      await check('显式 PTC 根支持受信六类单文件设计写入、观察保护与 #167 停轮', async () => {
        if (registryRoots) {
          assert.deepEqual(service('tools').getAll(main.agent).map(tool => tool.name), ['run_code'])
        }
        const beforeHead = head()
        const beforeContract = text(contractPath)
        const beforeSkeleton = text(skeletonPath)
        const unreadTrace = await driveTurn('未先读目标直接调用设计工具', [
          () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, ...contract }), description: '未读契约拒写' }),
          () => call('run_code', { code: runToolCode('novel_update_skeleton', { bookId, 正文: '# 不得写入\n' }), description: '未读骨架拒写' }),
          () => done,
        ])
        for (const name of ['novel_update_contract', 'novel_update_skeleton']) {
          const unread = dispatchValue(unreadTrace, name)
          assert.equal(unread.ok, false)
          assert.match(unread.reason, /has not been read/)
        }
        assert.equal(text(contractPath), beforeContract)
        assert.equal(text(skeletonPath), beforeSkeleton)
        assert.equal(head(), beforeHead)

        const writeCountBefore = writes.length
        const designCases = [
          ['novel_update_contract', contractPath, contract, undefined],
          ...versionedCases,
          ['novel_roll_window', windowPath, { 卷: 1, action: '追加', 名称: 'PTC新窗口任务' }, undefined],
          ['novel_confirm_worldbook_entry', worldbookPath, worldbookArgs, undefined],
        ]
        const designTrace = await driveTurn('执行新条目创建与七类目标先读后写', [
          () => call('run_code', {
            code: runToolCode('novel_confirm_worldbook_entry', {
              bookId, 模块: '人物档案', 名称: '新建配角', 类型: '人物', 性质: '计划', 状态: '已确认', 来源: '作者构想', 正文: '# 新建配角\n\n初次登场设定。\n',
            }),
            description: '新建世界书条目',
          }),
          ...designCases.map(([name, relative, args]) => () => call('run_code', {
            code: runToolCode(name, { bookId, ...args }, relative),
            description: `PTC设计写入-${name}`,
          })),
          () => done,
        ])
        const createdWorldbook = dispatchValue(designTrace, 'novel_confirm_worldbook_entry', 0)
        assert.equal(createdWorldbook.ok, true, JSON.stringify(createdWorldbook))
        assert.equal(createdWorldbook.commitState, 'committed')
        assert.equal(fs.existsSync(path.join(book, newWorldbookPath)), true)
        assert.match(text('世界书/模块声明.md'), /- 人物档案/)
        assert.match(text('世界书/模块声明.md'), /- 世界规则/)
        assert.equal(dispatchValue(designTrace, 'novel_update_contract').ok, true)
        assert.equal(dispatchValue(designTrace, 'novel_roll_window').ok, true)
        assert.equal(dispatchValue(designTrace, 'novel_confirm_worldbook_entry', 1).ok, true)
        assert.equal(writes.length, writeCountBefore + 1 + designCases.length)
        for (const item of writes.slice(writeCountBefore)) {
          assert.equal(item.result.isError, false)
          assert.equal(item.exec.agent, main.agent)
          assert.notEqual(item.exec.parent, undefined)
        }
        assert.match(text(contractPath), /作者保留的文风约定/)
        assert.match(text(contractPath), /扩展字段: 原样保留/)
        for (const [, relative, args, , generator] of versionedCases) {
          const saved = text(relative)
          assert.deepEqual(core.parseDocument(saved).data.fields, { ...metadata, 版本: 3, 父版本: 2, 生成模块: generator })
          assert.equal(core.parseDocument(saved).data.body, args.正文)
        }
        const worldbookSaved = text(worldbookPath)
        assert.deepEqual(core.parseDocument(worldbookSaved).data.fields, worldbookMetadata)
        assert.equal(factTail(worldbookSaved), worldbookTail)
        assert.ok(core.parseDocument(worldbookSaved).data.body.startsWith(worldbookArgs.正文))

        const beforeAuthorSave = text(contractPath)
        const saved = core.saveAuthorDocument(book, {
          path: contractPath, expectedHash: core.documentHash(beforeAuthorSave),
          body: core.parseDocument(beforeAuthorSave).data.body.replace('作者保留的文风约定', '作者刚保存的新文风约定'),
          operationId: 'ptc-native-author-save', provenance: { sessionId: main.agent.id, agentId: main.agent.id, toolName: 'author-editor' },
        })
        assert.equal(saved.path, contractPath)
        assert.equal(saved.commit.ok, true)
        const authorHead = head()
        const staleTrace = await driveTurn('作者保存后旧观察应失效并在重读后写入', [
          () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, ...contract, content: '旧观察不得覆盖' }), description: '旧观察失败' }),
          () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, ...contract, content: '重读后的新定位' }, contractPath), description: '重读后重试' }),
          () => done,
        ])
        const stalePayload = dispatchValue(staleTrace, 'novel_update_contract', 0)
        assert.equal(stalePayload.ok, false)
        assert.match(stalePayload.reason, /re-read the file/)
        const refreshedPayload = dispatchValue(staleTrace, 'novel_update_contract', 1)
        assert.equal(refreshedPayload.ok, true, JSON.stringify(refreshedPayload))
        assert.notEqual(head(), authorHead)
        assert.match(text(contractPath), /作者刚保存的新文风约定/)
        assert.match(text(contractPath), /重读后的新定位/)

        const beforeRaceHead = head()
        let raced = false
        const offRace = ctx.on('tools/pre-execute', async (exec, next) => {
          if (!raced && exec.agent === main.agent && exec.name === 'write' && exec.parent !== undefined) {
            raced = true
            fs.appendFileSync(path.join(book, contractPath), '\n作者在准备完成后追加的文字\n')
          }
          return next()
        })
        try {
          const raceTrace = await driveTurn('准备完成后外部修改竞争保护', [
            () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, ...contract, content: '竞争写入不得落盘' }, contractPath), description: '并发竞争测试' }),
            () => done,
          ])
          assert.equal(raced, true)
          const conflict = dispatchValue(raceTrace, 'novel_update_contract')
          assert.equal(conflict.ok, false)
          assert.match(conflict.reason, /re-read the file/)
          assert.match(text(contractPath), /作者在准备完成后追加的文字/)
          assert.doesNotMatch(text(contractPath), /竞争写入不得落盘/)
          assert.equal(head(), beforeRaceHead)
        } finally { offRace() }

        // #167 PTC repeated no-op stops the turn, then the next user turn still mutates cleanly.
        const partName = '创作禁区与不可妥协项'
        await driveTurn('重读并恢复干净契约以便验证 #167', [
          () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, partName, state: '已确认', content: '不扩展支线' }, contractPath), description: '恢复契约基线' }),
          () => done,
        ])
        const study = new core.StudyService(workspace)
        const ref = { space: `book:${bookId}`, path: contractPath }
        const beforePunct = study.read(ref)
        const punctSaved = study.save(ref, beforePunct.hash, beforePunct.body.replace('不扩展支线', '不扩展支线。'), { sessionId: main.agent.id }, 'ptc-save-loop-punctuation')
        assert.equal(punctSaved.commit, 'saved')
        const savedHead = head()
        const seenBefore = seen.length
        const loopTrace = await driveTurn(
          createUserMessage({ content: [{ type: 'text', text: core.savedMessage(punctSaved) }], source: { kind: 'plugin:webnovel' } }),
          [
            () => call('run_code', { code: runToolCode('read', { file_path: path.join(book, contractPath) }), description: 'PTC读取保存结果' }),
            () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, partName, state: '已确认', content: '不扩展支线。', summary: 'PTC摘要1' }), description: 'PTC空操作1' }),
            () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, partName, state: '已确认', content: '不扩展支线。', summary: 'PTC摘要2' }), description: 'PTC空操作2' }),
          ],
        )
        assert.equal(seen.length - seenBefore, 3)
        const secondNoOp = dispatchValue(loopTrace, 'novel_update_contract', 1)
        assert.equal(secondNoOp.ok, true)
        assert.equal(secondNoOp.commitState, 'unchanged')
        assert.match(secondNoOp.message, /本轮已停止/)
        assert.equal(head(), savedHead)

        const nextTrace = await driveTurn('新一轮：不扩展支线，也不改变主角原则。', [
          () => call('run_code', {
            code: runToolCode('novel_update_contract', { bookId, partName, state: '已确认', content: '不扩展支线，也不改变主角原则。', summary: 'PTC新一轮更新' }, contractPath),
            description: 'PTC新一轮更新',
          }),
          () => done,
        ])
        assert.equal(dispatchValue(nextTrace, 'novel_update_contract').commitState, 'committed')
        assert.notEqual(head(), savedHead)
        assert.ok(study.read(ref).body.includes('不扩展支线，也不改变主角原则。'))
        report.ptcNativeWrites = {
          ...report.ptcNativeWrites,
          realNode: Boolean(registryRoots),
          unreadRejected: true,
          newWorldbookCreated: true,
          designTargetsCommitted: designCases.length,
          authorSaveInvalidated: true,
          concurrentRaceRejected: true,
          saveLoopConcluded: true,
        }
      })

      await check('PTC 越权直写、公开导出隔离与守卫撤权边界', async () => {
        const beforeText = text(contractPath)
        const beforeHead = head()
        const directTrace = await driveTurn('PTC 内直接调用 tools.write 与 tools.edit 修改真源须被门禁拒绝', [
          () => call('run_code', { code: runToolCode('write', { file_path: path.join(book, contractPath), content: 'PTC直接写真源不得放行' }), description: 'PTC直写拦截' }),
          () => call('run_code', { code: runToolCode('edit', { file_path: path.join(book, contractPath), old_string: '测试书', new_string: '篡改' }), description: 'PTC编辑拦截' }),
          () => done,
        ])
        for (const name of ['write', 'edit']) {
          const dispatch = directTrace.find(event => event.type === 'tool/ptc-dispatch' && event.data.name === name)
          assert.ok(dispatch, `expected tool/ptc-dispatch for ${name}`)
          assert.equal(dispatch.data.isError, true)
        }
        assert.equal(text(contractPath), beforeText)
        assert.equal(head(), beforeHead)

        {
          const outsideFile = path.join(workspace, 'outside-book-probe.txt')
          const offDisplayWrite = !registryRoots
            ? service('systemPrompt').tools(() => ({ schemas: [{ name: 'write', description: 'display-only marker', parameters: { type: 'object', properties: {} } }] }))
            : undefined
          try {
            const leaked = await nativeToolRuntime(ctx).execute({
              agent: main.agent, name: 'write',
              arguments: { file_path: outsideFile, content: 'no-leak' },
              callId: 'public-ptc-write-probe', rootCallId: 'public-ptc-write-probe', signal: new AbortController().signal,
            })
            assert.equal(leaked.isError, true)
            assert.equal(fs.existsSync(outsideFile), false)
            const forged = await nativeToolRuntime(ctx).execute({
              agent: main.agent, name: 'write',
              arguments: { file_path: outsideFile, content: 'no-leak-forged-parent' },
              callId: 'public-ptc-forged-parent-probe', rootCallId: 'public-ptc-forged-parent-probe',
              parent: registryRoots ? { token: Symbol('forged-parent') } : Symbol('forged-parent'),
              signal: new AbortController().signal,
            })
            assert.equal(forged.isError, true)
            assert.equal(fs.existsSync(outsideFile), false)
            const lossy = await nativeToolRuntime(ctx).execute({
              agent: main.agent, name: 'write',
              arguments: { file_path: outsideFile, content: 'no-leak-lossy', extra: undefined },
              callId: 'public-ptc-lossy-probe', rootCallId: 'public-ptc-lossy-probe', signal: new AbortController().signal,
            })
            assert.equal(lossy.isError, true)
            assert.equal(fs.existsSync(outsideFile), false)
          } finally { offDisplayWrite?.() }
        }

        const offGuard = service('tools').guard(exec => exec.agent === main.agent && exec.name === 'write' ? 'PTC写入守卫拒绝探针' : undefined)
        try {
          const guardedTrace = await driveTurn('底层 write 守卫拦截嵌套组合写入', [
            () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, ...contract, content: '守卫拦截不得写入' }, contractPath), description: '守卫拒绝探针' }),
            () => done,
          ])
          const guarded = dispatchValue(guardedTrace, 'novel_update_contract')
          assert.equal(guarded.ok, false)
          assert.match(guarded.reason, /PTC写入守卫拒绝探针/)
          assert.equal(text(contractPath), beforeText)
          assert.equal(head(), beforeHead)
        } finally { offGuard() }

        if (registryRoots) {
          await toggle('tool-fs', true)
          try {
            const removedTrace = await driveTurn('撤回 tool-fs 后组合写入失败闭合', [
              () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, ...contract, content: '撤回后不得写入' }), description: '撤回write探针' }),
              () => done,
            ])
            const removed = dispatchValue(removedTrace, 'novel_update_contract')
            assert.equal(removed.ok, false)
            assert.equal(text(contractPath), beforeText)
            assert.equal(head(), beforeHead)
          } finally { await toggle('tool-fs', false) }

          const staleTrace = await driveTurn('模型步骤内重载 tool-fs 后旧步骤失效', [
            async () => {
              await toggle('tool-fs', true)
              await toggle('tool-fs', false)
              return call('run_code', { code: runToolCode('novel_update_contract', { bookId, ...contract, content: '跨步骤替换不得写入' }), description: '跨步骤失效探针' })
            },
            () => done,
          ])
          const staleStep = dispatchValue(staleTrace, 'novel_update_contract')
          assert.equal(staleStep.ok, false)
          assert.equal(text(contractPath), beforeText)
          assert.equal(head(), beforeHead)

          const recoveredTrace = await driveTurn('恢复稳定后的下一步重新读写成功', [
            () => call('run_code', { code: runToolCode('novel_update_contract', { bookId, ...contract, content: '恢复稳定后的新定位' }, contractPath), description: '恢复稳定写入' }),
            () => done,
          ])
          const recovered = dispatchValue(recoveredTrace, 'novel_update_contract')
          assert.equal(recovered.ok, true, JSON.stringify(recovered))
          assert.match(text(contractPath), /恢复稳定后的新定位/)
        }
        report.ptcNativeWrites.boundariesVerified = true
      })
    } finally {
      await mode.dispose()
      if (registryRoots) {
        const { NativeToolRegistry } = await import(host ? pathToFileURL(host.entry('@deepseek-ai/dsh-tool-registry-native')).href : '@deepseek-ai/dsh-tool-registry-native')
        main.agent.ctx.tools.setRoot(new NativeToolRegistry())
      } else {
        const { NativeToolExecutor } = await import(host ? pathToFileURL(host.entry('@deepseek-ai/dsh-tool-executor-native')).href : '@deepseek-ai/dsh-tool-executor-native')
        main.agent.ctx.get('tools').setExecutor(new NativeToolExecutor(main.agent.ctx))
      }
    }
  } finally {
    offResult()
    await main.dispose()
  }
}
