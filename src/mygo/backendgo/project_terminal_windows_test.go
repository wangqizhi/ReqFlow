//go:build windows

package backendgo

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestProjectConsoleSurvivesLauncherAndCommandExit(t *testing.T) {
	root := filepath.Join(t.TempDir(), "project 'quoted space")
	os.MkdirAll(root, 0700)
	marker := filepath.Join(root, "pid.txt")
	literal := "'" + strings.ReplaceAll(marker, "'", "''") + "'"
	// The script finishes immediately. -NoExit must keep the visible console
	// alive after both that command and the hidden launcher have returned.
	if err := launchProjectConsole(root, "$PID.ToString() + '|' + (Get-Location).Path | Set-Content -LiteralPath "+literal); err != nil {
		t.Fatal(err)
	}
	var content []byte
	deadline := time.Now().Add(12 * time.Second)
	for time.Now().Before(deadline) {
		content, _ = os.ReadFile(marker)
		if len(content) > 0 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	parts := strings.SplitN(strings.TrimSpace(string(content)), "|", 2)
	if len(parts) != 2 {
		t.Fatalf("console failed to write marker: %s", content)
	}
	pid, err := strconv.Atoi(parts[0])
	if err != nil || pid <= 0 {
		t.Fatal(parts, err)
	}
	defer func() {
		if process, err := os.FindProcess(pid); err == nil {
			process.Kill()
		}
	}()
	if !strings.EqualFold(parts[1], root) {
		t.Fatalf("wrong working directory: %s", parts[1])
	}
	time.Sleep(1200 * time.Millisecond)
	check := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", fmt.Sprintf("$ErrorActionPreference='Stop'; Get-Process -Id %d | Out-Null", pid))
	desktopHideCommand(check)
	if output, err := check.CombinedOutput(); err != nil {
		t.Fatalf("console exited after command: %v %s", err, output)
	}
}

func TestProjectConsolesCloseIndependently(t *testing.T) {
	start := func() (int, string) {
		t.Helper()
		root := t.TempDir()
		marker := filepath.Join(root, "console.txt")
		literal := "'" + strings.ReplaceAll(marker, "'", "''") + "'"
		code := `Add-Type -Name ConsoleWindow -Namespace ReqFlow -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();'; "$PID|$([ReqFlow.ConsoleWindow]::GetConsoleWindow().ToInt64())" | Set-Content -LiteralPath ` + literal
		if err := launchProjectConsole(root, code); err != nil {
			t.Fatal(err)
		}
		for deadline := time.Now().Add(12 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
			content, _ := os.ReadFile(marker)
			pidText, handle, ok := strings.Cut(strings.TrimSpace(string(content)), "|")
			pid, err := strconv.Atoi(pidText)
			if ok && err == nil && pid > 0 {
				t.Cleanup(func() {
					if process, err := os.FindProcess(pid); err == nil {
						_ = process.Kill()
					}
				})
				if handle == "" || handle == "0" {
					t.Fatal("project CLI had no console")
				}
				return pid, handle
			}
		}
		t.Fatal("project console did not initialize")
		return 0, ""
	}
	first, firstWindow := start()
	second, secondWindow := start()
	if firstWindow == secondWindow {
		t.Fatal("project CLIs share a console")
	}
	command := fmt.Sprintf(`$ErrorActionPreference='Stop'; Add-Type -Name ConsoleWindow -Namespace ReqFlow -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);'; if (-not [ReqFlow.ConsoleWindow]::PostMessage([IntPtr]%s, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Close failed' }; Wait-Process -Id %d -Timeout 10 -ErrorAction SilentlyContinue; if (Get-Process -Id %d -ErrorAction SilentlyContinue) { throw 'First CLI still running' }; Get-Process -Id %d | Out-Null`, firstWindow, first, first, second)
	check := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command)
	desktopHideCommand(check)
	if output, err := check.CombinedOutput(); err != nil {
		t.Fatalf("closing one console affected the other: %v %s", err, output)
	}
}
