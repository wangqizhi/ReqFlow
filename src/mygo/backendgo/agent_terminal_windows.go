//go:build windows

package backendgo

import (
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"

	"encoding/binary"
	"github.com/UserExistsError/conpty"
	"golang.org/x/sys/windows"
	"strings"
	"sync"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

// Closing this job kills the full descendant tree, including on ReqFlow exit.
func containAgentProcess(cmd *exec.Cmd) (func(), error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, err
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)))
	if err != nil {
		windows.CloseHandle(job)
		return nil, err
	}
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, uint32(cmd.Process.Pid))
	if err != nil {
		windows.CloseHandle(job)
		return nil, err
	}
	err = windows.AssignProcessToJobObject(job, process)
	if err != nil {
		windows.CloseHandle(process)
		windows.CloseHandle(job)
		return nil, err
	}
	var once sync.Once
	cleanup := func() { once.Do(func() { windows.CloseHandle(job) }) }
	// Kill descendants as soon as the parent exits, before exec.Cmd waits for
	// inherited stdout handles held by background children to close.
	go func() {
		windows.WaitForSingleObject(process, windows.INFINITE)
		cleanup()
		windows.CloseHandle(process)
	}()
	return cleanup, nil
}

func startAgentPTY(root, agent, prompt string, options agentLaunchOptions, recovery ...agentRecovery) (agentPTY, error) {
	// An encoded script passes the prompt as data, including quotes/newlines, and
	// invokes npm's .ps1 shim without interpolating any requirement into code.
	// Codex starts with danger-full-access so the assigned session keeps full
	// machine control instead of hitting sandbox permission denials.
	// pi starts with --approve so the project directory is trusted for the run
	// and startup never blocks on the interactive folder-trust prompt.
	// REQ-300：Pi 1.4 起默认 fullscreen 备用屏幕，ConPTY 不转发其鼠标模式，滚轮与
	// 滚动条都无法翻看 Pi 自己维护的历史；支持 --tui-mode 时改用 regular 模式，
	// 输出进入终端正常回滚区。旧版不认识该参数会报错退出，因此先探测 --help。
	// Claude Code starts with --dangerously-skip-permissions for the same reason.
	// DeepSeek Harness has no terminal TUI of its own: startDshChatPTY drives the
	// headless profile through the embedded chat client instead.
	// Antigravity (agy) starts in interactive mode with full permissions and
	// non-workspace access so the assigned session can execute without sandbox blocks.
	// REQ-405：Codex 与 agy 在固定参数之后接收 $o 中的模型与思考等级。
	invocations := map[string]string{
		"codex":       "& codex --no-alt-screen --sandbox danger-full-access @o $p; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
		"pi":          "$a=@('--approve'); try { if ((& pi --help 2>&1 | Out-String) -match '--tui-mode') { $a=@('--tui-mode','regular')+$a } } catch {}; & pi @a -- $p; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
		"claude-code": "& claude --dangerously-skip-permissions $p; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
		"agy":         "& agy --dangerously-skip-permissions --sandbox=false --mode=accept-edits --settings '{\\\"allowNonWorkspaceAccess\\\":true}' --prompt-interactive @o $p; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
	}
	name := ""
	prefix := ""
	if len(recovery) > 0 {
		r := recovery[0]
		invocations = map[string]string{
			"codex":       "& codex resume --no-alt-screen --sandbox danger-full-access @o $s $p; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
			"pi":          "$a=@('--approve'); try { if ((& pi --help 2>&1 | Out-String) -match '--tui-mode') { $a=@('--tui-mode','regular')+$a } } catch {}; & pi @a --session $s -- $p; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
			"claude-code": "& claude --dangerously-skip-permissions --resume $s $p; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
			"agy":         "& agy --dangerously-skip-permissions --sandbox=false --mode=accept-edits --settings '{\\\"allowNonWorkspaceAccess\\\":true}' --conversation $s --prompt-interactive @o $p; if ($LASTEXITCODE) { exit $LASTEXITCODE }",
		}
		prefix = "$s=" + agentPSLiteral(r.session) + "; $env:REQFLOW_RESUME_SESSION=$s; $env:REQFLOW_RESUME_RUN_FILE=" + agentPSLiteral(r.runFile) + "; $env:REQFLOW_RESUME_CWD=" + agentPSLiteral(r.cwd) + "; "
	}
	invocation, ok := invocations[agent]
	if !ok {
		return nil, errors.New("不支持的交互 Agent：" + agent)
	}
	program, err := exec.LookPath(projectShellPath(os.Environ()))
	if err != nil {
		return nil, err
	}
	if len(recovery) == 0 {
		file, err := os.CreateTemp("", "reqflow-agent-*.txt")
		if err != nil {
			return nil, err
		}
		name = file.Name()
		_, err = file.WriteString(prompt)
		closeErr := file.Close()
		if err = errors.Join(err, closeErr); err != nil {
			_ = os.Remove(name)
			return nil, err
		}
		// Keep arbitrarily long requirement text out of the Windows command line.
		prompt = "请读取 UTF-8 任务文件，使用 ReqFlow Agent 按文件列出的需求 ID 限定领取范围，并执行本次成功领取的全部需求。完成后逐条回写待验证。任务文件：" + name
	}
	encodedPrompt := base64.StdEncoding.EncodeToString([]byte(prompt))
	// 模型与思考等级已通过白名单校验，仍按 PowerShell 字面量写入，不拼接进命令行。
	launch := agentLaunchArgs(agent, options)
	quoted := make([]string, len(launch))
	for i, arg := range launch {
		quoted[i] = agentPSLiteral(arg)
	}
	// Keep Windows PowerShell quoting for native CLI arguments on pwsh 7.3+.
	script := "$PSNativeCommandArgumentPassing='Legacy'; $ErrorActionPreference='Stop'; " + prefix + "$o=@(" + strings.Join(quoted, ",") + "); $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + encodedPrompt + "')); " + invocation
	units := utf16.Encode([]rune(script))
	raw := make([]byte, len(units)*2)
	for i, u := range units {
		binary.LittleEndian.PutUint16(raw[i*2:], u)
	}
	command := syscall.EscapeArg(program) + " -NoLogo -NoProfile -ExecutionPolicy Bypass -EncodedCommand " + base64.StdEncoding.EncodeToString(raw)
	pty, err := conpty.Start(command, conpty.ConPtyWorkDir(root), conpty.ConPtyEnv(cleanLaunchEnvironment(os.Environ())), conpty.ConPtyDimensions(100, 24))
	if name == "" {
		return pty, err
	}
	if err != nil {
		_ = os.Remove(name)
		return nil, err
	}
	return &agentPromptPTY{agentPTY: pty, file: name}, nil
}

func agentPSLiteral(text string) string { return "'" + strings.ReplaceAll(text, "'", "''") + "'" }

func lockAgentRecovery(dataDir, client, session string) (func(), error) {
	dir := filepath.Join(dataDir, "agent-recovery")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(filepath.Join(dir, client+"-"+session+".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	var offset windows.Overlapped
	if err := windows.LockFileEx(windows.Handle(file.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &offset); err != nil {
		_ = file.Close()
		if errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
			return nil, errors.New("此 Agent 会话已在另一个 ReqFlow 窗口恢复")
		}
		return nil, err
	}
	return func() { _ = file.Close() }, nil
}

type agentPromptPTY struct {
	agentPTY
	file string
}

func (p *agentPromptPTY) Close() error { err := p.agentPTY.Close(); _ = os.Remove(p.file); return err }

func startShellPTY(root string) (agentPTY, error) {
	program, err := exec.LookPath(projectShellPath(os.Environ()))
	if err != nil {
		return nil, err
	}
	return conpty.Start(syscall.EscapeArg(program)+" -NoLogo", conpty.ConPtyWorkDir(root), conpty.ConPtyEnv(cleanLaunchEnvironment(os.Environ())), conpty.ConPtyDimensions(100, 24))
}
