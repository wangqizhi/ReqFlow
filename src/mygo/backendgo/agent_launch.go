package backendgo

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// REQ-405：Codex 与 Antigravity (agy) 指派终端可指定模型与思考等级。留空的项不传参，
// 由 CLI 自身配置决定；保存在数据目录 agent-launch.json。
type agentLaunchOptions struct {
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

var agentLaunchTargets = []string{"codex", "agy"}

// agy 的 --effort 取值见 `agy --help`；各模型系列支持的等级不同，由 CLI 启动时校验。
var agyReasoningEfforts = []string{"low", "medium", "high", "xhigh", "max"}

func validAgentLaunch(agent string, options agentLaunchOptions) error {
	if !slices.Contains(agentLaunchTargets, agent) {
		return errors.New("此 Agent 不支持设置模型与思考等级")
	}
	if options.Model != "" && (len(options.Model) > 120 || !cliModelPattern.MatchString(options.Model)) {
		return errors.New("模型名称只能包含字母、数字及 . _ : / @ + -")
	}
	if options.Effort == "" {
		return nil
	}
	if agent == "agy" {
		if !slices.Contains(agyReasoningEfforts, options.Effort) {
			return errors.New("思考等级无效")
		}
	} else if !validReasoningEffort(options.Effort) {
		return errors.New("思考等级无效")
	}
	return nil
}

// 启动选项只是附加能力：读取失败或内容无法识别时按「遵从 CLI 配置」处理，不阻断指派。
func (b *Backend) readAgentLaunchOptions() map[string]agentLaunchOptions {
	stored := map[string]agentLaunchOptions{}
	_ = aiReadJSON(filepath.Join(b.DataDir, "agent-launch.json"), &stored)
	options := map[string]agentLaunchOptions{}
	for _, agent := range agentLaunchTargets {
		options[agent] = agentLaunchOptions{}
		if validAgentLaunch(agent, stored[agent]) == nil {
			options[agent] = stored[agent]
		}
	}
	return options
}

func (b *Backend) saveAgentLaunchOptions(agent string, options agentLaunchOptions) (map[string]agentLaunchOptions, error) {
	options.Model, options.Effort = strings.TrimSpace(options.Model), strings.TrimSpace(options.Effort)
	if err := validAgentLaunch(agent, options); err != nil {
		return nil, err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	stored := b.readAgentLaunchOptions()
	stored[agent] = options
	if err := aiWriteJSON(filepath.Join(b.DataDir, "agent-launch.json"), stored); err != nil {
		return nil, errors.New("保存模型设置失败")
	}
	return stored, nil
}

// agentLaunchArgs 返回追加到固定启动参数之后的选项；空值不传，遵从 CLI 配置。
func agentLaunchArgs(agent string, options agentLaunchOptions) []string {
	var args []string
	if options.Model != "" {
		args = append(args, "--model", options.Model)
	}
	if options.Effort != "" {
		// Codex 没有独立的思考等级参数，通过配置项覆盖；纯单词不是合法 TOML，CLI 按原字符串读取。
		if agent == "codex" {
			args = append(args, "-c", "model_reasoning_effort="+options.Effort)
		} else {
			args = append(args, "--effort", options.Effort)
		}
	}
	return args
}

func (b *Backend) invokeAgentLaunch(channel string, args []any) (any, error) {
	switch channel {
	case "agents:launchOptions":
		return desktopOK(map[string]any{"options": b.readAgentLaunchOptions()}), nil
	case "agents:saveLaunchOptions":
		var patch struct {
			Agent  string `json:"agent"`
			Model  string `json:"model"`
			Effort string `json:"effort"`
		}
		raw, _ := json.Marshal(aiArg(args, 0))
		if json.Unmarshal(raw, &patch) != nil {
			return nil, errors.New("模型设置无效")
		}
		options, err := b.saveAgentLaunchOptions(patch.Agent, agentLaunchOptions{Model: patch.Model, Effort: patch.Effort})
		if err != nil {
			return nil, err
		}
		return desktopOK(map[string]any{"options": options}), nil
	case "agents:models":
		models, note, err := agentLaunchModels(aiString(aiArg(args, 0)))
		if err != nil {
			return nil, err
		}
		return desktopOK(map[string]any{"models": models, "note": note}), nil
	}
	return nil, errors.New("未知模型设置通道")
}

// agentLaunchModels 返回可选模型及其思考等级。Codex 读取 CLI 维护的本地模型缓存，
// Antigravity 运行 `agy models`。读取不到不视为错误，界面退回手工填写。
func agentLaunchModels(agent string) ([]cliModel, string, error) {
	switch agent {
	case "codex":
		if models := cachedCodexModels(); len(models) > 0 {
			return models, "来自 Codex 本地模型缓存；可手工填写。", nil
		}
	case "agy":
		path, err := resolveAgyCLI()
		if err != nil {
			return nil, "", err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		cmd := providerCommand(ctx, path, []string{"models"})
		// 在项目目录之外运行，避免加载项目配置。
		cmd.Dir = os.TempDir()
		output := &aiLimitedOutput{limit: 1 << 20}
		cmd.Stdout = output
		cmd.Stderr = io.Discard
		if runProviderCommand(cmd) != nil || output.tooLarge {
			return nil, "", errors.New("读取 Antigravity 模型列表失败，请检查 CLI 版本、登录和网络")
		}
		if models := parseAgyModels(output.String()); len(models) > 0 {
			return models, "来自 Antigravity 本机可用模型列表；手工填写请使用不带思考等级后缀的模型 ID。", nil
		}
	default:
		return nil, "", errors.New("此 Agent 不支持设置模型与思考等级")
	}
	return []cliModel{}, "未读取到可用模型，可手工填写或留空遵从 CLI 配置。", nil
}

var agyModelNameSuffix = regexp.MustCompile(`\s*\([^()]*\)\s*$`)

// `agy models` 每行输出「模型 ID<TAB>名称」，思考等级写在 ID 后缀里（gemini-4-carbon-high）。
// 系列 ID 可以搭配 --effort，带后缀的完整 ID 反而会与之冲突，所以按系列归并，
// 并记下该系列在列表中提供的等级；没有等级后缀的模型（Orchestrator）不支持 --effort。
func parseAgyModels(text string) []cliModel {
	type family struct {
		name   string
		levels map[string]bool
	}
	var order []string
	families := map[string]*family{}
	for _, line := range strings.Split(text, "\n") {
		id, name, ok := strings.Cut(strings.TrimSuffix(line, "\r"), "\t")
		id, name = strings.TrimSpace(id), strings.TrimSpace(name)
		if !ok || name == "" || !cliModelPattern.MatchString(id) {
			continue
		}
		level := ""
		for _, candidate := range agyReasoningEfforts {
			if strings.HasSuffix(id, "-"+candidate) {
				id, level, name = strings.TrimSuffix(id, "-"+candidate), candidate, agyModelNameSuffix.ReplaceAllString(name, "")
				break
			}
		}
		if families[id] == nil {
			families[id] = &family{name: name, levels: map[string]bool{}}
			order = append(order, id)
		}
		if level != "" {
			families[id].levels[level] = true
		}
	}
	models := make([]cliModel, 0, len(order))
	for _, id := range order {
		model := cliModel{ID: id, Name: families[id].name}
		for _, level := range agyReasoningEfforts {
			if families[id].levels[level] {
				model.ReasoningEfforts = append(model.ReasoningEfforts, level)
			}
		}
		models = append(models, model)
	}
	return models
}
