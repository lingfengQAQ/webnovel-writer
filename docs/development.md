# 从公开源码开发

使用 Node 24.22.3、pnpm 11.27.1。当前 v8 源码以 DSH `0.3.0-alpha.1` 和 Cordis `4.2.0-alpha.4` 为开发基线，兼容 `0.2.3-alpha.4` 和 `0.2.2-rc.1` 至 `0.2.2-rc.5`。新版 DSH CLI 要求 Node.js `^24.22.3 || >=26.13.1`。四个插件包的 Node.js 下限仍为 `24.21.0`，以支持旧版桌面端。无需私人任务文件或原书。

[兼容配置](../dsh-baseline.json) 中的 `source` 和 `registry` 固定开发版本，`publishedGuide` 记录已发布安装指南对应的版本组合。打包版本变更后，文档检查自动使用新 SDK 版本。用 `pnpm release:smoke <主包.tgz> --host-version <版本号>` 在指定的 `validationSources` 版本上做隔离安装测试。

```text
git clone --branch v8 --single-branch https://github.com/lingfengQAQ/webnovel-writer.git
cd webnovel-writer
pnpm install --frozen-lockfile
pnpm lint
pnpm test
pnpm test:release
pnpm build
pnpm --filter @linfengqaqtat/dsh-scriptor typecheck
pnpm --filter @linfengqaqtat/dsh-scriptor dump-config-check
pnpm --filter @linfengqaqtat/dsh-scriptor pack-check
pnpm check:public
```

常规检查使用合成夹具与固定响应，无需 API key。`SCALE_BENCH=1` 的容量测试和真实模型评测单独运行，不是普通 PR 的前提。大规模容量报告写入 `.tmp/scale-benchmark/`。

## 目录

| 目录 | 职责 |
| --- | --- |
| packages/core | 书仓、状态推导、规划、账本、记忆、检索、导出与安全写入 |
| packages/bundle | 宿主接线、原生客户端、随包技能和打包 |
| packages/drafting、review、polish | 写稿、审读和修改相关实现 |
| packages/embedding-provider | 独立可选模型提供方与原生设置 |
| scripts/release | 公开源码检查、版本、许可证、发行与安装验收 |

当前源码的工具数量、条件注册和完整名称见 [工具清单](tool-catalog.md)。完整写作环境为 38 个业务工具加 1 个条件委派工具，共 39 个。

阅读 [书仓契约](book-format.md) 后修改涉及数据的代码。变更行为带回归测试，文件写入复用现有事务、路径和作者授权通道。

安装已构建的 DSH 后，可使用 `packages/bundle/scripts/start-local.mjs`，传入该 CLI 的实际 `lib/bin.js` 路径；启动器动态生成本机 patch，不需要仓库里的绝对路径文件。开发用 patch 与正式安装入口不要同时启用。

发行构建只内联项目实现和普通依赖，Cordis/DSH/React 等宿主共享模块保留 peer 身份。构建生成原始第三方声明，并通过实际 tarball 检查证明随包内容。

提交前查看 [CONTRIBUTING](../CONTRIBUTING.md)。主线只合入审阅后的 PR；首次发行和后续更新见 [发行说明](maintenance/releasing.md)。
