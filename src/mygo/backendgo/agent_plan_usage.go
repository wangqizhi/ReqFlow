package backendgo

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"time"
)

var usageAgents = []string{"codex", "zcode", "dsh", "agy"}

type agentUsageSettings struct {
	Enabled     []string `json:"enabled"`
	ZCodeRegion string   `json:"zcodeRegion"`
}

type agentUsageLine struct {
	Label            string   `json:"label"`
	Group            string   `json:"group,omitempty"`
	RemainingPercent *float64 `json:"remainingPercent,omitempty"`
	Detail           string   `json:"detail,omitempty"`
	ResetsAt         int64    `json:"resetsAt,omitempty"`
}

func (b *Backend) readAgentUsageSettings() (agentUsageSettings, error) {
	settings := agentUsageSettings{Enabled: []string{}, ZCodeRegion: "cn"}
	err := aiReadJSON(filepath.Join(b.DataDir, "agent-usage.json"), &settings)
	if os.IsNotExist(err) {
		err = nil
	}
	if err != nil {
		return settings, errors.New("读取用量设置失败")
	}
	return settings, nil
}

func (b *Backend) invokeAgentUsage(channel string, args []any) (any, error) {
	switch channel {
	case "agents:usageSettings":
		settings, err := b.readAgentUsageSettings()
		if err != nil {
			return nil, err
		}
		return desktopOK(map[string]any{"settings": settings}), nil
	case "agents:saveUsageSettings":
		var patch struct {
			Agent       string `json:"agent"`
			Enabled     *bool  `json:"enabled"`
			ZCodeRegion string `json:"zcodeRegion"`
		}
		raw, _ := json.Marshal(aiArg(args, 0))
		if json.Unmarshal(raw, &patch) != nil ||
			(patch.Agent != "" && (!slices.Contains(usageAgents, patch.Agent) || patch.Enabled == nil)) ||
			(patch.ZCodeRegion != "" && patch.ZCodeRegion != "cn" && patch.ZCodeRegion != "global") ||
			(patch.Agent == "" && patch.ZCodeRegion == "") {
			return nil, errors.New("无效的用量设置")
		}
		b.mu.Lock()
		defer b.mu.Unlock()
		settings, err := b.readAgentUsageSettings()
		if err != nil {
			return nil, err
		}
		if patch.Agent != "" {
			settings.Enabled = slices.DeleteFunc(settings.Enabled, func(id string) bool { return id == patch.Agent })
			if *patch.Enabled {
				settings.Enabled = append(settings.Enabled, patch.Agent)
			}
		}
		if patch.ZCodeRegion != "" {
			settings.ZCodeRegion = patch.ZCodeRegion
		}
		if err := aiWriteJSON(filepath.Join(b.DataDir, "agent-usage.json"), settings); err != nil {
			return nil, errors.New("保存用量设置失败")
		}
		return desktopOK(map[string]any{"settings": settings}), nil
	case "agents:usage":
		id := aiString(aiArg(args, 0))
		settings, err := b.readAgentUsageSettings()
		if err != nil {
			return nil, err
		}
		if !slices.Contains(usageAgents, id) || !slices.Contains(settings.Enabled, id) {
			return nil, errors.New("此 Agent 未开启用量观测")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		var lines []agentUsageLine
		switch id {
		case "codex":
			lines, err = readCodexAgentUsage(ctx)
		case "agy":
			lines, err = readAgyAgentUsage(ctx)
		case "zcode":
			lines, err = readZCodeAgentUsage(ctx, settings.ZCodeRegion)
		case "dsh":
			lines, err = readDeepSeekAgentUsage(ctx)
		}
		if err != nil {
			return nil, err
		}
		if len(lines) == 0 {
			return nil, errors.New("当前账户未返回可显示的额度或余额")
		}
		return desktopOK(map[string]any{"lines": lines}), nil
	case "agents:usageProviders":
		providers, err := b.readUsageProviders()
		if err != nil {
			return nil, err
		}
		return desktopOK(map[string]any{"providers": providers}), nil
	case "agents:providerUsage":
		id := aiString(aiArg(args, 0))
		settings, err := b.readAISettings()
		if err != nil {
			return nil, err
		}
		var profile AISettings
		for _, candidate := range settings.Profiles {
			if candidate.ID == id {
				profile = candidate
			}
		}
		if profile.ID == "" || profile.Kind != "api" || !profile.ObserveUsage {
			return nil, errors.New("此配置未开启用量观测")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		lines, err := readProviderUsage(ctx, profile)
		if err != nil {
			return nil, err
		}
		if len(lines) == 0 {
			return nil, errors.New("当前账户未返回可显示的额度或余额")
		}
		return desktopOK(map[string]any{"lines": lines}), nil
	}
	return nil, errors.New("未知用量通道")
}

type agentUsageProvider struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// 开启了用量观测的 API 配置；只下发标识与名称，密钥留在后端。
func (b *Backend) readUsageProviders() ([]agentUsageProvider, error) {
	settings, err := b.readAISettings()
	if err != nil {
		return nil, err
	}
	providers := []agentUsageProvider{}
	for _, profile := range settings.Profiles {
		if profile.Kind == "api" && profile.ObserveUsage {
			providers = append(providers, agentUsageProvider{ID: profile.ID, Name: profile.Provider})
		}
	}
	return providers, nil
}

// API 型供应商按调用地址的域名选择用量接口；未收录的域名不发起请求。
type usageProviderAPI struct {
	path  string
	lines func(json.RawMessage) ([]agentUsageLine, error)
}

func usageAPIFor(u *url.URL) (usageProviderAPI, bool) {
	switch strings.ToLower(u.Hostname()) {
	case "api.deepseek.com":
		return usageProviderAPI{"/user/balance", func(raw json.RawMessage) ([]agentUsageLine, error) {
			var payload deepSeekUsagePayload
			if json.Unmarshal(raw, &payload) != nil {
				return nil, errors.New("用量响应格式无效")
			}
			return payload.lines(), nil
		}}, true
	case "openrouter.ai":
		return usageProviderAPI{"/api/v1/credits", openRouterCreditsLines}, true
	case "opencode.ai":
		// Zen 按量计费接口没有对应的用量查询，仅 Go 套餐可查。
		if !openCodeGoURL(u) {
			break
		}
		return usageProviderAPI{"/inference/go/v1/usage", opencodeGoUsageLines}, true
	case "open.bigmodel.cn", "api.z.ai":
		return usageProviderAPI{"/api/monitor/usage/quota/limit", zcodeQuotaLines}, true
	}
	return usageProviderAPI{}, false
}

func readProviderUsage(ctx context.Context, profile AISettings) ([]agentUsageLine, error) {
	u, err := url.Parse(profile.URL)
	if err != nil || u.Hostname() == "" {
		return nil, errors.New("请先填写调用 URL 并保存")
	}
	if strings.TrimSpace(profile.APIKey) == "" {
		return nil, errors.New("请先填写 API Key 并保存")
	}
	api, known := usageAPIFor(u)
	if !known {
		return nil, errors.New("该供应商暂不支持用量或余额查询")
	}
	// 已收录的域名固定访问 HTTPS 官方接口，不沿用配置里的协议、端口与路径。
	var raw json.RawMessage
	if err := usageGET(ctx, "https://"+u.Hostname()+api.path, profile.APIKey, &raw); err != nil {
		return nil, err
	}
	return api.lines(raw)
}

// OpenRouter 返回累计充值与累计用量，余额取两者之差。
func openRouterCreditsLines(raw json.RawMessage) ([]agentUsageLine, error) {
	var payload struct {
		Data struct {
			TotalCredits *float64 `json:"total_credits"`
			TotalUsage   *float64 `json:"total_usage"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return nil, errors.New("用量响应格式无效")
	}
	if payload.Data.TotalCredits == nil || payload.Data.TotalUsage == nil {
		return nil, nil
	}
	return []agentUsageLine{{Label: "余额", Detail: fmt.Sprintf("%.2f USD", *payload.Data.TotalCredits-*payload.Data.TotalUsage)}}, nil
}

type opencodeGoUsagePayload struct {
	Usage map[string]struct {
		Percent  *float64   `json:"percent"`
		ResetsAt *time.Time `json:"resetsAt"`
	} `json:"usage"`
}

func opencodeGoUsageLines(raw json.RawMessage) ([]agentUsageLine, error) {
	var payload opencodeGoUsagePayload
	if json.Unmarshal(raw, &payload) != nil {
		return nil, errors.New("用量响应格式无效")
	}
	var lines []agentUsageLine
	for _, window := range []struct{ key, label string }{{"rolling", "5 小时"}, {"weekly", "每周"}, {"monthly", "每月"}} {
		usage, ok := payload.Usage[window.key]
		if !ok || usage.Percent == nil {
			continue
		}
		line := agentUsageLine{Label: window.label, RemainingPercent: usagePercent(100 - *usage.Percent)}
		if usage.ResetsAt != nil {
			line.ResetsAt = usage.ResetsAt.Unix()
		}
		lines = append(lines, line)
	}
	return lines, nil
}

func usageGET(ctx context.Context, endpoint, key string, target any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return errors.New("用量查询地址无效")
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Accept", "application/json")
	client := DesktopHTTPClient(12 * time.Second)
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	response, err := client.Do(req)
	if err != nil {
		return errors.New("用量查询失败，请检查网络后重试")
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
		return fmt.Errorf("账户鉴权失败，请检查 API Key 和套餐%s", usageErrorDetail(response.Body))
	}
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("用量查询失败（HTTP %d）%s", response.StatusCode, usageErrorDetail(response.Body))
	}
	if json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(target) != nil {
		return errors.New("用量响应格式无效")
	}
	return nil
}

// 服务商用 JSON 说明失败原因时（如套餐已到期），把原因附在提示后面；兼容 {error:{message}}、{error:"…"} 与 {message}。
func usageErrorDetail(body io.Reader) string {
	var payload struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
	}
	if json.NewDecoder(io.LimitReader(body, 1<<16)).Decode(&payload) != nil {
		return ""
	}
	var nested struct {
		Message string `json:"message"`
	}
	switch {
	case json.Unmarshal(payload.Error, &nested) == nil && nested.Message != "":
		payload.Message = nested.Message
	case len(payload.Error) > 2 && payload.Error[0] == '"':
		json.Unmarshal(payload.Error, &payload.Message)
	}
	if detail := []rune(strings.TrimSpace(payload.Message)); len(detail) > 120 {
		payload.Message = string(detail[:120]) + "…"
	}
	if payload.Message == "" {
		return ""
	}
	return "：" + payload.Message
}

func usageWindowLabel(minutes int) string {
	switch minutes {
	case 300:
		return "5 小时"
	case 10080:
		return "每周"
	case 0:
		return "套餐额度"
	}
	return time.Duration(minutes * int(time.Minute)).String()
}

func usagePercent(remaining float64) *float64 {
	value := max(0, min(100, remaining))
	return &value
}

func readZCodeAgentUsage(ctx context.Context, region string) ([]agentUsageLine, error) {
	key := strings.TrimSpace(os.Getenv("ZAI_API_KEY"))
	if key == "" {
		return nil, errors.New("请配置环境变量 ZAI_API_KEY 后重启 ReqFlow")
	}
	host := "https://open.bigmodel.cn"
	if region == "global" {
		host = "https://api.z.ai"
	}
	var raw json.RawMessage
	if err := usageGET(ctx, host+"/api/monitor/usage/quota/limit", key, &raw); err != nil {
		return nil, err
	}
	return zcodeQuotaLines(raw)
}

func zcodeQuotaLines(raw json.RawMessage) ([]agentUsageLine, error) {
	var payload zcodeUsagePayload
	if json.Unmarshal(raw, &payload) != nil {
		return nil, errors.New("用量响应格式无效")
	}
	if (payload.Success != nil && !*payload.Success) || (payload.Code != 0 && payload.Code != 200) {
		return nil, errors.New("套餐额度查询失败，请检查 API Key 和套餐地区")
	}
	return payload.lines(), nil
}

type zcodeUsagePayload struct {
	Code    int   `json:"code"`
	Success *bool `json:"success"`
	Data    struct {
		Limits []struct {
			Type          string   `json:"type"`
			Unit          int      `json:"unit"`
			Number        int      `json:"number"`
			Percentage    *float64 `json:"percentage"`
			Limit         *float64 `json:"usage"`
			Remaining     *float64 `json:"remaining"`
			NextResetTime int64    `json:"nextResetTime"`
		} `json:"limits"`
	} `json:"data"`
}

func (p zcodeUsagePayload) lines() []agentUsageLine {
	var lines []agentUsageLine
	for _, limit := range p.Data.Limits {
		group := "Token"
		if limit.Type == "CREDIT_LIMIT" {
			group = "积分"
		} else if limit.Type != "TOKENS_LIMIT" {
			continue
		}
		var label string
		switch {
		case limit.Unit == 3 && limit.Number == 5, limit.Unit == 0 && limit.Number == 0:
			label = usageWindowLabel(300)
		case limit.Unit == 6 && (limit.Number == 1 || limit.Number == 7):
			label = usageWindowLabel(10080)
		default:
			continue
		}
		line := agentUsageLine{Label: label, Group: group, ResetsAt: limit.NextResetTime / 1000}
		if limit.Percentage != nil {
			line.RemainingPercent = usagePercent(100 - *limit.Percentage)
		}
		if limit.Limit != nil && *limit.Limit > 0 && limit.Remaining != nil {
			line.Detail = fmt.Sprintf("%g / %g", *limit.Remaining, *limit.Limit)
			if line.RemainingPercent == nil {
				line.RemainingPercent = usagePercent(100 * *limit.Remaining / *limit.Limit)
			}
		}
		if line.Detail != "" || line.RemainingPercent != nil {
			lines = append(lines, line)
		}
	}
	return lines
}

func readDeepSeekAgentUsage(ctx context.Context) ([]agentUsageLine, error) {
	key := strings.TrimSpace(os.Getenv("DEEPSEEK_API_KEY"))
	if key == "" {
		return nil, errors.New("请配置环境变量 DEEPSEEK_API_KEY 后重启 ReqFlow")
	}
	var payload deepSeekUsagePayload
	if err := usageGET(ctx, "https://api.deepseek.com/user/balance", key, &payload); err != nil {
		return nil, err
	}
	return payload.lines(), nil
}

type deepSeekUsagePayload struct {
	BalanceInfos []struct {
		Currency string `json:"currency"`
		Total    string `json:"total_balance"`
	} `json:"balance_infos"`
}

func (p deepSeekUsagePayload) lines() []agentUsageLine {
	var lines []agentUsageLine
	for _, balance := range p.BalanceInfos {
		if balance.Total != "" && balance.Currency != "" {
			lines = append(lines, agentUsageLine{Label: "余额", Detail: balance.Total + " " + balance.Currency})
		}
	}
	return lines
}

func resolveAgyCLI() (string, error) {
	path, err := exec.LookPath("agy")
	if err != nil && runtime.GOOS == "windows" {
		path = filepath.Join(os.Getenv("LOCALAPPDATA"), "agy", "bin", "agy.exe")
		_, err = os.Stat(path)
	}
	if err != nil {
		return "", errors.New("未找到 agy，请安装并登录 Antigravity CLI")
	}
	return path, nil
}

func readAgyAgentUsage(ctx context.Context) ([]agentUsageLine, error) {
	path, err := resolveAgyCLI()
	if err != nil {
		return nil, err
	}
	cmd := providerCommand(ctx, path, []string{"-p", "/usage", "--output-format", "json"})
	cmd.Dir = os.TempDir()
	output := &aiLimitedOutput{limit: 1 << 20}
	cmd.Stdout = output
	cmd.Stderr = io.Discard
	if runProviderCommand(cmd) != nil || output.tooLarge {
		return nil, errors.New("Antigravity 用量查询失败，请检查 CLI 版本、登录和网络")
	}
	return parseAgyUsage([]byte(output.String()))
}

func parseAgyUsage(raw []byte) ([]agentUsageLine, error) {
	var payload struct {
		Status  string `json:"status"`
		Command struct {
			Data struct {
				Groups []struct {
					Name    string `json:"name"`
					Buckets []struct {
						Name      string    `json:"name"`
						Window    string    `json:"window"`
						Remaining *float64  `json:"remaining_fraction"`
						ResetTime time.Time `json:"reset_time"`
					} `json:"buckets"`
				} `json:"groups"`
			} `json:"data"`
		} `json:"command"`
	}
	if json.Unmarshal(raw, &payload) != nil || payload.Status != "SUCCESS" {
		return nil, errors.New("Antigravity 未返回额度，请检查 CLI 版本和登录状态")
	}
	var lines []agentUsageLine
	for _, group := range payload.Command.Data.Groups {
		for _, bucket := range group.Buckets {
			if bucket.Remaining == nil {
				continue
			}
			label := bucket.Name
			switch bucket.Window {
			case "5h":
				label = usageWindowLabel(300)
			case "weekly":
				label = usageWindowLabel(10080)
			}
			lines = append(lines, agentUsageLine{Label: label, Group: group.Name, RemainingPercent: usagePercent(100 * *bucket.Remaining), ResetsAt: max(0, bucket.ResetTime.Unix())})
		}
	}
	return lines, nil
}

type codexUsageWindow struct {
	UsedPercent *float64 `json:"usedPercent"`
	Minutes     int      `json:"windowDurationMins"`
	ResetsAt    int64    `json:"resetsAt"`
}

type codexUsageBucket struct {
	Name      string           `json:"limitName"`
	Primary   codexUsageWindow `json:"primary"`
	Secondary codexUsageWindow `json:"secondary"`
	Credits   struct {
		HasCredits bool   `json:"hasCredits"`
		Unlimited  bool   `json:"unlimited"`
		Balance    string `json:"balance"`
	} `json:"credits"`
}

type codexUsagePayload struct {
	RateLimits          codexUsageBucket            `json:"rateLimits"`
	RateLimitsByLimitID map[string]codexUsageBucket `json:"rateLimitsByLimitId"`
}

func (p codexUsagePayload) lines() []agentUsageLine {
	buckets := p.RateLimitsByLimitID
	if len(buckets) == 0 {
		buckets = map[string]codexUsageBucket{"codex": p.RateLimits}
	}
	ids := make([]string, 0, len(buckets))
	for id := range buckets {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	var lines []agentUsageLine
	for _, id := range ids {
		bucket := buckets[id]
		group := bucket.Name
		if group == "" && id != "codex" {
			group = id
		}
		for _, window := range []codexUsageWindow{bucket.Primary, bucket.Secondary} {
			if window.UsedPercent != nil {
				lines = append(lines, agentUsageLine{Label: usageWindowLabel(window.Minutes), Group: group, RemainingPercent: usagePercent(100 - *window.UsedPercent), ResetsAt: window.ResetsAt})
			}
		}
		if bucket.Credits.HasCredits || bucket.Credits.Unlimited {
			detail := bucket.Credits.Balance
			if bucket.Credits.Unlimited {
				detail = "不限"
			}
			if detail != "" {
				lines = append(lines, agentUsageLine{Label: "积分余额", Group: group, Detail: detail})
			}
		}
	}
	return lines
}

func readCodexAgentUsage(ctx context.Context) ([]agentUsageLine, error) {
	path, err := resolveProviderCLI("codex")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "app-server", "--listen", "stdio://")
	if runtime.GOOS == "windows" && !strings.EqualFold(filepath.Ext(path), ".exe") {
		// Keep stdin open for the JSON-RPC exchange through npm's Windows shim.
		cmd = exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `& $env:REQFLOW_AI_COMMAND app-server --listen stdio://; exit $LASTEXITCODE`)
		cmd.Env = append(os.Environ(), "REQFLOW_AI_COMMAND="+path)
	}
	aiHideCommand(cmd)
	cmd.Dir = os.TempDir()
	cmd.Stderr = io.Discard
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, errors.New("无法打开 Codex App Server 输入")
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return nil, errors.New("无法启动 Codex App Server")
	}
	defer func() {
		stdin.Close()
		cancel()
		_ = cmd.Wait()
	}()
	if runtime.GOOS == "windows" {
		if cleanup, err := containAgentProcess(cmd); err == nil {
			defer cleanup()
		}
	}
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 4096), 1<<20)
	// A timeout must also unblock a read if a launcher child inherited stdout.
	stop := context.AfterFunc(ctx, func() { _ = stdout.Close() })
	defer stop()
	if _, err = io.WriteString(stdin, "{\"id\":1,\"method\":\"initialize\",\"params\":{\"clientInfo\":{\"name\":\"reqflow\",\"version\":\"1\"}}}\n"); err == nil {
		_, err = codexUsageResponse(scanner, 1)
	}
	if err != nil {
		return nil, errors.New("Codex App Server 初始化失败，请检查 CLI 版本")
	}
	if _, err = io.WriteString(stdin, "{\"method\":\"initialized\"}\n{\"id\":2,\"method\":\"account/rateLimits/read\"}\n"); err != nil {
		return nil, errors.New("无法向 Codex 查询套餐额度")
	}
	raw, err := codexUsageResponse(scanner, 2)
	if err != nil {
		return nil, errors.New("Codex 用量查询失败，请检查 CLI 登录、套餐和网络")
	}
	var payload codexUsagePayload
	if json.Unmarshal(raw, &payload) != nil {
		return nil, errors.New("Codex 用量响应格式无效")
	}
	return payload.lines(), nil
}

func codexUsageResponse(scanner *bufio.Scanner, id int) (json.RawMessage, error) {
	for scanner.Scan() {
		var message struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
		}
		if json.Unmarshal(scanner.Bytes(), &message) == nil && message.ID == id {
			if len(message.Result) > 0 && string(message.Result) != "null" {
				return message.Result, nil
			}
			break
		}
	}
	return nil, errors.New("Codex App Server 未返回结果")
}
