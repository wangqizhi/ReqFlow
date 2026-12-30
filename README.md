# ReqFlow · 需求流

把想法整理成可执行需求，交给 AI 编码，再把实现结果带回人工验证。

ReqFlow 2.0 是面向个人开发者的 Windows 桌面工作台，使用 Go/MyGO 后端、系统 WebView2 和 React 界面。它把多项目需求管理、Prompt 生成、AI 需求讨论、项目文件浏览和 Git 操作放在同一个应用中，也提供 CLI 与 Agent 插件，方便编码助手读取需求和回写实现结果。运行时不包含 Node 或 Electron。

核心需求管理在本机运行，无需登录。AI 调用、远程 Git 操作和远程备份需要联网及相应配置。当前源码版本见 [package.json](package.json)，各版本更新说明见 [更新日志](CHANGELOG.md)。

[2.0 安装升级与绿色版说明](docs/mygo-portable.md)。新版安装器沿用原安装位置与数据标记，仅清理明确的旧 Electron/Node 组件，保留旧工作区、图片、AI 设置和用户文件。

主窗口右上角提供最小化、最大化／还原和关闭按钮。

本地项目的终端默认提供一个 PowerShell 标签。点击终端栏的「+」可在项目目录新建 PowerShell 标签。关闭额外的 PowerShell 或指派终端会停止该标签中的进程。发布和默认 PowerShell 标签可收起。聊天模式可在底部停靠或在聊天区展开同一终端。

聊天模式下，右键本地项目可选「在编辑器中打开」，直接用 VS Code 打开该目录；选择「在 CLI 中打开」时可在浮层中切换要启动的 CLI（默认选中项目设置的 CLI，支持双击直接打开）。外部 CLI 优先使用系统标准终端应用启动：Windows 优先以独立窗口打开 Windows Terminal（未安装时回退传统控制台），macOS 使用 Terminal.app 打开独立窗口，关闭其中一个窗口时其他项目的 CLI 可以继续运行。

外部 CLI、内嵌 PowerShell 和通过 PowerShell 指派的交互 CLI 优先使用 PowerShell 7，未安装时使用 Windows PowerShell。终端在底部、聊天区和独立窗口之间切换时沿用同一会话，按原始行列数恢复历史输出，并在显示后重新聚焦输入区。

重启 ReqFlow 后，「执行中」总览、项目执行中列表和聊天排期表都可点击「恢复」。Codex、Claude Code、Pi、Antigravity、DeepSeek Harness 和 ZCode 使用本机保存的原对话和领取记录继续执行，完成后可由原 Agent 转入待验证。ZCode 的恢复结果显示在任务日志中。若本机缺少原对话或领取记录，界面会显示原因，可通过「释放任务」回到排期。

所有交互终端（包括 PowerShell 与各 Agent 指派终端）均统一优化了中文输入法处理：组字期间由输入法完整接管按键并跟随终端光标与主题渲染预览，提交后自动清理隐藏输入缓冲，避免出现多字、漏字、残留拼音、多余空格及非组字状态下退格失效。顶栏「用量与余额」中的订阅额度按周期由短到长显示，例如先显示 5 小时额度，再显示每周额度。

## 下载与安装

前往 [GitHub Releases](https://github.com/wangqizhi/ReqFlow/releases) 下载已发布的 Windows x64 安装包：

| 文件 | 用途 |
| --- | --- |
| `ReqFlow-Setup-<版本>.exe` | 向导安装，可选择安装位置与数据目录 |
| `SHA256SUMS-<版本>.txt` | 安装包 SHA256 校验值 |

安装版的数据目录由安装向导选择，默认 `%APPDATA%\ReqFlow`。便携版移动时应一起移动 `data/`。升级或迁移前，可在应用中导出完整备份。

## 从记录想法到验证归档

1. **创建项目**：填写项目背景和交付要求，可关联本地目录、通过免密 SSH 绑定远程目录，或配置 GitHub/GitLab 仓库拉取本地文件。项目可以按文件夹分组，通过置顶与鼠标拖拽排序。
2. **记录需求**：在需求池填写说明，选择新需求、优化或修复，以及 P0–P2 优先级；可补充验收条件、排期日期、参考图片与交付引导。
3. **安排开发**：选择本轮需求进行排期，生成包含背景、需求、验收要求与交付指引的 Prompt，交给编码助手。Agent/CLI 也可以读取已提交的批次。
4. **提交验证**：实现完成后转入待验证，人工通过后归档。未通过时可在回退说明里按 Ctrl+V 粘贴截图，预览后随说明退回，截图与问题会带入后续 Prompt。实验室打开「指派」后，单条与整个列表的提交验证浮层都可以逐条指派 Codex / pi / Claude Code 在交互终端执行，或由 DeepSeek Harness 在常驻交互终端、ZCode 在只读任务日志中执行，终端可收起、重新打开或最大化到独立窗口。
5. **继续迭代**：归档需求可以重新打开，历史排期可在归档中的「批次历史」查看。

应用保留需求版本、批次快照和验证记录，便于追踪多轮开发。需求可以迁移到其他项目，排期支持日期筛选。

聊天模式的开关保存在本机，重启后恢复上次选择。展开需求池、排期表或待验证后，首行提供全选和批量操作，支持 Shift 连选，切换筛选后保留其他条目的勾选。排期表按选中条目显示「批量退回」或「批量释放」，切换类型时清除另一类勾选。待验证可批量通过，确认后归档。卡片顶部在「执行中」旁实时显示已执行时间，详情与任务按钮保持同一行。

「设置 → Local Agent」支持单独更新 CLI 或一键更新已安装且提供自动更新的 CLI。各卡片分别显示处理状态和结果，Antigravity 使用 `agy update`，默认安装的 ZCode 桌面版可以通过 WinGet 更新随附的 CLI。

聊天消息、输入区、需求附件、退回说明及项目浏览中的截图均可点击预览。点击大图可切换原始大小与适应窗口，按 Esc 或点击空白处关闭。AI 整理需求时，未指定类型和优先级默认按新功能、P1 处理。

聊天模式中，聊天区顶部固定展示项目背景与关键信息栏（支持就地点击编辑项目背景、一键打开项目设置或守则，并可按需收起/展开）。按 Enter 或点击「创建需求」按默认配置保存正文和图片，不调用 AI。Shift+Enter 换行，点击「发送AI」继续对话。直接计入聊天区的需求卡片按阶段显示图标、配色、编号与实时状态，状态发生变更（如排期、执行中、待验证、已归档或退回）时及时更新并自动移至聊天区底部，同时记录状态变更轨迹；会话中存在多条直接需求时，聊天区顶部展示置顶状态概览条，可按状态计数一键定位对应需求。聊天卡片可直接排期或确认删除，已排期的需求可先退回需求池，点击卡片正文定位到 Flow，展开查看完整内容与退回说明。需求池支持迁移、延迟/取消延迟和确认删除，需求池和排期表中点击可编辑条目的正文即可编辑；仅项目引导词正文变化时提示重新排期，退回排期不会触发提示；待验证卡片同行展示验证版本且不产生额外换行。右键项目名称可打开「项目设置」。

待验证分组的「审阅」按当前筛选和列表顺序展示需求，提供「文件对比」按钮查看 Git 文件变更，并在顶部突出展示回退后的未解决新问题与开发完成说明。「下一个」保留待验证状态，「通过」直接归档，「回退」可填写问题并选择退回需求池或排期表。处理成功后自动显示下一条。

聊天模式的 Flow 识别到发布脚本后即可点击「发布」。有待验证需求时先确认，全部发布过时显示「重新发布」。没有待验证需求时直接运行发布脚本。

待验证需求未通过或归档需求重新打开时，默认退回排期表，并将本次原因带入下一轮 Prompt。需要先调整需求内容时，可以选择「退回需求池」。聊天模式的排期表支持单条释放执行中的任务，也可勾选多条批量释放。释放后的任务可重新指派或领取；使用原运行记录提交完成会被拒绝。

从 AI 需求工作台或聊天模式加入需求池的条目只保存已明确的需求范围，验收条件留空。需要确认的问题留在对话中。终端最大化后切回「聊天」再指派任务时，新会话仍在「终端」标签中打开。

在「设置 → Local Agent」可为 Codex、Antigravity、ZCode 和 DeepSeek Harness 开启「观测用量」，在「设置 → AI 供应商」可为 API 型配置开启「观测用量」。顶栏「聊天模式」按钮左侧的用量图标会打开用量与余额浮层，打开时先显示最近一次的查询结果并在后台同时刷新全部条目，也可手动刷新。Codex 和 Antigravity 使用本机 CLI 登录状态，ZCode 使用本机环境变量 `ZAI_API_KEY` 并可选择国内版或国际版，DeepSeek 使用 `DEEPSEEK_API_KEY` 查询账户余额；API 型配置按调用 URL 识别 DeepSeek、OpenRouter、OpenCode Go 与智谱 BigModel 查询余额或套餐额度，保存配置后生效。设置环境变量后重启 ReqFlow。

## 项目工作台

- **三屏聊天模式**：顶栏刷新按钮旁新增「聊天模式」切换入口，切换后呈现左菜单（轻量紧凑项目导航，项目列表区域自动利用侧栏可用高度，并在项目列表与「新建项目」按钮及底部数据看板区之间平滑渐变衔接，经典主题采用亮色侧栏并与奶油、暗色三套主题分别适配）、中聊天区、右 Flow 流程区（与主区统一色调、弱化分区分割线，悬停分割线可收起或展开右侧 Flow，上下分割需求池 / 排期表 / 待验证 / 归档）的终端式三屏工作区。聊天消息区通过渐变衔接底部单行输入工具栏；思考过程默认单行折叠并支持一键展开；复用 AI 讨论需求的上下文与提示词，支持渲染讨论需求与任务勾选列表并实时点击加入右侧需求池（暗色主题采用贴合暗色体系的配色），也可直接通过聊天框新增、修改、删除当前项目需求池并在对话中查看需求所处状态（排期之后的需求自动锁定并提示先回退）；底部输入区支持输入 `/publish` 或输入「发布」后点击「发送AI」检测发布配置（有发布脚本时先展示发布动作并经用户点击批准后执行发布，无配置时生成「为该项目配置发布脚本」候选需求待确认入池）、`@` 搜索当前项目文件并插入相对路径、`/` 激活快捷命令（`/publish`、`/history` 查看历史会话、`/new` 新建会话）、紧凑模型选择按钮上拉切换模型与上下文来源（点击外部关闭）、输入/输出 Token 与 TPM 实时统计及中断插话。右侧 Flow 需求池支持多选批量排期及弹窗编辑，排期表显示具体执行中的 Agent 并在「Prompt」旁提供「指派」浮层，「待验证」分组支持单条验收和批量通过，并在识别到发布脚本后显示「发布 / 重新发布」按钮（当前待验证需求均已发布成功时显示「重新发布」）。
- **聊天模式终端**：默认停靠在中间聊天区底部，点击最大化图标展开到整个中间区。通过顶部「聊天」「终端」标签来回切换时保留对话、草稿和输出。收起按钮折叠终端，X 图标停止进程。终端跟随当前主题，优先使用 WebGL 加速，失败时自动回退。内容溢出时显示两端渐隐的圆角滚动块。「指派」浮层中的需求编号保持单行，悬停标题可查看全文。
- **聊天快捷操作**：发送按钮右侧的「添加」菜单可以添加图片、新增需求或选用模板。可在「设置 → 提示词模板 → 自定义模板」创建和编辑名称与正文，也可在聊天里要求 AI 拟写并点击「保存为模板」。选用模板会预填需求编辑器。已入池需求以单行显示，展开可查看正文和验收条件。
- **项目操作**：Flow 顶部的项目图标打开项目设置，其中版本号定位文件默认读取项目根目录 `VERSION` 并可按需修改。Flow 栏目默认仅展开一个，存在红色提示徽标（排期表执行中或待验证红标）时默认优先展开有红色提示的栏目，点击栏目会自动收起其他栏目，排期表用红色和灰色徽标分别显示执行中和未执行数量。支持发布脚本的项目会根据当前待验证需求是否已发布成功自动显示「发布」或「重新发布」。Agent 任务首次完成（执行中切换到待验证）且应用最小化或不在前台时，会闪烁 Windows 任务栏图标提醒，窗口激活后立即停止且同一任务不重复闪烁。右键点击侧栏项目可打开目录、浏览项目、启动 CLI、运行验证源、发布或删除项目。CLI 启动、运行、发布和删除需要确认。
- **AI 需求工作台**：在需求池打开「AI 需求」，可在独立窗口结合项目上下文讨论并粘贴图片。窗口右上角支持最大化和还原。宽窗并排显示对话和候选，窄窗可切换视图。回复期间单行显示生成进度，模型提供思考文本时随响应更新。可在回复里展开建议并选择加入候选。在候选区可筛选全部、已选和待补充，逐字段查看 AI 改稿、处理冲突或撤回本轮修改。入池预览列出目标项目、选中条目和本项目的相似需求。提交后可在主窗口按编号定位，工作台保留未提交的候选和对话。
- **AI 连接与用量**：工作台可按需打开本轮来源、模型与 Token 明细。在「设置 → AI 供应商」可保存并切换配置，支持 OpenAI / Anthropic API 及 Codex、ZCode、Pi、Claude Code 本地 CLI。发送图片需要当前模型支持图片输入。CLI 复用本机登录，可检测安装与版本，并在有可靠来源时显示近期周/月额度。
- **项目文件浏览**：查看 Markdown、图片和文本，编辑文本并使用 `Ctrl+S` 保存；支持语法高亮及文件右键操作。
- **Git 面板**：初始化仓库、查看变动、暂存、提交、管理分支，以及 Pull/Push。AI 可根据实际暂存 diff 生成提交文案。Git 功能需要本机安装 Git。
- **远程仓库与备份**：支持配置仓库地址、分支及 SSH Key 路径，测试连接，以及将工作区数据备份到远程仓库。
- **Agent 对接**：提供 Codex、ZCode、Pi、OpenCode、Claude Code、DeepSeek Harness 和 Antigravity 插件，用当前项目目录匹配需求，并将实现结果转入待验证。Local Agent 实验室打开即主动检测系统里的 Agent 是否安装与版本是否落后。
- **Agent 指派**：支持一次选择一条或多条排期需求，终端按任务文件列出的需求 ID 限定领取范围。未被领取的需求退回需求池后，会从旧会话的「执行中」列表移除。Codex 与 Antigravity (agy) 可在「设置 → Local Agent」指定指派时使用的模型与思考等级，留空遵从 CLI 配置；Codex 的模型来自本机模型缓存，Antigravity 的模型来自 `agy models`，思考等级随所选模型支持的范围显示。

远程目录在新建项目或浏览项目时连接，使用本机 OpenSSH 默认密钥/SSH Agent，服务器需启用 SFTP；首次连接前请在终端核对主机指纹并加入 known_hosts。目前远程文件提供只读预览，不执行远程 Git、发布或 Agent 派发。远程项目位于「协作项目」下方，连接检查失败时显示红色断线标识。远程 Agent 后续接入见 [设计讨论稿](docs/remote-agent-execution-design.md)。

侧栏的「协作项目」目前是开发中入口；插件 / MOD 协议说明位于「帮助」，尚未实现通用 MOD 加载器。

## 数据与隐私

新工作区使用本地 `requirements.sqlite` 保存项目、需求、批次快照与历史；AI、Agent、备份等配置仍使用独立文件。GUI 与 CLI 共用领域逻辑和存储入口，写入使用事务、版本检查及进程锁，避免并发覆盖。需求按项目与批次独立存储，未变更的数据行不会重复写入；存储适配接口预留后续 MySQL / PostgreSQL 接入。

旧工作区继续读取 `workspace.json`，可在「设置 → 实验室 → 迁移到 SQLite」进行迁移。迁移会校验完整数据、保留原文件及带时间戳的备份，成功后 GUI、CLI 和远程备份统一读取数据库。迁移后原 JSON 不再更新，导出最新数据请使用应用或 `workspace export`。便携版迁移时仍需一起移动整个 `data/` 目录。

多套 AI 配置单独保存在 `ai-settings.json`，其中每套 API Key 使用 Go 调用 Windows DPAPI 加密，兼容读取原 Electron `safeStorage` 的 v10/v11 密文，不进入工作区导出或远程备份。原 `Local State` 加密密钥文件保留。AI 请求日志记录时间和请求元数据，不保存 Key、URL、需求正文或响应文案。使用 AI 功能时，相关项目上下文会发送到所配置的服务；本地 CLI 使用该 CLI 的账户与供应商。

设置入口位于侧栏底部，进入后通过左侧功能菜单切换分类。完整 JSON 备份在「设置 → 数据 → 导出全部数据」；导出读取当前完整工作区。

远程工作区备份可能包含需求、图片和本地路径，请选择适合存放这些数据的仓库。发布源码前应检查文件；`.gitignore` 已排除常见本地数据、密钥、缓存和构建产物，但不能自动识别所有私密内容。

## CLI 与插件

安装后可使用程序完整路径调用 CLI：

```powershell
& "C:\你的安装目录\ReqFlow.exe" --cli help
& "C:\你的安装目录\ReqFlow.exe" --cli project list --pretty
& "C:\你的安装目录\ReqFlow.exe" --cli item add --project <项目ID> --title "登录限流" --type bug --priority P0
& "C:\你的安装目录\ReqFlow.exe" --cli batch list --project <项目ID>
```

执行具体命令时，请将示例路径和 `<项目ID>` 替换为实际值。CLI 默认输出单行 JSON，退出码为 0 或 1；`--pretty` 用于人工阅读。Windows 图形程序在部分终端中可能不直接显示输出，可使用管道、重定向或子进程读取。

使用 ReqFlow 2.23.0 或更新版本，可在 Codex、Antigravity、Claude Code、DeepSeek Harness、Pi 或 ZCode 中说「在 ReqFlow 新建需求：优化搜索体验」。插件按当前目录匹配项目，无法匹配时会提示选择；成功后返回需求编号并保存到待执行列表。

CLI 的 `item add --project <项目ID> --file <路径>` 支持用 UTF-8 JSON 录入多行正文、优先级和验收条件，例如 `{"body":"优化搜索体验\n在项目内保留搜索词","priority":"P1","criteria":["切换页面后保留搜索词"]}`。有供应商返回的实际 Token 数据时，可以通过 `--usage` 随需求写入。

数据看板默认打开首个标签「Token 消耗」。点击模型名称可开关该模型所有思考等级的计数，汇总、趋势、排行和明细同步更新。本机记住选择，「全部开启」可恢复所有模型。模型名末尾可识别的思考等级会单独显示，优先采用明确上报的等级。

在「数据看板 → Token 消耗」选择「新建需求」，可结合项目和日期查看需求创建与聊天讨论的用量。选择「计入 Agent 本地会话」后，后台刷新期间继续显示最近一次读取的用量。插件从可匹配的本机会话读取实际用量。独立工作台的建议入池后统计模型报告的实际用量。聊天模式下每轮收到回复后即记录讨论用量，即使没有创建需求。之后将同轮建议入池时只统计一次。供应商未返回完整用量时，聊天估算值和受影响的合计标记为「约」。

可通过 `--data-dir` 或 `REQFLOW_DATA_DIR` 覆盖数据目录。插件运行记录默认位于用户主目录下的 `.reqflow-codex/`、`.reqflow-zcode/`、`.reqflow-pi/`、`.reqflow-opencode/`、`.reqflow-claude-code/`、`.reqflow-dsh/` 或 `.reqflow-antigravity/`，其中包含本地需求快照。

- [完整 CLI 参考](docs/cli-reference.md)
- [Codex 插件接入](docs/reqflow-codex-plugin.md)
- [Codex 插件](plugins/reqflow-agent/README.md) · [ZCode 插件](plugins/reqflow-agent-zcode/README.md) · [Pi 插件](plugins/reqflow-agent-pi/README.md) · [OpenCode 插件](plugins/reqflow-agent-opencode/README.md) · [Claude Code 插件](plugins/reqflow-agent-claude/README.md) · [DeepSeek Harness 插件](plugins/reqflow-agent-dsh/README.md) · [Antigravity 插件](plugins/reqflow-agent-antigravity/README.md)
- [MOD 协议](docs/mod-protocol.md)

## 本地开发

开发构建需要 Windows x64、Node.js ≥ 22.13、npm、Go ≥ 1.27.1（支持自动工具链下载）和 NSIS 3。运行程序只需要系统 WebView2；Git 操作需要 Git，手动发布需要 GitHub CLI。项目自身的 JavaScript 发布脚本需由开发环境的 Node 执行。

```powershell
npm ci
npm run dev             # 构建并启动 Go 程序
npm run dev:renderer    # 仅浏览器预览，使用 mock 数据
npm run typecheck
npm run smoke           # Go 测试与 vet
npm run build           # 内嵌 React 界面，编译独立 Go EXE
npm run cli-e2e         # 实际 Go EXE，空 PATH 验证独立运行
npm run check:mygo:ui   # 原数据只读副本中的 WebView 检查
npm run dist            # NSIS 安装程序
npm run package-check  # 实际 Go CLI、包哈希和发布 dry-run
npm run installer-check # 隔离沙盒中的安装升级/卸载验证
```

`npm run dist` 使用已编译的 `release/win-unpacked/ReqFlow.exe`，发布前务必先执行 `npm run build`。可通过 `REQFLOW_NSIS` 指定 `makensis.exe`。构建输出保存在 `dist/` 与 `release/`，均不提交到 Git。

## 手动发布到 GitHub Releases

发布版本以 `package.json` 为准，交付时只设定一次；发布和失败重试不会再次升版。目标仓库读取 Git `origin`，发布时会自动提交工作区变更、推送当前分支和同版本标签。

1. 交付时运行 `npm version <版本> --no-git-tag-version`，同步源码及锁文件版本，准备 `docs/release-<版本>.md`。文档一级标题须包含当前版本，并在「## 主要更新」（也支持新增、修复、改进、Changes 等标题）中用列表列出实际交付内容。空白、占位、仅安装说明或版本不符会阻止发布。
2. 登录 GitHub CLI：`gh auth login`。
3. 运行 `node scripts/publish.mjs`，使用该版本构建、打包、检查内部版本并上传；脚本也会修正锁文件根包的版本。构建前先校验发布说明，再查询 GitHub：该版本已发布且附件齐全时立即报错退出，需要替换附件时改用 `npm run release:github -- --version <版本> --clobber`。

已有当前版本安装包时，可预览后直接上传，上传失败也可如此重试：

```powershell
gh auth login
npm run release:github -- --dry-run
npm run release:github
```

上传前自动创建并推送标签；已有标签与当前源码不一致时会停止，不强制覆盖。新建 Release 默认公开发布；需要先检查线上草稿时使用：

```powershell
npm run release:github -- --draft
```

脚本只上传当前版本的 Go Setup 安装包、SHA256 校验文件和 update.json，不再生成或上传 Portable 绿色版。上传前核对 Go 构建标记、主程序/安装包版本、完整打包清单和 SHA256，拒绝旧 Electron 产物。缺少当前版本安装包时会停止。

已有 Release 时上传附件并同步本版本的更新说明，保留发布状态；同名附件默认拒绝覆盖，明确需要替换时使用 `--clobber`。草稿发布状态请在 GitHub 中手动调整。`--notes <文件>` 可指定遵循相同格式的文档，`--dry-run` 会展示完整说明及校验和。

其他用法：

```powershell
npm run release:github -- --version 2.0.0 --dry-run
npm run release:github -- --repo owner/repo --notes docs/my-release.md
npm run release:github -- --help
```

`--version` 必须与当前源码、锁文件及安装包内部版本一致，`--repo` 必须与 `origin` 一致。上传前会检查版本，避免把旧安装包当作当前版本发布。参数依据 [GitHub CLI 发布文档](https://cli.github.com/manual/gh_release_create) 与 [附件上传文档](https://cli.github.com/manual/gh_release_upload)。

## 目录

| 目录 | 内容 |
| --- | --- |
| `src/mygo/` | Go 桌面宿主、原生系统操作和数据目录识别 |
| `src/mygo/backendgo/` | 完整 Go 领域规则、SQLite/JSON、CLI、AI、Git、备份、归档、发布与更新 |
| `src/mygo/preload/` | 前端直接调用 Go 服务的接口映射 |
| `src/core/` | 前端类型、界面辅助逻辑和 CLI 帮助，旧存储实现仅供迁移比对 |
| `src/main/`、`src/preload/` | 旧 Electron 源码参照，不参与 2.0 编译或发布 |
| `src/renderer/` | React 工作台 |
| `plugins/` | Codex、ZCode、Pi、OpenCode、Claude Code、DeepSeek Harness 接入 |
| `scripts/` | 开发、构建、检查与手动发布脚本 |
| `docs/` | CLI、架构、协议与版本说明 |
| `build/` | 图标及安装器源码，需要入库 |
| `reference/reqflow-local/` | 原始线上源码和文档参考，不参与桌面构建 |

更多设计说明见 [架构文档](docs/architecture.md) 和 [界面规范](docs/ui-guidelines.md)。

## 许可

项目声明采用 MIT；参考源码中的第三方组件许可见 `reference/reqflow-local/vendor/`。
