---
name: create
description: 用户明确要求在 ReqFlow 或需求流中新建、记录或添加需求时使用。
---

# 新建 ReqFlow 需求

使用插件根目录的 `scripts/reqflow.mjs`，相对此文件为 `../../scripts/reqflow.mjs`。运行：

```text
node "<脚本绝对路径>" create --cwd "<当前项目绝对路径>" --title "<标题>" --body "<正文>"
```

标题和正文至少提供一项。按当前目录自动匹配项目。如果返回 `selectionRequired`，让用户从返回的项目中选择，再传 `--project <项目ID>`。用户已明确指定项目 ID 时可直接传入。

多行 Markdown、验收条件或其他字段可通过临时 UTF-8 JSON 文件传入。用 `--file "<文件绝对路径>"` 代替标题及正文参数，完成后删除自己创建的临时文件。JSON 支持 `title`、`body`、`type`（feature / improvement / bug）、`priority`（P0 / P1 / P2）、`criteria`（字符串数组）、`deliveryGuidance`、`scheduledDate`（YYYY-MM-DD）和 `executor`。

成功后报告所属项目和需求编号。新需求进入待执行，创建操作不会领取或排期。连接未配置时使用 setup 技能，CLI 版本低于 ReqFlow 2.23.0 时需要升级。
