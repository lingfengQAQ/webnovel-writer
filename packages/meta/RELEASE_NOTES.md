# 完整版8.4.6

- 包含同版写作工作台与检索增强。
- 安装 `@linfengqaqtat/dsh-scriptor-full@8.4.6` 会取得同版主包和检索，不与单装入口重复启用。
- DSH范围 `>=0.3.0-rc.1 <0.4.0-0`；插件包与 CLI 统一要求 Node.js `^24.22.3 || >=26.13.1`（桌面端内置 Node 24.22.3），不再向下兼容 DSH `0.2.x`（0.2.2-rc.1–0.2.3-alpha.4 请固定 8.4.5，更早版本见安装文档对应表）。
- 适配 DSH `0.3.0-rc.1` 执行宿主字段（`exec.host` / `ToolCallParent.host`）、Cordis `4.2.0`、React 19 与新版写作预设，并剔除旧 `0.2.x` 兼容层。
- 保留可选 `@linfengqaqtat/dsh-scriptor/ptc` 入口、原生 `models`/`desktopFiles` 远程接口与千章关系星团。
- 先备份并按维护诊断处理；安装不自动迁移书稿或历史索引。旧版本准备的待定稿包须重新准备、重新核对。
- full与单独安装写作/检索二选一。桌宠独立可选，同步升级至 DSH 0.3.0-rc.1 与 React 19。
