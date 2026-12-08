# 完整版8.4.5

- 包含同版写作工作台与检索增强。
- 安装 `@linfengqaqtat/dsh-scriptor-full@8.4.5` 会取得同版主包和检索，不与单装入口重复启用。
- DSH范围 `>=0.2.2-rc.1 <0.3.0-0`；插件包要求 Node.js `>=24.21.0`，开发基线为 0.2.3-alpha.4（桌面端内置 Node 24.22.3，其 CLI 需 `^24.22.3 || >=26.13.1`），并保持 0.2.2-rc.1–0.2.2-rc.5 运行时向下兼容（CLI 需 `>=24.21.0`，桌面端内置 `24.21.0`）。
- 修复 #225（移除对已删包 `dsh-tool-executor-native` 的顶层静态导入）与 #224（补齐 `ToolExecutionPipeline` `source` 参数并适配 `ToolCallParent`）。
- 同步支持 React 19、新版 `models`/`desktopFiles` 远程接口及可选 `@linfengqaqtat/dsh-scriptor/ptc` 入口。
- 先备份并按维护诊断处理；安装不自动迁移书稿或历史索引。旧版本准备的待定稿包须重新准备、重新核对。
- full与单独安装写作/检索二选一。桌宠独立可选，同步 React 19 与兼容版本。
