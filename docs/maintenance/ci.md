# CI 维护与失败排查

## 检查分工

- `v8-policy` 在 Linux（Node 24.22.3）执行完整公开历史扫描、版本、audit、lint 和发行脚本测试。
- Windows 的 Node 24.22.3（与 DSH `0.2.3-alpha.4` 桌面端内置运行时同版）执行四个互不重叠的测试分片，覆盖全部包测试。每个 worker 保持文件隔离，单台最多两个测试进程；构建、类型和实包检查作为独立任务并行执行。
- `v8-required` 必须同时等待 policy、全部 Windows 24.22.3 分片及 Linux 构建/全量测试成功。已移除独立的 macOS 观察任务。
- 标签发行校验同一提交已在 `v8` 通过 `v8-required` 后直接执行校验、打包、四包干净安装与创建草稿，不再重跑重复的四分片测试。`ci-workflows.test.mjs` 使用真实 Vitest 文件发现与分片器核对完整性。
- 诊断附件上传失败仅提示，不推翻已完成检查。生成许可证仅换行变化复用发行器原有校正，内容差异仍失败；API错误、测试超时、公开内容、漏洞、构建和安装失败继续阻断。

## 依赖公告修补（2026-10-06）

Pages 发布前的 audit 命中 `source-map-js` 的高危公告 [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q)。该依赖来自 Vitest → Vite → PostCSS。工作区为 `<1.2.2` 增加精确 `1.2.2` 覆盖并更新锁文件，避免继续解析到有漏洞的版本；未降低 audit 门槛，也未更改产品包版本。修补后重新执行冻结安装、构建与测试。

## 历史失败复盘（2026-10-04）

审查范围为当时可获取的 56 次 v8 CI、14 次 Release、7 次 npm 工作流，并检查失败后重跑成功的早期 attempt。

| 类别 | 证据与处理 |
| --- | --- |
| 补偿测试超过 15 秒 | [8.1.0 发布](https://github.com/lingfengQAQ/webnovel-writer/actions/runs/37133126010) 两次 attempt，以及 [preview.7](https://github.com/lingfengQAQ/webnovel-writer/actions/runs/36428968244) 都命中 `retcon-retry-receipt.spec.ts`。现复用一次真实建书准备，各用例完整复制为独立书仓和 Git 历史；断言、用例数和超时保持原值。 |
| Windows 测试进程意外退出 | [8.1.1 首次发行测试](https://github.com/lingfengQAQ/webnovel-writer/actions/runs/37191335305) 与历史三次 attempt 出现 `Worker exited unexpectedly`。日志不足以证明具体原生崩溃原因；不把重跑成功当作根治。新增父进程检查点与 Node fatal report，继续保留失败语义。 |
| npm 接收上传但版本尚不可见 | [8.1.1 npm 发布](https://github.com/lingfengQAQ/webnovel-writer/actions/runs/37192544632) 与多次历史发布均超过原来的短轮询窗口。现把提交和验证分阶段；尚未就绪保留 draft，待可见后使用 `phase=verify`，不重传原件。 |
| 旧路径、权限、包名或错误契约 | 早期包括 Windows 短路径、隔离安装权限、未发布依赖名、旧宿主错误格式和许可证行尾。对应修复已进入基线；相关检查继续保留，不能把这些真实错误一概归为超时。 |

## 诊断材料

Windows CI 和发行测试保存 `.tmp/ci/` 为带 Node 版本、分片及 attempt 标识的 artifact，保留 14 天：

- `results.json`：具体用例、失败与耗时。
- `progress.json`：父进程记录已完成、正在运行和尚未启动的文件；worker 意外退出时仍可定位最后文件。
- `workers.jsonl`：在固定版本的 Vitest fork 实现外记录真实退出码、信号及是否受控停止；不改变启动、终止、隔离或失败规则。进度同时记录最后活动用例，并把未处理错误标为失败，不能只看 Vitest JSON 中的 `success` 字段。

进程意外结束时，IPC 的 `disconnect` 可能先于 `exit` 到达，Vitest 随后会调用 `stop()` 清理。诊断器在停止请求前发现 IPC 断开时保留异常标记，避免把后续清理误记为计划停止；正常停止仍记为计划停止。真实进程夹具同时验证异常终止非零失败和普通退出，两种情况都不能省略。
- `loader.json`：真实宿主夹具的阶段及检查结果。
- Node fatal report：仅在 Node 能捕获的致命错误时生成，启用 `--report-exclude-env`，不记录环境变量。没有报告不能证明没有原生崩溃。

失败时先看具体断言及最后活动文件，再确定是否是测试进程异常或外部服务等待。不要全局提高超时、跳过失败断言或自动重试整个测试套件。需要重跑时保留原 attempt 的材料。

本次优化的首轮 Node 22 验证抓到了新夹具中 `fs.cpSync` 的 Windows 原生访问冲突（`0xC0000005`）。复制已改用目录遍历与独立 `copyFileSync`，不跟随链接；完整 30 项补偿测试在 Node 22 通过。此定位只针对该复现，不将历史所有 worker 退出都归为同一原因。Vitest 升级须运行真实 worker 终止夹具，确认退出证据和非零失败状态仍有效。

## 提速证据与边界

同机、同一公开树（643 文件、48 个提交）的完整历史扫描，批量读取 Git 对象后约从 92.6 秒降到 4.8 秒；仍逐提交检查所有路径、模式，并校验每个唯一 blob。每批约 8 MiB、单个对象保留原 16 MiB 上限，二进制按 Git 声明的字节数解析。

补偿测试的 30 个用例，在最终逐文件复制与退出诊断实现下，同机 Node 24 约从 112 秒降到 85.5 秒，最慢单项约从 7.1 秒降到 5.5 秒；Node 22 完整运行约 66 秒。测量包含本机负载，不保证每次 CI 都有相同比例；最终耗时以工作流记录与 artifact 对比为准。

PR、合入及 tag 的事件级检查仍保留；尚未引入跨提交的成功结果复用。减少重复的发行测试和单次扫描，不等于省略实际安装、包完整性或跨版本检查。
