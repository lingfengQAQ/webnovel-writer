# 完整版8.4.7

- 包含同版写作工作台与检索增强。
- 安装 `@linfengqaqtat/dsh-scriptor-full@8.4.7` 会取得同版主包和检索，不与单装入口重复启用。
- **适用 DSH 版本**：DSH `0.4.0-alpha.1`（兼容范围 `>=0.4.0-alpha.1 <0.5.0-0`）；插件包与 CLI 统一要求 Node.js `^24.22.3 || >=26.13.1`（桌面端内置 Node 24.22.3），不再向下兼容 DSH `0.3.x`（DSH `0.3.x` 请固定 `8.4.6`，更早版本见安装文档对应表）。
- 适配 DSH `0.4.0-alpha.1` 工作区多目录环境（`workspaceRegistry.environments`）、Cordis `:` 关联服务键名、React 19、移除 `workflow` 后的新版写作预设与 `apply_patch` 写保护门禁。
- 保留可选 `@linfengqaqtat/dsh-scriptor/ptc` 入口、原生 `models`/`desktopFiles` 远程接口与千章关系星团。
- DSH 0.4 会将工作区存储升级为 v3 并写入 `environment/change`，运行过的 profile 无法直接退回 0.3 打开；升级前先备份原 profile 与作品，安装不自动迁移书稿或历史索引。旧版本准备的待定稿包须重新准备、重新核对。
- full与单独安装写作/检索二选一。桌宠独立可选，同步升级至 8.4.7（适配 DSH 0.4.0-alpha.1 与 React 19）。
