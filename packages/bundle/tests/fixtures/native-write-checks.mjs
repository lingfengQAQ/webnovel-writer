import { createPresetAgent } from './preset-agents.mjs'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Exercises the actual Loader, tool pipeline, observation policy, provider and Git. */
export async function checkNativeWrites({ root, book, main, ctx, service, execute, git, check, report }) {
  const core = await import(pathToFileURL(path.join(root, 'native-write-core.mjs')).href)
  const bookId = 'loader-book'
  const writes = []
  const offResult = ctx.on('tools/result', (exec, result) => {
    if (exec.name === 'write' && exec.parent !== undefined) writes.push({ exec, result })
  })
  const read = async (relative, agent = main) => {
    const result = await execute(agent, 'read', { file_path: path.join(book, relative) })
    assert.equal(result.isError, false, JSON.stringify(result))
  }
  const call = async (name, args, agent = main) => {
    const result = await execute(agent, name, { bookId, ...args })
    assert.equal(result.isError, false, JSON.stringify(result))
    return result.value
  }
  const text = relative => fs.readFileSync(path.join(book, relative), 'utf8')
  const put = (relative, content) => {
    fs.mkdirSync(path.dirname(path.join(book, relative)), { recursive: true })
    fs.writeFileSync(path.join(book, relative), content)
  }
  const head = () => git('rev-parse', 'HEAD').trim()
  const contract = { partName: '题材与读者定位', state: '已确认', content: '原生写入确认的新定位' }
  const contractPath = '作品契约/契约.md'
  const skeletonPath = '大纲/故事骨架.md'
  const outline = '# 卷纲\n\n## 叙事结构\n开篇\n\n## 弧线\n成长\n\n## 线索推进\n伏笔\n\n## 卷末兑现\n兑现\n'
  const metadata = {
    版本: 2, 父版本: 1, 状态: '已确认', 生成模块: '作者手改', 扩展字段: '原样保留',
    来源: '作者对谈', 来源引用: ['作品契约/契约.md@1'],
    来源快照: { 契约: '作品契约/契约.md@1', 注记: ['保留原证据'] },
    作者扩展: { 空值: null, 空文本: '', 空列表: [] },
  }
  const volumeCases = [
    ['novel_confirm_volume_outline', '大纲/卷规划/卷01/卷纲.md', { 卷: 1, 目标: '卷纲', 正文: outline }, '# 旧卷纲\n', '卷纲确认'],
    ['novel_confirm_volume_outline', '大纲/卷规划/卷01/计划时间线.md', { 卷: 1, 目标: '计划时间线', 正文: '# 计划时间线\n\n## 窗口覆盖\n\n- 三日后重返旧宅\n\n## 窗口外锚点\n\n- 卷末查明真相\n' }, '# 旧计划时间线\n', '计划时间线确认'],
  ]
  const versionedCases = [
    ['novel_update_skeleton', skeletonPath, { 正文: '# 新故事骨架\n' }, '# 旧骨架', '骨架更新'],
    ['novel_update_volume_layout', '大纲/分卷布局.md', { 正文: '# 新分卷布局\n' }, '# 旧布局', '分卷更新'],
    ...volumeCases,
  ]
  const worldbookPath = '世界书/人物档案/原生主角.md'
  const worldbookIdentity = { 模块: '人物档案', 名称: '原生主角' }
  const worldbookArgs = { ...worldbookIdentity, 正文: '# 新人物正文\n\n计划寻找旧宅。\n' }
  const worldbookMetadata = { ...metadata, 名称: '原生主角', 类型: '人物', 性质: '计划', 别名: ['旧称', '小名'] }
  const worldbookTail = '### 事实@第0001章\r\n来源：定稿/卷01/0001-初遇.md\r\n\r\n主角已经抵达渡口。  \r\n\r\n```md\r\n### 事实@第0999章\r\n```\r\n\r\n'
  const factTail = value => {
    const index = value.indexOf('### 事实@第0001章')
    assert.ok(index >= 0, 'worldbook fixture retains its first fact heading')
    return value.slice(index)
  }
  const worldbookCase = ['novel_confirm_worldbook_entry', worldbookPath, worldbookArgs]
  try {
    await check('七类设计文件复用原生观察与 design 提交', async () => {
      const cases = [
        ['novel_update_contract', contractPath, contract, core.contractTemplate({
          '叙事方式与文风基调': { state: '已确认', body: '作者保留的文风约定' },
        }, { 书id: bookId, 扩展字段: '原样保留' })],
        ...versionedCases.map(([name, relative, args, body]) => [name, relative, args, core.serializeDocument(metadata, body)]),
        ['novel_roll_window', '大纲/卷规划/卷01/近期窗口.md', { 卷: 1, action: '追加', 名称: '新窗口任务' }, '# 近期窗口\n\n- 旧任务 〔可进入〕\n'],
        [...worldbookCase, `${core.serializeDocument(worldbookMetadata, '# 旧人物正文\n').replace(/\n/g, '\r\n')}\r\n${worldbookTail}`],
      ]
      for (const [, relative, , content] of cases) put(relative, content)
      put('世界书/模块声明.md', '# 模块声明\n\n作者保留说明。\n')
      git('add', '--', ...cases.map(([, relative]) => relative))
      git('commit', '--quiet', '-m', 'design: native guard fixtures')
      for (const [name, relative, args] of cases) {
        const before = text(relative)
        const beforeHead = head()
        const count = writes.length
        const unread = await call(name, args)
        assert.equal(unread.ok, false, `${name}: ${JSON.stringify(unread)}`)
        assert.match(unread.reason, /has not been read/)
        assert.equal(text(relative), before)
        assert.equal(head(), beforeHead)
        if (name === 'novel_confirm_worldbook_entry') assert.equal(text('世界书/模块声明.md'), '# 模块声明\n\n作者保留说明。\n')
        await read(relative)
        const written = await call(name, args)
        assert.equal(written.ok, true, `${name} (${relative}): ${JSON.stringify(written)}`)
        assert.equal(writes.length, count + 2, `${name} (${relative})`)
        assert.equal(writes.at(-1).result.isError, false, `${name} (${relative}, callId=${writes.at(-1).exec.callId}): ${JSON.stringify(writes.at(-1).result)}`)
        assert.equal(writes.at(-1).exec.agent, main)
        assert.notEqual(head(), beforeHead)
        assert.match(git('log', '-1', '--format=%s'), /^design:/)
        assert.ok(git('-c', 'core.quotepath=false', 'show', '--name-only', '--format=', 'HEAD').includes(relative))
        if (name === 'novel_confirm_worldbook_entry') {
          assert.match(text('世界书/模块声明.md'), /作者保留说明。/)
          assert.match(text('世界书/模块声明.md'), /- 人物档案/)
          assert.match(text('世界书/模块声明.md'), /- 世界规则/)
          assert.ok(git('-c', 'core.quotepath=false', 'show', '--name-only', '--format=', 'HEAD').includes('世界书/模块声明.md'))
        }
      }
      assert.match(text(contractPath), /作者保留的文风约定/)
      assert.match(text(contractPath), /书id: loader-book/)
      assert.match(text(contractPath), /扩展字段: 原样保留/)
      for (const [name, relative, args, , generator] of versionedCases) {
        const saved = text(relative)
        assert.deepEqual(core.parseDocument(saved).data.fields, { ...metadata, 版本: 3, 父版本: 2, 生成模块: generator })
        assert.equal(core.parseDocument(saved).data.body, args.正文)
        const beforeHead = head()
        const count = writes.length
        const replay = await call(name, args)
        assert.equal(replay.ok, true, JSON.stringify(replay))
        assert.equal(replay.commitState, 'unchanged')
        assert.equal(writes.length, count + 1, relative)
        assert.equal(writes.at(-1).result.isError, false, `${relative} (callId=${writes.at(-1).exec.callId}): ${JSON.stringify(writes.at(-1).result)}`)
        assert.equal(text(relative), saved)
        assert.equal(head(), beforeHead)
      }
      const worldbookSaved = text(worldbookPath)
      assert.deepEqual(core.parseDocument(worldbookSaved).data.fields, worldbookMetadata)
      assert.equal(factTail(worldbookSaved), worldbookTail)
      assert.ok(core.parseDocument(worldbookSaved).data.body.startsWith(worldbookArgs.正文))
      const aliasUpdate = await call('novel_confirm_worldbook_entry', { ...worldbookIdentity, 别名: '新别名' })
      assert.equal(aliasUpdate.ok, true, JSON.stringify(aliasUpdate))
      const withAlias = text(worldbookPath)
      assert.deepEqual(core.parseDocument(withAlias).data.fields, { ...worldbookMetadata, 别名: '新别名' })
      assert.equal(core.parseDocument(withAlias).data.body, core.parseDocument(worldbookSaved).data.body)
      assert.equal(factTail(withAlias), worldbookTail)
      const worldbookHead = head()
      const worldbookWrites = writes.length
      const worldbookReplay = await call('novel_confirm_worldbook_entry', worldbookIdentity)
      assert.equal(worldbookReplay.ok, true, JSON.stringify(worldbookReplay))
      assert.equal(worldbookReplay.commitState, 'unchanged')
      assert.equal(writes.length, worldbookWrites + 1)
      assert.equal(writes.at(-1).result.isError, false, `${worldbookPath} (callId=${writes.at(-1).exec.callId}): ${JSON.stringify(writes.at(-1).result)}`)
      assert.equal(text(worldbookPath), withAlias)
      assert.equal(head(), worldbookHead)
      report.nativeWriteGuards = {
        targets: cases.length, unreadRejected: cases.length, observedCommitted: cases.length,
        versionedMetadataPreserved: versionedCases.length, unchangedNativeWrites: versionedCases.length,
        worldbookHistoryPreserved: true, worldbookAliasOnlyUpdate: true, worldbookUnchangedNativeWrite: true,
      }
      const audits = fs.readdirSync(path.join(book, '.webnovel/operations'))
        .map(file => JSON.parse(fs.readFileSync(path.join(book, '.webnovel/operations', file), 'utf8')))
      for (const [, relative] of cases) {
        assert.ok(audits.some(audit => audit.status === 'failed' && audit.targets.includes(relative)), relative)
      }
    })

    await check('作者保存和落盘前并发修改使旧观察失效', async () => {
      await read(contractPath)
      const before = text(contractPath)
      const saved = core.saveAuthorDocument(book, {
        path: contractPath, expectedHash: core.documentHash(before),
        body: core.parseDocument(before).data.body.replace('作者保留的文风约定', '作者刚保存的新文风约定'),
        operationId: 'native-guard-author-save', provenance: { sessionId: main.id, agentId: main.id, toolName: 'author-editor' },
      })
      assert.equal(saved.path, contractPath)
      assert.match(git('log', '-1', '--format=%s'), /^fix:/)
      const authorText = text(contractPath)
      const authorHead = head()
      const args = { ...contract, content: '作者保存后的新定位' }
      const stale = await call('novel_update_contract', args)
      assert.equal(stale.ok, false, JSON.stringify(stale))
      assert.match(stale.reason, /re-read the file/)
      assert.equal(text(contractPath), authorText)
      assert.equal(head(), authorHead)
      await read(contractPath)
      const rewritten = await call('novel_update_contract', args)
      assert.equal(rewritten.ok, true, `${contractPath}: ${JSON.stringify(rewritten)}`)
      assert.match(text(contractPath), /作者刚保存的新文风约定/)

      const beforeRace = head()
      let raced = false
      const offRace = ctx.on('tools/pre-execute', async (exec, next) => {
        if (!raced && exec.agent === main && exec.name === 'write' && exec.parent !== undefined) {
          raced = true
          fs.appendFileSync(path.join(book, contractPath), '\n作者在准备完成后追加的文字\n')
        }
        return next()
      })
      try {
        const conflict = await call('novel_update_contract', { ...args, content: '竞争写入不得落盘' })
        assert.equal(raced, true)
        assert.equal(conflict.ok, false, JSON.stringify(conflict))
        assert.match(conflict.reason, /re-read the file/)
        assert.match(text(contractPath), /作者在准备完成后追加的文字/)
        assert.doesNotMatch(text(contractPath), /竞争写入不得落盘/)
        assert.equal(head(), beforeRace)
      } finally { offRace() }

      for (const [name, relative, volumeArgs] of [...volumeCases, worldbookCase]) {
        await read(relative)
        const priorText = text(relative)
        const previous = core.parseDocument(priorText).data
        const externalFields = { ...previous.fields, 外部注记: '作者刚保存的设计批注' }
        const externalText = relative === worldbookPath
          ? `${core.serializeDocument(externalFields, worldbookArgs.正文)}\n${factTail(priorText)}`
          : core.serializeDocument(externalFields, previous.body)
        put(relative, externalText)
        const beforeHead = head()
        const count = writes.length
        // Even an unchanged body must pass native CAS after external metadata edits.
        const stale = await call(name, volumeArgs)
        assert.equal(stale.ok, false, JSON.stringify(stale))
        assert.match(stale.reason, /re-read the file/)
        assert.equal(writes.length, count + 1, relative)
        assert.equal(writes.at(-1).result.isError, true, relative)
        assert.equal(text(relative), externalText)
        assert.equal(head(), beforeHead)
        await read(relative)
        const reapplied = await call(name, volumeArgs)
        assert.equal(reapplied.ok, true, `${name} (${relative}): ${JSON.stringify(reapplied)}`)
        assert.equal(text(relative), externalText)
        assert.equal(core.parseDocument(text(relative)).data.fields.版本, previous.fields.版本)
        if (relative === worldbookPath) assert.equal(factTail(text(relative)), factTail(priorText))

        const beforeRace = head()
        const racedText = `${externalText}\n作者在准备完成后追加的卷规划文字\n`
        let raced = false
        const offRace = ctx.on('tools/pre-execute', async (exec, next) => {
          if (!raced && exec.agent === main && exec.name === 'write' && exec.parent !== undefined
            && path.resolve(exec.arguments.file_path) === path.resolve(book, relative)) {
            raced = true
            put(relative, racedText)
          }
          return next()
        })
        try {
          const conflict = await call(name, { ...volumeArgs, 正文: `${volumeArgs.正文}\n竞争写入不得落盘\n` })
          assert.equal(raced, true, relative)
          assert.equal(conflict.ok, false, JSON.stringify(conflict))
          assert.match(conflict.reason, /re-read the file/)
          assert.equal(writes.length, count + 3, relative)
          assert.equal(writes.at(-1).result.isError, true, relative)
          assert.equal(text(relative), racedText)
          assert.equal(head(), beforeRace)
        } finally { offRace() }
      }
      report.volumeNativeConflicts = { targets: volumeCases.length, staleNoOpRejected: volumeCases.length, preparedRaceRejected: volumeCases.length }
      report.worldbookNativeConflicts = { staleNoOpRejected: true, preparedRaceRejected: true }
    })

    await check('读观察按会话隔离且普通嵌套调用不能绕过门禁', async () => {
      await read(contractPath)
      const independent = await createPresetAgent(service('agents'), { sessionId: 'native-independent', meta: { cwd: path.dirname(book) } })
      const before = text(contractPath)
      const beforeHead = head()
      try {
        const unread = await call('novel_update_contract', contract, independent.agent)
        assert.equal(unread.ok, false, JSON.stringify(unread))
        assert.match(unread.reason, /has not been read/)
      } finally { await independent.dispose() }
      for (const [name, args] of [
        ['write', { file_path: path.join(book, contractPath), content: '不应直接覆盖' }],
        ['edit', { file_path: path.join(book, contractPath), old_string: '作者', new_string: '模型' }],
      ]) assert.equal((await execute(main, name, args)).isError, true)
      const offProbe = main.ctx.get('tools').register({
        name: 'untrusted_native_probe', description: 'Test-only nested mutation without a bridge grant',
        parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: { denied: { type: 'boolean' } }, required: ['denied'] },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async (_args, exec) => {
          const { nativeToolRuntime } = await import(pathToFileURL(path.join(root, 'lib/webnovel.mjs')).href)
          const structured = await nativeToolRuntime(ctx).execute({
            agent: main, name: 'write', arguments: { file_path: path.join(book, contractPath), content: '普通嵌套不得写入' },
            callId: 'untrusted-nested-write', rootCallId: exec.rootCallId, parent: { token: exec.token, host: exec.host }, signal: exec.signal,
          })
          assert.equal(structured.isError, true, JSON.stringify(structured))
          const legacyBareSymbol = await nativeToolRuntime(ctx).execute({
            agent: main, name: 'write', arguments: { file_path: path.join(book, contractPath), content: '裸符号旧父参数不得写入' },
            callId: 'untrusted-legacy-symbol-write', rootCallId: exec.rootCallId, parent: exec.token, signal: exec.signal,
          })
          assert.equal(legacyBareSymbol.isError, true, JSON.stringify(legacyBareSymbol))
          return { denied: structured.isError && legacyBareSymbol.isError }
        },
      })
      try {
        const probe = await execute(main, 'untrusted_native_probe', {})
        assert.equal(probe.isError, false, JSON.stringify(probe))
      } finally { offProbe() }
      assert.equal(text(contractPath), before)
      assert.equal(head(), beforeHead)
    })

    await check('原生写入后提交失败可原样重跑且不重复升版', async () => {
      const cases = [
        ['novel_update_skeleton', skeletonPath, { 正文: '# 提交重试后的骨架\n' }],
        ...volumeCases.map(([name, relative, args]) => [name, relative, { ...args, 正文: `${args.正文}\n提交重试后保留的正文。\n` }]),
        ['novel_confirm_worldbook_entry', worldbookPath, { ...worldbookArgs, 别名: '重试别名', 正文: '# 提交重试后的人物计划\n\n继续寻找旧宅。\n' }],
      ]
      for (const [name, relative, args] of cases) {
        await read(relative)
        const beforeHead = head()
        const before = text(relative)
        const fields = core.parseDocument(before).data.fields
        const version = fields.版本
        const count = writes.length
        const gitLock = path.join(book, '.git/index.lock')
        fs.writeFileSync(gitLock, 'fixture lock', { flag: 'wx' })
        try {
          const failed = await call(name, args)
          assert.equal(failed.ok, false, `${name} (${relative}): ${JSON.stringify(failed)}`)
          assert.equal(failed.commitState, 'failed', `${name} (${relative}): ${JSON.stringify(failed)}`)
          assert.equal(failed.retryable, true, `${name} (${relative}): ${JSON.stringify(failed)}`)
          assert.match(failed.reason, /已落盘但未提交/)
          assert.equal(writes.length, count + 1, `${name} (${relative})`)
          assert.equal(writes.at(-1).result.isError, false, `${name} (${relative}, callId=${writes.at(-1).exec.callId}): ${JSON.stringify(writes.at(-1).result)}`)
          assert.equal(head(), beforeHead)
        } finally { fs.unlinkSync(gitLock) }
        const saved = text(relative)
        if (relative === worldbookPath) {
          assert.deepEqual(core.parseDocument(saved).data.fields, { ...fields, 别名: args.别名 })
          assert.ok(core.parseDocument(saved).data.body.startsWith(args.正文))
          assert.equal(factTail(saved), factTail(before))
        } else {
          assert.deepEqual(core.parseDocument(saved).data.fields, { ...fields, 版本: version + 1, 父版本: version })
          assert.equal(core.parseDocument(saved).data.body, args.正文)
        }
        const retried = await call(name, args)
        assert.equal(retried.ok, true, JSON.stringify(retried))
        assert.equal(retried.commitState, 'committed')
        assert.equal(writes.length, count + 2, relative)
        assert.equal(writes.at(-1).result.isError, false, `${relative} retry (callId=${writes.at(-1).exec.callId}): ${JSON.stringify(writes.at(-1).result)}`)
        assert.equal(text(relative), saved)
        const committed = head()
        assert.notEqual(committed, beforeHead)
        const replay = await call(name, args)
        assert.equal(replay.ok, true, JSON.stringify(replay))
        assert.equal(replay.commitState, 'unchanged')
        assert.equal(replay.retryable, false)
        assert.match(replay.message, /无需补提交/)
        assert.equal(writes.length, count + 3, relative)
        assert.equal(writes.at(-1).result.isError, false, `${relative} replay (callId=${writes.at(-1).exec.callId}): ${JSON.stringify(writes.at(-1).result)}`)
        assert.equal(text(relative), saved)
        assert.equal(head(), committed)
      }
      report.nativeWriteRetries = { targets: cases.length, exactRetryPreserved: cases.length, unchangedNativeWrites: cases.length }
    })

    await check('多文件改稿保留事务且不拆成原生单文件写入', async () => {
      const count = writes.length
      const beforeHead = head()
      const input = { 卷: 1, 章: 2, 章名: '事务测试', 角色: '待审稿', 生成模块: '作者手写', 正文: '第一份作者正文。' }
      const first = await call('novel_import_draft', input)
      assert.equal(first.ok, true, JSON.stringify(first))
      const second = await call('novel_import_draft', { ...input, 生成模块: '作者手改', 正文: '第二份作者正文。' })
      assert.equal(second.ok, true, JSON.stringify(second))
      assert.notEqual(first.relPath, second.relPath)
      assert.equal(core.parseDocument(text(first.relPath)).data.fields.角色, '草稿')
      assert.equal(core.parseDocument(text(second.relPath)).data.fields.角色, '待审稿')
      assert.equal(core.parseDocument(text(second.relPath)).data.fields.父版本, 1)
      assert.equal(writes.length, count)
      assert.equal(head(), beforeHead)
      assert.deepEqual(fs.readdirSync(path.join(book, '.webnovel/transactions')), [])
    })
  } finally { offResult() }
}
