# ReqFlow 2.27.2

## 主要更新

- 外部 CLI 改为优先使用系统标准终端应用启动：Windows 优先通过 Windows Terminal（`wt.exe -w new`）以独立窗口打开，未安装或启动失败时自动回退到传统控制台主机；macOS 通过 Terminal.app 打开独立窗口（自动化权限不可用时自动回退临时 `.command` 方式）。关闭单个项目的终端窗口不影响其他项目。
- 聊天模式及侧栏项目右键菜单点击「在 CLI 中打开」时，弹出 CLI 选择浮层（Codex、Claude Code、pi、Antigravity），默认选中项目设置的 CLI，支持点选后确认或双击选项直接打开。
