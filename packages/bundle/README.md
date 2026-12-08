# Webnovel Writer · 网文写作工作台

Scriptor 8.4.5 适配 DSH 0.2.3-alpha.4（并向下兼容 `0.2.2-rc.1`–`0.2.2-rc.5`）。安装范围为 `>=0.2.2-rc.1 <0.3.0-0`，插件包要求 Node.js `>=24.21.0`（DSH `0.2.3-alpha.4` CLI 需 `^24.22.3 || >=26.13.1`，桌面端自带运行时）；实际验证按具体版本记录。

[产品主页](https://lingfengqaq.github.io/webnovel-writer/) · [新手教程](https://lingfengqaq.github.io/webnovel-writer/docs/beginner.html)

> Scriptor 8.4.5 配套 **DSH 0.2.3-alpha.4**（同时兼容 `0.2.2-rc.1`–`0.2.2-rc.5`）。旧格式先备份并使用书仓维护预览，按明确批准执行升级。

DSH 插件 `@linfengqaqtat/dsh-scriptor` 提供写作工作台。8.4.5包含12个写作与维护技能和八个脚本入口。
Scriptor 插件包要求 Node.js `>=24.21.0`；使用 CLI 时 DSH `0.2.3-alpha.4` 要求 `^24.22.3 || >=26.13.1`，`0.2.2-rc.1`–`0.2.2-rc.5` 需 `>=24.21.0`（桌面端自带运行时）。DSH 最低兼容版为 0.2.2-rc.1。许可证 GPL-3.0-only。

## 安装

在 DSH 0.2.3-alpha.4 桌面端（或兼容的 `0.2.2-rc.5` 桌面正式版）侧栏打开“插件 → 添加插件”，输入 `@linfengqaqtat/dsh-scriptor@8.4.5`，核对后安装并应用变更。桌面端自带运行时，不需要另外安装 Node/pnpm。

以下是进阶用户创建独立 Web profile 的方式，不用于桌面端保留的 `desktop` profile：

```powershell
dsh --profile webnovel --from-default-profile web --dump-config
dsh plugin --profile webnovel add @linfengqaqtat/dsh-scriptor@8.4.5
dsh --profile webnovel --host 127.0.0.1 --port 6104 --no-open
```

通过该进程输出的带 token 链接打开页面。新建对话并选择 **写作模式**，随包技能在该模式下自动发现，无需设置技能目录。
不要同时启用旧开发 file patch 与正式安装入口。模型与凭据在宿主设置中配置。
嵌入提供方 `@linfengqaqtat/dsh-scriptor-retrieval` 是可选的独立包，提供语义检索增强。
可执行 `dsh plugin --profile webnovel add @linfengqaqtat/dsh-scriptor-retrieval@8.4.5` 添加嵌入提供方。也可改用同版full统一安装二者，不要重复启用单包与full。

## 更新与卸载

先停止指定 profile 的运行实例，再安装目标精确版本并重启（本版为 `@linfengqaqtat/dsh-scriptor@8.4.5`）。
卸载后可执行上面的安装命令重装：

```powershell
dsh plugin --profile webnovel remove @linfengqaqtat/dsh-scriptor
dsh --profile webnovel --dump-config
```

卸载插件不会删除作品书仓。安装不需要源码、安装时构建或 npm 账号。tarball 放在无空格目录，并核对对应 Release 提供的 SHA256。首次下载宿主依赖仍可能需要网络。

## 8.4.5 更新与旧项目升级

本版将开发基线升级至 DSH 0.2.3-alpha.4（修复 #225 启动报错与 #224 写入管道错误，适配 React 19、`ToolCallParent` 及新版远程接口，并提供可选 `@linfengqaqtat/dsh-scriptor/ptc` 入口），同时保持对 `0.2.2-rc.1`–`0.2.2-rc.5` 的运行时兼容。旧版本准备的待定稿包须重新准备、重新核对，再提交定稿。旧格式先备份、检查并预览整仓升级；安装不自动迁移书稿或对话。

编辑器支持选区/右键改写、续写、审读批注及行内采纳，采纳后还需保存。教程见 [新编辑器图文说明](https://github.com/lingfengQAQ/webnovel-writer/blob/v8/docs/user/editor.md)。

**旧项目升级后请补充并确认作品契约的章节篇幅**：保留“阅读体验与情绪承诺”原内容，追加目标汉字数与宽松上下限，经原契约工具保存确认。未配置仍可使用，但不启用范围核对。脚本按实际正文汉字数检查，越界沿原文本规范发现项处置，不增加审批步骤。见 [升级与备份](https://github.com/lingfengQAQ/webnovel-writer/blob/v8/docs/user/upgrade-backup.md)。

本次检索与桌宠同步兼容版本与 React 19，安装仍可选；full 聚合主包和检索，不包含桌宠，不与单包入口重复安装。

## 公开文档

当前主包 8.4.5。完整的安装、配置、首章和备份教程见 [公开使用文档](https://github.com/lingfengQAQ/webnovel-writer/tree/v8/docs/user)。

第三方组件的原始声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，许可证文本随包放在 licenses/。源码及校验和由对应的 GitHub Release 提供。

参考小说拆解：支持作者自备 TXT/EPUB，先预检和登记来源，再选择范围并核对配置模型服务的处理许可；渐进拆解、断点恢复与版本校验。机制留在参考库，新点子通过固定版本引用进入灵感池，旧条目兼容。参考原文不随包提供，不下载或处理 DRM。
