package backendgo

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var aiAgentDefinitions = []map[string]any{{"id": "codex", "name": "Codex", "command": "codex", "package": "@openai/codex"}, {"id": "zcode", "name": "ZCode", "command": "zcode", "package": ""}, {"id": "opencode", "name": "OpenCode", "command": "opencode", "package": "opencode-ai"}, {"id": "pi", "name": "pi", "command": "pi", "package": "@earendil-works/pi-coding-agent"}, {"id": "claude-code", "name": "Claude Code", "command": "claude", "package": "@anthropic-ai/claude-code"}, {"id": "dsh", "name": "DeepSeek Harness", "command": "dsh", "package": "@deepseek-ai/dsh"}, {"id": "agy", "name": "Antigravity (agy)", "command": "agy", "package": ""}}
var aiAgentVersion = regexp.MustCompile(`\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b`)
var aiSimpleVersion = regexp.MustCompile(`^\d+\.\d+\.\d+$`)
var agentInstallLocks sync.Map
var agentNPMInstallMu sync.Mutex

func aiValidAgent(id string) bool {
	return id == "codex" || id == "zcode" || id == "opencode" || id == "pi" || id == "claude-code" || id == "dsh" || id == "agy"
}

// aiValidAgentCommand 是版本探测允许执行的命令白名单；它与 Agent 标识分开，
// 因为 claude-code 的标识与命令名（claude）不同。
func aiValidAgentCommand(command string) bool {
	return command == "codex" || command == "zcode" || command == "opencode" || command == "pi" || command == "claude" || command == "dsh" || command == "agy"
}

func ProbeAgent(command string) map[string]any {
	if !aiValidAgentCommand(command) {
		return map[string]any{"installed": false, "error": "Agent 命令无效"}
	}
	if command == "zcode" {
		return probeZCode()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	// The entire command is chosen from the fixed allowlist; user input is never shell text.
	cmd := exec.CommandContext(ctx, command, "--version")
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(ctx, "cmd.exe", "/d", "/s", "/c", command+" --version")
	}
	aiHideCommand(cmd)
	stdout := &aiLimitedOutput{limit: 16384}
	cmd.Stdout = stdout
	cmd.Stderr = io.Discard
	if cmd.Run() != nil || stdout.tooLarge {
		return map[string]any{"installed": false, "error": "未找到可用命令，或版本检测失败/超时"}
	}
	version := aiAgentVersion.FindString(stdout.String())
	result := map[string]any{"installed": true}
	if version != "" {
		result["version"] = version
	} else {
		result["error"] = "命令可用，但无法识别版本"
	}
	return result
}

// aiVersionParts 拆分主版本号与预发布后缀，方便比较形如 0.2.1-rc.2 的版本。
func aiVersionParts(value string) ([]string, string, bool) {
	base, pre := value, ""
	if i := strings.Index(value, "-"); i >= 0 {
		base, pre = value[:i], value[i+1:]
	}
	if !aiSimpleVersion.MatchString(base) {
		return nil, "", false
	}
	return strings.Split(base, "."), pre, true
}

func aiLatestNewer(local, latest string) (bool, bool) {
	if local == latest {
		return false, true
	}
	a, aPre, okA := aiVersionParts(local)
	b, bPre, okB := aiVersionParts(latest)
	if !okA || !okB {
		return false, false
	}
	for i := 0; i < 3; i++ {
		x, _ := strconv.Atoi(a[i])
		y, _ := strconv.Atoi(b[i])
		if x != y {
			return y > x, true
		}
	}
	if aPre != bPre {
		// 主版本相同时：预发布版本遇到正式版视为可更新，正式版高于预发布版。
		if bPre == "" {
			return aPre != "", true
		}
		if aPre == "" {
			return false, true
		}
		return false, false
	}
	return false, true
}

func aiLatestAgentVersion(packageName string) (string, error) {
	registry := os.Getenv("REQFLOW_NPM_REGISTRY")
	if registry == "" {
		registry = "https://registry.npmjs.org"
	}
	endpoint := strings.TrimRight(registry, "/") + "/" + url.PathEscape(packageName) + "/latest"
	client := DesktopHTTPClient(8 * time.Second)
	response, err := client.Get(endpoint)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return "", errors.New("registry request failed")
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, 1024*1024))
	if err != nil {
		return "", err
	}
	var value map[string]any
	if err = json.Unmarshal(raw, &value); err != nil {
		return "", err
	}
	version, ok := value["version"].(string)
	if !ok || version == "" {
		return "", errors.New("registry version missing")
	}
	return version, nil
}

func (b *Backend) invokeAgents(channel string, args []any) (any, error) {
	path := filepath.Join(b.DataDir, "local-agents.json")
	switch channel {
	case "agents:get":
		var stored any
		err := aiReadJSON(path, &stored)
		if err != nil && !os.IsNotExist(err) {
			return nil, errors.New("读取 Agent 配置失败")
		}
		enabled := []any{"codex"}
		for _, value := range aiArray(stored) {
			if id, ok := value.(string); ok && aiValidAgent(id) && id != "codex" {
				enabled = append(enabled, id)
			}
		}
		return map[string]any{"ok": true, "enabled": enabled}, nil
	case "agents:save":
		values, ok := aiArg(args, 0).([]any)
		if !ok {
			return nil, errors.New("Agent 配置无效")
		}
		enabled := []any{}
		seen := map[string]bool{}
		for _, value := range values {
			id, ok := value.(string)
			if !ok || !aiValidAgent(id) {
				return nil, errors.New("Agent 配置无效")
			}
			if !seen[id] {
				enabled = append(enabled, id)
				seen[id] = true
			}
		}
		b.mu.Lock()
		defer b.mu.Unlock()
		if err := aiWriteJSON(path, enabled); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true}, nil
	case "agents:install":
		id := aiString(aiArg(args, 0))
		pkg := ""
		for _, d := range aiAgentDefinitions {
			if d["id"] == id {
				pkg = aiString(d["package"])
			}
		}
		if id == "zcode" {
			if !zcodeDesktopUpdateAvailable() {
				return nil, errors.New("此 ZCode 入口无法通过 WinGet 更新，请检查官方应用或自定义 CLI 的安装来源")
			}
		} else if pkg == "" && id != "agy" {
			return nil, errors.New("此 Agent 不支持自动安装，请使用官方安装程序")
		}
		lock, _ := agentInstallLocks.LoadOrStore(id, &sync.Mutex{})
		if !lock.(*sync.Mutex).TryLock() {
			return nil, errors.New("此 Agent 正在安装或更新")
		}
		defer lock.(*sync.Mutex).Unlock()
		// npm commands write to a shared global prefix. Keep them serialized,
		// while native updaters can run independently.
		if pkg != "" {
			agentNPMInstallMu.Lock()
			defer agentNPMInstallMu.Unlock()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		var cmd *exec.Cmd
		switch {
		case id == "agy":
			cmd = exec.CommandContext(ctx, "agy", "update")
		case id == "zcode":
			cmd = exec.CommandContext(ctx, "winget", "upgrade", "--id", "ZhipuAI.ZCode", "--exact", "--source", "winget", "--silent", "--disable-interactivity")
		case runtime.GOOS == "windows":
			cmd = exec.CommandContext(ctx, "cmd.exe", "/d", "/s", "/c", "npm install -g "+pkg+"@latest")
		default:
			cmd = exec.CommandContext(ctx, "npm", "install", "-g", pkg+"@latest")
		}
		aiHideCommand(cmd)
		cmd.Stdout = io.Discard
		cmd.Stderr = io.Discard
		if err := cmd.Run(); err != nil {
			if id == "zcode" {
				const noApplicableUpdate = 0x8A15002B
				var exit *exec.ExitError
				if errors.As(err, &exit) && uint32(exit.ExitCode()) == noApplicableUpdate {
					return desktopOK(map[string]any{"message": "WinGet 暂无适用更新"}), nil
				}
				return nil, errors.New("WinGet 更新 ZCode 失败，请在 ZCode 中检查更新")
			}
			if id == "agy" {
				return nil, errors.New("agy 更新失败，请检查 CLI 安装、网络与安装权限，或在终端运行 agy update 查看详情")
			}
			return nil, errors.New("安装 / 更新失败，请检查 Node.js、npm、网络与安装权限后重试")
		}
		return map[string]any{"ok": true}, nil
	case "agents:detect":
		results := make([]any, len(aiAgentDefinitions))
		var wait sync.WaitGroup
		for i, definition := range aiAgentDefinitions {
			wait.Add(1)
			go func(index int, d map[string]any) {
				defer wait.Done()
				result := aiCloneMap(d)
				for k, v := range ProbeAgent(aiString(d["command"])) {
					result[k] = v
				}
				if d["id"] == "zcode" {
					result["canUpdate"] = result["installed"] == true && zcodeDesktopUpdateAvailable()
				}
				if aiString(d["package"]) == "" {
					results[index] = result
					return
				}
				latest, err := aiLatestAgentVersion(aiString(d["package"]))
				if err != nil {
					result["registryError"] = "无法获取最新版本，请稍后重试"
				} else {
					result["latest"] = latest
					if update, valid := aiLatestNewer(aiString(result["version"]), latest); valid {
						result["update"] = update
					}
				}
				results[index] = result
			}(i, definition)
		}
		wait.Wait()
		return map[string]any{"ok": true, "agents": results}, nil
	}
	return nil, errors.New("未知 Agent 通道")
}
