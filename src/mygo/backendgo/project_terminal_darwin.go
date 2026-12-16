//go:build darwin

package backendgo

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
)

func openProjectTerminal(root, cli string, full bool) error {
	script, err := darwinProjectTerminalCommand(root, cli, full)
	if err != nil {
		return err
	}
	if err := launchDarwinTerminalAppleScript(script); err == nil {
		return nil
	} else if fallbackErr := launchDarwinTerminalCommandFile(root, cli, full); fallbackErr == nil {
		return nil
	} else {
		return fmt.Errorf("启动 macOS 终端失败：%w（回退方式也失败：%v）", err, fallbackErr)
	}
}

func launchDarwinTerminalAppleScript(script string) error {
	cmd := exec.Command(
		"osascript",
		"-e", "on run argv",
		"-e", `set wasRunning to application "Terminal" is running`,
		"-e", `tell application "Terminal"`,
		"-e", "if (not wasRunning) and ((count of windows) > 0) then",
		"-e", "do script (item 1 of argv) in front window",
		"-e", "else",
		"-e", "do script (item 1 of argv)",
		"-e", "end if",
		"-e", "activate",
		"-e", "end tell",
		"-e", "end run",
		"--",
		script,
	)
	cmd.Env = desktopUserEnvironment()
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w：%s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

func launchDarwinTerminalCommandFile(root, cli string, full bool) error {
	content, err := darwinProjectTerminalFallbackScript(root, cli, full)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp("", "reqflow-cli-*.command")
	if err != nil {
		return err
	}
	path := file.Name()
	if _, err := file.WriteString(content); err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return err
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return err
	}
	if err := os.Chmod(path, 0o700); err != nil {
		_ = os.Remove(path)
		return err
	}
	cmd := exec.Command("open", "-a", "Terminal", path)
	cmd.Env = desktopUserEnvironment()
	output, err := cmd.CombinedOutput()
	if err != nil {
		_ = os.Remove(path)
		return fmt.Errorf("%w：%s", err, strings.TrimSpace(string(output)))
	}
	return nil
}
