package backendgo

import (
	"errors"
	"strings"
)

func normalizeProjectTerminalCLI(cli string) (string, error) {
	if cli == "" {
		return "codex", nil
	}
	switch cli {
	case "codex", "claude-code", "pi", "agy":
		return cli, nil
	default:
		return "", errors.New("不支持的 CLI")
	}
}

func posixShellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

func darwinProjectTerminalCLIInvocation(cli string, full bool) (string, error) {
	cli, err := normalizeProjectTerminalCLI(cli)
	if err != nil {
		return "", err
	}
	switch cli {
	case "codex":
		if full {
			return "codex --dangerously-bypass-approvals-and-sandbox", nil
		}
		return "codex", nil
	case "claude-code":
		if full {
			return "claude --dangerously-skip-permissions", nil
		}
		return "claude", nil
	case "pi":
		if full {
			return "pi --approve", nil
		}
		return "pi", nil
	case "agy":
		if full {
			return `agy --dangerously-skip-permissions --sandbox=false --mode=accept-edits --settings '{"allowNonWorkspaceAccess":true}'`, nil
		}
		return "agy", nil
	default:
		return "", errors.New("不支持的 CLI")
	}
}

// darwinProjectTerminalCommand 构造在 macOS Terminal.app 新窗口中执行的 POSIX shell 命令。
// 使用分号与单引号，兼容 zsh、bash、sh 与 fish 3+；CLI 退出后留在原交互终端窗口中。
func darwinProjectTerminalCommand(root, cli string, full bool) (string, error) {
	invocation, err := darwinProjectTerminalCLIInvocation(cli, full)
	if err != nil {
		return "", err
	}
	return "cd -- " + posixShellQuote(root) + " && " + invocation + "; printf '\\n%s\\n' 'CLI 已退出，可在此终端重试。'", nil
}

// darwinProjectTerminalFallbackScript 在 AppleScript 自动化权限不可用时，通过临时 .command
// 文件交由 Terminal.app 打开，并在 CLI 退出后切入交互式登录 shell 保持窗口可用。
func darwinProjectTerminalFallbackScript(root, cli string, full bool) (string, error) {
	invocation, err := darwinProjectTerminalCLIInvocation(cli, full)
	if err != nil {
		return "", err
	}
	return strings.Join([]string{
		"#!/bin/sh",
		`rm -f -- "$0"`,
		`cd -- ` + posixShellQuote(root) + ` || exec "${SHELL:-/bin/zsh}" -l`,
		`"${SHELL:-/bin/zsh}" -ilc ` + posixShellQuote(invocation),
		`printf '\n%s\n' 'CLI 已退出，可在此终端重试。'`,
		`exec "${SHELL:-/bin/zsh}" -l`,
		"",
	}, "\n"), nil
}
