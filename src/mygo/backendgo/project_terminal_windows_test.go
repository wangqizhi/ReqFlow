//go:build windows

package backendgo

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func TestWindowsTerminalArgsAndPath(t *testing.T) {
	args := windowsTerminalArgs(`E:\proj;one\app`, `C:\Program Files\PowerShell\7\pwsh.exe`, "ENCODED")
	want := []string{
		"-w", "new",
		"new-tab",
		"-d", `E:\proj\;one\app`,
		"--",
		`C:\Program Files\PowerShell\7\pwsh.exe`,
		"-NoLogo", "-NoProfile", "-NoExit", "-ExecutionPolicy", "Bypass",
		"-EncodedCommand", "ENCODED",
	}
	if !slices.Equal(args, want) {
		t.Fatalf("unexpected wt args:\ngot:  %#v\nwant: %#v", args, want)
	}

	dir := t.TempDir()
	appsDir := filepath.Join(dir, "Microsoft", "WindowsApps")
	if err := os.MkdirAll(appsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	wtFile := filepath.Join(appsDir, "wt.exe")
	if err := os.WriteFile(wtFile, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := projectWindowsTerminalPath([]string{"PATH=", "LOCALAPPDATA=" + dir}); !strings.EqualFold(got, wtFile) {
		t.Fatalf("LOCALAPPDATA lookup failed: got %q want %q", got, wtFile)
	}
	pathDir := t.TempDir()
	pathWT := filepath.Join(pathDir, "wt.exe")
	if err := os.WriteFile(pathWT, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := projectWindowsTerminalPath([]string{"PATH=" + pathDir, "LOCALAPPDATA=" + dir}); !strings.EqualFold(got, pathWT) {
		t.Fatalf("PATH lookup should win: got %q want %q", got, pathWT)
	}
}

var (
	testUser32          = syscall.NewLazyDLL("user32.dll")
	testEnumWindows     = testUser32.NewProc("EnumWindows")
	testGetWindowTextW  = testUser32.NewProc("GetWindowTextW")
	testIsWindowVisible = testUser32.NewProc("IsWindowVisible")
	testPostMessageW    = testUser32.NewProc("PostMessageW")
)

func findTopLevelWindowByTitle(title string, timeout time.Duration) (uintptr, error) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		var found uintptr
		cb := syscall.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
			visible, _, _ := testIsWindowVisible.Call(hwnd)
			if visible == 0 {
				return 1
			}
			buf := make([]uint16, 512)
			n, _, _ := testGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
			if n > 0 && syscall.UTF16ToString(buf[:n]) == title {
				found = hwnd
				return 0
			}
			return 1
		})
		testEnumWindows.Call(cb, 0)
		if found != 0 {
			return found, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return 0, fmt.Errorf("window %q not found", title)
}

func closeWindowHandle(hwnd uintptr) error {
	if hwnd == 0 {
		return nil
	}
	const wmClose = 0x0010
	ok, _, err := testPostMessageW.Call(hwnd, wmClose, 0, 0)
	if ok == 0 {
		return fmt.Errorf("close hwnd %d: %w", hwnd, err)
	}
	return nil
}

func TestProjectConsoleSurvivesLauncherAndCommandExit(t *testing.T) {
	root := filepath.Join(t.TempDir(), "project 'quoted space")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(root, "pid.txt")
	literal := "'" + strings.ReplaceAll(marker, "'", "''") + "'"
	title := "reqflow-console-test-" + coreUUID()
	titleLiteral := "'" + title + "'"
	// The script finishes immediately. -NoExit must keep the visible console
	// alive after both that command and the launcher have returned.
	code := "$Host.UI.RawUI.WindowTitle = " + titleLiteral + "; $PID.ToString() + '|' + (Get-Location).Path | Set-Content -LiteralPath " + literal
	if err := launchProjectConsole(root, code); err != nil {
		t.Fatal(err)
	}
	var content []byte
	deadline := time.Now().Add(15 * time.Second)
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
	hwnd, winErr := findTopLevelWindowByTitle(title, 8*time.Second)
	t.Cleanup(func() {
		if hwnd != 0 {
			_ = closeWindowHandle(hwnd)
		}
		if process, err := os.FindProcess(pid); err == nil {
			_ = process.Kill()
		}
	})
	if winErr != nil {
		t.Fatal(winErr)
	}
	if !strings.EqualFold(parts[1], root) {
		t.Fatalf("wrong working directory: got %s want %s", parts[1], root)
	}
	time.Sleep(1200 * time.Millisecond)
	check := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", fmt.Sprintf("$ErrorActionPreference='Stop'; Get-Process -Id %d | Out-Null", pid))
	desktopHideCommand(check)
	if output, err := check.CombinedOutput(); err != nil {
		t.Fatalf("console exited after command: %v %s", err, output)
	}
}

func TestProjectConsolesCloseIndependently(t *testing.T) {
	start := func() (int, uintptr) {
		t.Helper()
		root := t.TempDir()
		marker := filepath.Join(root, "console.txt")
		literal := "'" + strings.ReplaceAll(marker, "'", "''") + "'"
		title := "reqflow-independent-" + coreUUID()
		titleLiteral := "'" + title + "'"
		code := "$Host.UI.RawUI.WindowTitle = " + titleLiteral + "; $PID.ToString() | Set-Content -LiteralPath " + literal
		if err := launchProjectConsole(root, code); err != nil {
			t.Fatal(err)
		}
		var pid int
		for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
			content, _ := os.ReadFile(marker)
			n, err := strconv.Atoi(strings.TrimSpace(string(content)))
			if err == nil && n > 0 {
				pid = n
				break
			}
		}
		if pid <= 0 {
			t.Fatal("project console did not initialize")
		}
		hwnd, err := findTopLevelWindowByTitle(title, 8*time.Second)
		t.Cleanup(func() {
			if hwnd != 0 {
				_ = closeWindowHandle(hwnd)
			}
			if process, err := os.FindProcess(pid); err == nil {
				_ = process.Kill()
			}
		})
		if err != nil {
			t.Fatal(err)
		}
		return pid, hwnd
	}
	first, firstWindow := start()
	second, secondWindow := start()
	if firstWindow == secondWindow {
		t.Fatal("project CLIs share a terminal window")
	}
	if err := closeWindowHandle(firstWindow); err != nil {
		t.Fatal(err)
	}
	command := fmt.Sprintf(`$ErrorActionPreference='Stop'; Wait-Process -Id %d -Timeout 10 -ErrorAction SilentlyContinue; if (Get-Process -Id %d -ErrorAction SilentlyContinue) { throw 'First CLI still running' }; Get-Process -Id %d | Out-Null`, first, first, second)
	check := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command)
	desktopHideCommand(check)
	if output, err := check.CombinedOutput(); err != nil {
		t.Fatalf("closing one terminal window affected the other: %v %s", err, output)
	}
}
