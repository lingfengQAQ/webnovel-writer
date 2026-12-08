import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createPresetAgent, resumePresetAgent } from './preset-agents.mjs'

const labels = { drafting: '正文起草', polish: '润色', revision: '改稿', review: '审读', settle: '沉淀对账' }
export async function checkWorkerPolicy({ root, book, workspace, ctx, service, check, report, host, registryRoots = Boolean(host?.registryRoots), execute, toggle, settingsProfile, toolCatalog }) {
  const { LlmAdapter, createUserMessage } = await import(host === undefined ? '@deepseek-ai/dsh-llm' : pathToFileURL(host.entry('@deepseek-ai/dsh-llm')).href)
  const { WorkflowObserver, observeWorkflow, resolveWorkflowChild } = await import(pathToFileURL(path.join(root, 'workflow-observer.mjs')).href)
  const workflow = new WorkflowObserver()
  observeWorkflow(ctx, workflow)
  const cases = new Map()
  const parentNotices = new Map()
  let serial = 0
  let shells = 0
  let pendingRootCall
  const offShell = service('tools').register({ name: 'pwsh', description: 'Safe fixture, no real shell',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: () => { shells++; return 'fixture shell'; } })
  const call = (name, args, id = 'worker-call') => [{ type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } },
    { type: 'finish', reason: { kind: 'tool-calls' } }]
  const done = [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: '完成' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '完成' } }, { type: 'finish', reason: { kind: 'stop' } }]
  const readOnly = role => role && role !== 'drafting' && role !== 'polish'
  const textOf = message => message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
  const verify = (options, test) => {
    const system = options.messages.filter(message => message.role === 'system').map(textOf).join('\n')
    assert.equal(system.includes('写作子代理执行规约'), test.role !== undefined)
    for (const [role, label] of Object.entries(labels)) assert.equal(system.includes(`【当前角色：${label}】`), test.role === role)
    assert.equal(system.includes('最多一次篇幅调整'), test.role === 'drafting')
    assert.equal(system.includes('身份: { 卷: <当前卷号>, 章: <当前章号>, 章名: "<当前章名>" }'), test.role === 'drafting' || test.role === 'polish')
    if (test.role) {
      assert.ok(system.includes('字数未核验'))
      for (const name of ['pwsh', 'bash', 'run_code', 'subagent']) assert.equal(options.tools.some(tool => tool.name === name), false)
      assert.equal(options.tools.some(tool => tool.name === 'write'), !readOnly(test.role))
      assert.equal(options.tools.some(tool => tool.name === 'edit'), !readOnly(test.role))
    } else assert.ok(options.tools.some(tool => tool.name === 'pwsh'))
  }
  class Adapter extends LlmAdapter {
    async * stream(options) {
      if (options.sessionId === 'worker-main') {
        for (const message of options.messages) {
          if (message.source?.kind === 'subagent-settled') parentNotices.set(message.source.senderSessionId, textOf(message))
        }
        const next = pendingRootCall
        pendingRootCall = undefined
        if (next?.beforeReply) await next.beforeReply()
        yield* next ? call(next.name, next.args, next.id) : done
        return
      }
      const task = options.messages.find(message => message.role === 'user' && /\[probe:/.test(textOf(message)))
      const key = /\[probe:([^\]]+)\]/.exec(textOf(task))[1]
      const test = cases.get(key)
      assert.ok(test)
      if (test.role) assert.ok(textOf(task).includes('<!-- scriptor-assignment:v1:{"bookId":"worker-fixture-book","chapter":3} -->'))
      try { verify(options, test) } catch (error) { test.verificationError = error.message; throw error }
      test.requests++
      test.childId = options.sessionId
      if (test.requests === 1) {
        test.entered.resolve()
        if (test.hold) await test.release.promise
        if (test.fail) throw new Error('controlled worker failure')
        for (const chunk of test.role ? call('write', { file_path: test.file, content: '---\n角色: 草稿\n版本: 1\n---\n# 试稿\n甲乙。' }) : call('pwsh', {})) yield chunk
      } else {
        const result = options.messages.filter(message => message.role === 'tool').at(-1)
        assert.equal(result.isError, Boolean(readOnly(test.role)))
        if (test.role && !readOnly(test.role)) {
          const feedback = options.messages.find(message => message.source?.kind === 'plugin:webnovel-draft-length')
          assert.ok(feedback)
          // This fixture intentionally omits identity: the actual writing child must see the diagnostic.
          assert.deepEqual(JSON.parse(textOf(feedback).split('\n')[1]).身份检查.状态, '需核对')
        }
        for (const chunk of done) yield chunk
      }
    }
  }
  service('llm').registerAdapter(['worker-fixture'], new Adapter())
  const main = await createPresetAgent(service('agents'), { sessionId: 'worker-main', meta: { cwd: workspace },
    agentOptions: { provider: 'worker-fixture', model: 'fixture' } })
  const workflowLog = []
  const workflowAgent = { get status() { return main.agent.status }, session: { header: main.agent.session.header,
    get seq() { return workflowLog.length }, eventAt: index => workflowLog[index] } }
  const readWorkflow = (target = workflowAgent) => workflow.readWithChildren(target, 'worker-fixture-book', undefined, undefined,
    (_parent, name, signal) => resolveWorkflowChild(ctx, main.agent, name, signal))
  const driveParent = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('native delegation turn timed out')) }, 10000)
    const off = ctx.on('agent/status', ({ agent, status }) => {
      if (agent !== main.agent || status !== 'idle') return
      clearTimeout(timer); off(); resolve()
    })
    main.agent.followup(createUserMessage({ content: [{ type: 'text', text: '执行本次受控委派。' }], source: { kind: 'user' } }))
  })
  const waitForWork = () => {
    const runtime = service('subagents')
    return typeof runtime.waitForTreeWork === 'function' ? runtime.waitForTreeWork(main.agent) : runtime.waitForChildren(main.agent)
  }
  const entries = (tools, agent) => registryRoots ? tools.getAll(agent) : tools.schemas(agent)
  const novelNames = () => entries(service('tools'), main.agent).map(tool => tool.name).filter(name => name.startsWith('novel_')).sort()
  const startCase = async (role, options = {}) => {
    const key = String(++serial)
    const test = { role, requests: 0, file: path.join(book, `草稿区/草稿/卷01-角色${key}/稿1.md`),
      entered: Promise.withResolvers(), release: Promise.withResolvers(), ...options }
    cases.set(key, test)
    const args = {
      ...(role ? { role, bookId: 'worker-fixture-book', chapter: 3 } : {}), description: '起草润色审读研究（标题不决定权限）',
      prompt: `[probe:${key}] 检查工具可用性并返回。`, ...(options.preset ? { agent_preset: options.preset } : {}),
    }
    test.callId = `workflow-${key}`
    if (options.protocol) {
      const before = main.agent.session.seq
      pendingRootCall = options.protocol === 'native'
        ? { id: test.callId, name: 'novel_delegate', args }
        : { id: test.callId, name: 'run_code', args: { code: registryRoots ? `inspect(await tools.novel_delegate(${JSON.stringify(args)}))` : `return await tools.novel_delegate(${JSON.stringify(args)})`, description: '受控PTC委派' } }
      await driveParent()
      const trace = main.agent.session.snapshotEvents().slice(before)
      const event = trace.find(event => options.protocol === 'native'
        ? event.type === 'tool/result' && event.data.message.toolCallId === test.callId
        : event.type === 'tool/ptc-dispatch' && event.data.name === 'novel_delegate')
      assert.ok(event, `missing ${options.protocol} receipt: ${JSON.stringify(trace.filter(item => item.type === 'tool/result').map(item => item.data.message.content))}`)
      const result = options.protocol === 'native' ? event.data.message : event.data
      assert.equal(result.isError, false)
      assert.match(result.content[0]?.text, /^started subagent /)
      assert.equal(event.data.meta?.kind, 'activation')
      test.childId = event.data.meta.subagentId ?? await resolveWorkflowChild(ctx, main.agent, event.data.meta.name)
      test.callId = options.protocol === 'native' ? test.callId : event.data.subCallId
      assert.equal(typeof test.childId, 'string')
      return test
    }
    // Non-driving calls use explicit parent records with the unmodified native
    // content/meta. The separate protocol checks below read actual AgentLoop logs.
    workflowLog.push({ type: 'tool/call', time: Date.now(), data: { callId: test.callId, name: role ? 'novel_delegate' : 'subagent', arguments: JSON.stringify(args) } })
    const result = await execute(main.agent, role ? 'novel_delegate' : 'subagent', args)
    workflowLog.push({ type: 'tool/result', time: Date.now(), data: {
      message: { role: 'tool', toolCallId: test.callId, content: result.content, isError: result.isError },
      ...(result.meta === undefined ? {} : { meta: result.meta }),
    } })
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.equal(result.value.kind, 'activation')
    assert.match(result.content[0]?.text, /^started subagent /)
    assert.throws(() => JSON.parse(result.content[0]?.text), 'native rendering must not be replaced with synthetic JSON')
    test.childId = result.value.subagentId ?? await resolveWorkflowChild(ctx, main.agent, result.value.name)
    assert.equal(typeof test.childId, 'string')
    return test
  }
  const finishCase = async test => {
    await waitForWork()
    await main.agent.whenIdle()
    assert.equal(test.requests, test.fail ? 1 : 2, test.verificationError)
    assert.ok(parentNotices.has(test.childId), 'the parent must receive the final completion notice')
    if (test.fail) assert.match(parentNotices.get(test.childId), /failed before it finished/)
    else assert.match(parentNotices.get(test.childId), /完成/)
    assert.equal(service('agents').get(test.childId), undefined, 'settled children release their live Agent')
    const { role } = test
    if (role) assert.equal((await readWorkflow(test.protocol ? main.agent : workflowAgent)).calls.find(call => call.id === test.callId)?.state, test.fail ? 'error' : 'success')
    assert.equal(fs.existsSync(test.file), Boolean(role && !readOnly(role)))
    return test
  }
  const runCase = async (role, options) => finishCase(await startCase(role, options))
  try {
    await check('原生委派按显式角色隔离规则与执行权限', async () => {
      assert.deepEqual(novelNames(), [...toolCatalog.production].sort())
      assert.equal(toolCatalog.business.length, 38)
      assert.equal(toolCatalog.conditional.length, 1)
      assert.equal(new Set(toolCatalog.production).size, 39)
      for (const role of Object.keys(labels)) await runCase(role)
      await runCase(undefined)
      // Same parent, overlapping starts: one role must not leak into its sibling.
      await Promise.all([runCase('drafting'), runCase(undefined), runCase('review')])
      {
        const review = await startCase('review', { hold: true })
        await review.entered.promise
        let checked = false
        const off = ctx.on('tools/execute', async (exec, next) => {
          if (exec.name === 'subagent' && exec.agent === main.agent) {
            await service('webnovelHost').refresh()
            const sibling = service('agents').get(review.childId)
            assert.ok(sibling)
            assert.ok(!entries(service('tools'), sibling).some(tool => tool.name === 'write'))
            assert.equal((await execute(sibling, 'write', { file_path: review.file, content: '不该写入' })).isError, true)
            checked = true
          }
          return next()
        })
        let drafting
        try {
          drafting = await startCase('drafting', { hold: true })
          await drafting.entered.promise
          assert.ok(checked)
        } finally { off(); review.release.resolve(); drafting?.release.resolve() }
        await finishCase(review)
        await finishCase(drafting)
      }
      assert.equal(shells, 2)
      await runCase('drafting', { preset: 'standard' })
      await runCase('review', { preset: 'standard' })
      await runCase(undefined, { preset: 'standard' })
      await runCase('review', { fail: true })
      const cancelled = await startCase('drafting', { hold: true })
      await cancelled.entered.promise
      assert.equal((await readWorkflow()).calls.find(call => call.id === cancelled.callId)?.state, 'running')
      service('subagents').interrupt(cancelled.childId, { kind: 'ancestor', agent: main.agent })
      cancelled.release.resolve()
      await waitForWork()
      await main.agent.whenIdle()
      assert.equal((await readWorkflow()).calls.find(call => call.id === cancelled.callId)?.state, 'stopped')
      assert.equal(fs.existsSync(cancelled.file), false)
      assert.match(parentNotices.get(cancelled.childId), /was stopped before it finished/)
      assert.equal((await execute(main.agent, 'pwsh', {})).isError, false)
      const native = service('tools').get('subagent', main.agent)
      const writing = service('tools').get('novel_delegate', main.agent)
      for (const key of Object.keys(native.parameters.properties)) assert.deepEqual(writing.parameters.properties[key], native.parameters.properties[key])
      assert.equal(entries(service('tools'), main.agent).filter(tool => tool.name === 'subagent').length, 1)
      assert.equal((await execute(main.agent, 'novel_delegate', { role: 'research', prompt: '不可创建', description: '非法角色' })).isError, true)
      report.workerPolicy = { explicitRoles: 5, ordinaryUnchanged: true, concurrentSiblings: true, nativeSchemaPreserved: true,
        independentPreset: true, explicitBookChapterPreserved: true, nativeWorkflowLifecycle: true, activationThenCompletion: true, failedCompletion: true, cancelledWithoutWrite: true,
        tools: { business: toolCatalog.business.length, conditional: toolCatalog.conditional.length, registered: novelNames().length } }
    })
    await check('真实AgentLoop与PTC日志保留委派文本、元数据和独立生命周期', async () => {
      const native = await startCase('review', { hold: true, protocol: 'native' })
      await native.entered.promise
      assert.equal((await readWorkflow(main.agent)).calls.find(call => call.id === native.callId)?.state, 'running')
      native.release.resolve(); await finishCase(native)
      {
        let created = 0, guarded = 0
        const offCreated = ctx.on('agent/created', () => { created++ })
        const offGuard = service('tools').guard(exec => {
          if (exec.agent === main.agent && exec.name === 'subagent') { guarded++; return '原生委派守卫拒绝探针' }
        })
        try {
          const before = main.agent.session.seq
          const id = `denied-native-${++serial}`
          pendingRootCall = { id, name: 'novel_delegate', args: { role: 'review', description: 'native denial probe', prompt: 'must not start' } }
          await driveParent()
          const result = main.agent.session.snapshotEvents().slice(before).find(item => item.type === 'tool/result' && item.data.message.toolCallId === id)
          assert.equal(result?.data.message.isError, true)
          assert.match(JSON.stringify(result.data.message.content), /原生委派守卫拒绝探针/)
          assert.equal(guarded, 1)
          assert.equal(created, 0)
        } finally { offGuard(); offCreated() }
      }
      // As in the existing PTC host probe, only the program sandbox is controlled.
      // Registry dispatch, durable events, child creation and policies are native.
      if (!registryRoots) ctx.provide('ptcRuntime', {
        language: 'typescript', isolation: 'in-process-fixture', executionInstructions: '',
        resolve: request => ({ ...request, cwd: request.cwd ?? workspace, timeoutMs: null }),
        async run(spec) {
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
          try {
            const value = await new AsyncFunction(...spec.bindings.map(binding => binding.global), spec.program)(...spec.bindings.map(binding => binding.functions))
            return { logs: [], ...(value === undefined ? {} : { value }) }
          } catch (error) { return { logs: [], error: { kind: 'exception', message: String(error) } } }
        },
      })
      if (registryRoots) assert.equal(service('ptcRuntime').isolation, 'process')
      const rootPackage = registryRoots ? '@deepseek-ai/dsh-tool-registry-ptc' : '@deepseek-ai/dsh-tool-executor-ptc'
      const ptcHost = await import(host ? pathToFileURL(host.entry(rootPackage)).href : rootPackage)
      const { mountWritingPtcRoot } = await import(pathToFileURL(path.join(root, 'lib/webnovel.mjs')).href)
      const rejectedProgram = async beforeReply => {
        const before = main.agent.session.seq
        const id = `denied-${++serial}`
        pendingRootCall = { id, name: 'run_code', beforeReply, args: {
          code: registryRoots
            ? 'inspect(await tools.novel_delegate({role:"review",description:"denial probe",prompt:"must not start"}))'
            : 'return await tools.novel_delegate({role:"review",description:"denial probe",prompt:"must not start"})',
          description: '验证撤权',
        } }
        await driveParent()
        const result = main.agent.session.snapshotEvents().slice(before).find(item => item.type === 'tool/result' && item.data.message.toolCallId === id)
        assert.equal(result?.data.message.isError, true)
        return result.data.message
      }
      if (registryRoots) {
        const stock = main.agent.ctx.inject(['tools', 'systemPrompt', 'ptcRuntime'], scope => {
          const registry = new ptcHost.PtcToolRegistry(scope, { name: 'run_code' })
          registry.mountRoot()
          assert.ok(!registry.bindings(main.agent).some(tool => tool.name === 'novel_delegate'))
        })
        await stock.await()
        assert.ok(service('tools').get('run_code', main.agent), `stock PTC did not mount: ${stock.state}, worker runtime ${Boolean(main.agent.ctx.get('ptcRuntime'))}`)
        await rejectedProgram()
        await stock.dispose()
      }
      const mode = main.agent.ctx.inject(['tools', 'systemPrompt', 'ptcRuntime'], scope => {
        if (registryRoots) return mountWritingPtcRoot(scope, {})
        scope.tools.setExecutor(new ptcHost.PtcExecutor(scope))
      })
      try {
        if (registryRoots) await mode.await()
        if (registryRoots) assert.deepEqual(entries(service('tools'), main.agent).map(tool => tool.name), ['run_code'])
        const ptc = await startCase('review', { hold: true, protocol: 'ptc' })
        await ptc.entered.promise
        assert.equal((await readWorkflow(main.agent)).calls.find(call => call.id === ptc.callId)?.state, 'running')
        ptc.release.resolve(); await finishCase(ptc)
        {
          let created = 0, guarded = 0
          const offCreated = ctx.on('agent/created', () => { created++ })
          try {
            const offGuard = service('tools').guard(exec => {
              if (exec.agent === main.agent && exec.name === 'subagent') { guarded++; return '写作委派拒绝探针' }
            })
            try {
              const denied = await rejectedProgram()
              assert.match(JSON.stringify(denied.content), /写作委派拒绝探针/)
              assert.equal(guarded, 1)
            } finally { offGuard() }
            await toggle('subagent-tool', true)
            try { await rejectedProgram() } finally { await toggle('subagent-tool', false) }
            await rejectedProgram(async () => {
              await toggle('subagent-tool', true)
              await toggle('subagent-tool', false)
            })
            assert.equal(created, 0)
          } finally { offCreated() }
          report.workerPolicy.ptcAuthorization = { realNode: Boolean(registryRoots), nativeGuard: true, ptcGuard: true, removed: true, staleStep: true, deniedChildren: created }
        }
      } finally {
        await mode.dispose()
        // Executor teardown intentionally leaves an unavailable selection;
        // the fixture explicitly returns this parent to native execution.
        if (registryRoots) {
          const { NativeToolRegistry } = await import(host ? pathToFileURL(host.entry('@deepseek-ai/dsh-tool-registry-native')).href : '@deepseek-ai/dsh-tool-registry-native')
          main.agent.ctx.tools.setRoot(new NativeToolRegistry())
        } else {
          const { NativeToolExecutor } = await import(host ? pathToFileURL(host.entry('@deepseek-ai/dsh-tool-executor-native')).href : '@deepseek-ai/dsh-tool-executor-native')
          main.agent.ctx.get('tools').setExecutor(new NativeToolExecutor(main.agent.ctx))
        }
      }
      report.workerPolicy.nativeDurableReceipts = { native: true, ptc: true, renderedTextPreserved: true }
    })
    await check('委派工具随原生入口和插件装卸且角色可恢复', async () => {
      await toggle('subagent-tool', true)
      assert.equal(service('tools').get('novel_delegate', main.agent), undefined)
      assert.deepEqual(novelNames(), [...toolCatalog.business].sort())
      await toggle('subagent-tool', false)
      assert.ok(service('tools').get('novel_delegate', main.agent))
      assert.deepEqual(novelNames(), [...toolCatalog.production].sort())
      const test = await startCase('review', { hold: true, preset: 'standard' })
      await test.entered.promise
      assert.equal(test.requests, 1)
      assert.equal(parentNotices.has(test.childId), false, 'startup is not completion')
      const child = service('agents').get(test.childId)
      assert.ok(child)
      await toggle('webnovel', true)
      assert.deepEqual(novelNames(), [])
      const callsBeforeDisable = shells
      const unavailable = registryRoots ? 'TOOL_REGISTRY_UNAVAILABLE' : 'TOOL_EXECUTOR_UNAVAILABLE'
      await assert.rejects(execute(child, 'pwsh', {}), error => error.code === unavailable)
      await assert.rejects(service('systemPrompt').assemble({ agent: child, scope: child }), error => error.code === unavailable)
      assert.equal(shells, callsBeforeDisable)
      await toggle('webnovel', false)
      assert.deepEqual(novelNames(), [...toolCatalog.production].sort())
      assert.equal((await execute(child, 'pwsh', {})).isError, true)
      assert.equal((await execute(child, 'write', { file_path: test.file, content: '不应写入' })).isError, true)
      assert.equal((await execute(child, 'read', { file_path: path.join(book, '作品契约/契约.md') })).isError, false)
      const restoredPolicy = await service('systemPrompt').assemble({ agent: child, scope: child })
      assert.ok(restoredPolicy.sections.find(section => section.name === 'webnovel.worker-policy')?.text.includes('【当前角色：审读】'))
      test.release.resolve()
      await finishCase(test)
      await service('sessionPersistence').flush()
      await ctx.fiber.dispose()
      const restarted = await settingsProfile.start('worker-restart')
      try {
        const parent = await resumePresetAgent(restarted.get('agents'), { resumeSessionId: 'worker-main' })
        const saved = await restarted.get('agents').resume({ parentAgent: parent.agent, resumeSessionId: test.childId,
          setup: async scope => { await scope.get('agentPresets').mount(scope, 'standard') },
        })
        const assembly = await restarted.get('systemPrompt').assemble({ agent: saved.agent, scope: saved.agent })
        const section = assembly.sections.find(item => item.name === 'webnovel.worker-policy')
        assert.ok(section.text.includes('【当前角色：审读】'))
        assert.equal(section.text.includes('最多一次篇幅调整'), false)
        assert.equal(entries(restarted.get('tools'), saved.agent).some(tool => tool.name === 'write'), false)
        report.workerPolicy.restoredRole = true
      } finally { await restarted.fiber.dispose() }
    })
  } finally { offShell() }
}
