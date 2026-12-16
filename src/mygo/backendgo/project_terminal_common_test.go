package backendgo

import (
	"strings"
	"testing"
)

func TestDarwinProjectTerminalCommand(t *testing.T) {
	root := "/Users/alice/my 'quoted' project"
	cases := []struct {
		cli  string
		full bool
		want string
	}{
		{"", true, "codex --dangerously-bypass-approvals-and-sandbox"},
		{"codex", false, "codex"},
		{"claude-code", true, "claude --dangerously-skip-permissions"},
		{"claude-code", false, "claude"},
		{"pi", true, "pi --approve"},
		{"pi", false, "pi"},
		{"agy", true, `agy --dangerously-skip-permissions --sandbox=false --mode=accept-edits --settings '{"allowNonWorkspaceAccess":true}'`},
		{"agy", false, "agy"},
	}
	for _, tc := range cases {
		cmd, err := darwinProjectTerminalCommand(root, tc.cli, tc.full)
		if err != nil {
			t.Fatalf("cli=%q full=%v unexpected error: %v", tc.cli, tc.full, err)
		}
		quotedRoot := `'/Users/alice/my '\''quoted'\'' project'`
		if !strings.HasPrefix(cmd, "cd -- "+quotedRoot+" && "+tc.want+";") {
			t.Fatalf("cli=%q full=%v unexpected command:\ngot:  %s\nwant prefix: cd -- %s && %s;", tc.cli, tc.full, cmd, quotedRoot, tc.want)
		}
		if !strings.Contains(cmd, "CLI 已退出，可在此终端重试。") {
			t.Fatalf("missing exit hint: %s", cmd)
		}
	}
	if _, err := darwinProjectTerminalCommand(root, "unknown", true); err == nil {
		t.Fatal("expected error for unsupported CLI")
	}
}

func TestDarwinProjectTerminalFallbackScript(t *testing.T) {
	script, err := darwinProjectTerminalFallbackScript("/Users/alice/work dir", "pi", true)
	if err != nil {
		t.Fatal(err)
	}
	for _, piece := range []string{
		"#!/bin/sh",
		`rm -f -- "$0"`,
		`cd -- '/Users/alice/work dir'`,
		`"${SHELL:-/bin/zsh}" -ilc 'pi --approve'`,
		`exec "${SHELL:-/bin/zsh}" -l`,
	} {
		if !strings.Contains(script, piece) {
			t.Fatalf("fallback script missing %q:\n%s", piece, script)
		}
	}
}
