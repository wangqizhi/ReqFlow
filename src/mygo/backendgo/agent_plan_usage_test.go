package backendgo

import (
	"context"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAgentUsageBridgeReportsMissingCredentials(t *testing.T) {
	t.Setenv("DEEPSEEK_API_KEY", "")
	b := &Backend{DataDir: t.TempDir()}
	ctx := context.Background()
	value, err := b.Invoke(ctx, "agents:saveUsageSettings", []any{map[string]any{"agent": "dsh", "enabled": true}})
	settings, ok := aiMap(value)["settings"].(agentUsageSettings)
	if err != nil || aiMap(value)["ok"] != true || !ok || !slices.Contains(settings.Enabled, "dsh") {
		t.Fatalf("unexpected settings result: %+v, %v", value, err)
	}
	value, err = b.Invoke(ctx, "agents:usage", []any{"dsh"})
	if err != nil || aiMap(value)["ok"] != false || !strings.Contains(aiString(aiMap(value)["error"]), "DEEPSEEK_API_KEY") {
		t.Fatalf("unexpected query result: %+v, %v", value, err)
	}
}

func TestAgentUsageSettingsIndependentOfAssignment(t *testing.T) {
	b := &Backend{DataDir: t.TempDir()}
	settings, err := b.readAgentUsageSettings()
	if err != nil || len(settings.Enabled) != 0 || settings.ZCodeRegion != "cn" {
		t.Fatalf("unexpected defaults: %+v, %v", settings, err)
	}
	for _, patch := range []map[string]any{
		{"agent": "dsh", "enabled": true},
		{"agent": "zcode", "enabled": true, "zcodeRegion": "global"},
		{"agent": "dsh", "enabled": false},
	} {
		if _, err := b.invokeAgentUsage("agents:saveUsageSettings", []any{patch}); err != nil {
			t.Fatal(err)
		}
	}
	settings, err = b.readAgentUsageSettings()
	if err != nil || !slices.Equal(settings.Enabled, []string{"zcode"}) || settings.ZCodeRegion != "global" {
		t.Fatalf("unexpected saved settings: %+v, %v", settings, err)
	}
	if _, err := b.invokeAgentUsage("agents:usage", []any{"dsh"}); err == nil {
		t.Fatal("disabled provider accepted a query")
	}
	assignment, err := b.invokeAgents("agents:get", nil)
	if err != nil || len(aiArray(aiMap(assignment)["enabled"])) != 1 {
		t.Fatalf("usage observation altered assignment settings: %+v, %v", assignment, err)
	}
}

func TestProviderUsageSelectsAPIByHost(t *testing.T) {
	for address, path := range map[string]string{
		"https://api.deepseek.com":                   "/user/balance",
		"https://openrouter.ai/api/v1":               "/api/v1/credits",
		"https://opencode.ai/inference/go/openai/v1": "/inference/go/v1/usage",
		"https://open.bigmodel.cn/api/paas/v4":       "/api/monitor/usage/quota/limit",
	} {
		u, err := url.Parse(address)
		api, known := usageAPIFor(u)
		if err != nil || !known || api.path != path {
			t.Fatalf("%s: unexpected usage API %+v, %v", address, api, err)
		}
	}
	for _, address := range []string{"https://opencode.ai/zen/v1", "https://relay.example/v1"} {
		u, _ := url.Parse(address)
		if _, known := usageAPIFor(u); known {
			t.Fatalf("%s: unexpectedly supported", address)
		}
	}
}

func TestProviderUsageParsesBalances(t *testing.T) {
	credits, err := openRouterCreditsLines([]byte(`{"data":{"total_credits":100.5,"total_usage":25.75}}`))
	if err != nil || len(credits) != 1 || credits[0].Label != "余额" || credits[0].Detail != "74.75 USD" {
		t.Fatalf("unexpected OpenRouter balance: %+v, %v", credits, err)
	}
	goLines, err := opencodeGoUsageLines([]byte(`{"usage":{"rolling":{"status":"ok","percent":30,"resetsAt":"2026-12-07T07:00:00.000Z"},"weekly":{"status":"rate-limited","percent":100,"resetsAt":"2026-12-14T00:00:00.000Z"},"monthly":{"status":"ok","percent":50,"resetsAt":"2027-01-01T00:00:00.000Z"}}}`))
	reset, _ := time.Parse(time.RFC3339, "2026-12-07T07:00:00Z")
	if err != nil || len(goLines) != 3 || goLines[0].Label != "5 小时" || *goLines[0].RemainingPercent != 70 || goLines[0].ResetsAt != reset.Unix() ||
		goLines[1].Label != "每周" || *goLines[1].RemainingPercent != 0 || goLines[2].Label != "每月" || *goLines[2].RemainingPercent != 50 {
		t.Fatalf("unexpected OpenCode Go usage: %+v, %v", goLines, err)
	}
	zcode, err := zcodeQuotaLines([]byte(`{"code":200,"data":{"limits":[{"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":10,"remaining":90000,"usage":1000,"nextResetTime":1796600000000}]}}`))
	if err != nil || len(zcode) != 1 || zcode[0].Label != "5 小时" || zcode[0].Detail != "90000 / 1000" || zcode[0].ResetsAt != 1796600000 {
		t.Fatalf("unexpected quota usage: %+v, %v", zcode, err)
	}
	if _, err := zcodeQuotaLines([]byte(`{"success":false,"code":401}`)); err == nil {
		t.Fatal("failed quota lookup accepted")
	}
}

func TestProviderUsageBridgeListsObservedProfiles(t *testing.T) {
	b := &Backend{DataDir: t.TempDir()}
	observed := map[string]any{"id": "api-1", "kind": "api", "provider": "DeepSeek", "url": "https://relay.example/v1", "apiKey": "secret", "model": "m", "observeUsage": true}
	plain := map[string]any{"id": "api-2", "kind": "api", "provider": "Other", "url": "https://api.deepseek.com", "apiKey": "secret", "model": "m"}
	localCLI := map[string]any{"id": "cli-1", "kind": "cli", "cli": "codex", "provider": "Codex", "url": "", "apiKey": "", "model": "gpt", "observeUsage": true}
	stored := map[string]any{}
	for key, value := range observed {
		stored[key] = value
	}
	stored["profiles"], stored["activeProfileId"] = []any{observed, plain, localCLI}, "api-1"
	if _, err := b.saveAISettings(stored); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(b.DataDir, "ai-settings.json"))
	if err != nil || strings.Contains(string(raw), "secret") || !strings.Contains(string(raw), `"observeUsage":true`) {
		t.Fatalf("usage flag lost or key stored in plain text: %v", err)
	}
	ctx := context.Background()
	value, err := b.Invoke(ctx, "agents:usageProviders", nil)
	providers, _ := aiMap(value)["providers"].([]agentUsageProvider)
	var first agentUsageProvider
	if len(providers) == 1 {
		first = providers[0]
	}
	if err != nil || aiMap(value)["ok"] != true || len(providers) != 1 || first.ID != "api-1" || first.Name != "DeepSeek" {
		t.Fatalf("unexpected providers: %+v, %v", value, err)
	}
	value, err = b.Invoke(ctx, "agents:providerUsage", []any{"api-1"})
	if err != nil || aiMap(value)["ok"] != false || aiString(aiMap(value)["error"]) != "该供应商暂不支持用量或余额查询" {
		t.Fatalf("unsupported host accepted: %+v, %v", value, err)
	}
	for _, id := range []string{"api-2", "cli-1"} {
		value, err = b.Invoke(ctx, "agents:providerUsage", []any{id})
		if err != nil || aiMap(value)["ok"] != false || aiString(aiMap(value)["error"]) != "此配置未开启用量观测" {
			t.Fatalf("%s accepted a query: %+v, %v", id, value, err)
		}
	}
}

func TestCodexAgentUsageLabelsByWindowDuration(t *testing.T) {
	var payload codexUsagePayload
	raw := []byte(`{"rateLimitsByLimitId":{"codex":{"primary":{"usedPercent":25,"windowDurationMins":10080},"secondary":null},"spark":{"limitName":"Spark","primary":{"usedPercent":100,"windowDurationMins":300,"resetsAt":1796600000}}}}`)
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatal(err)
	}
	lines := payload.lines()
	if len(lines) != 2 || lines[0].Label != "每周" || lines[1].Label != "5 小时" || lines[1].Group != "Spark" ||
		lines[1].RemainingPercent == nil || *lines[1].RemainingPercent != 0 || lines[1].ResetsAt != 1796600000 {
		t.Fatalf("unexpected Codex usage: %+v", lines)
	}
}

func TestAgentPlanUsageParsesProviderUnits(t *testing.T) {
	agy, err := parseAgyUsage([]byte(`{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini","buckets":[{"window":"5h","remaining_fraction":0.75,"reset_time":"1970-01-01T00:00:00Z"},{"window":"weekly","remaining_fraction":1}]}]}}}`))
	if err != nil || len(agy) != 2 || agy[0].Group != "Gemini" || agy[1].Label != "每周" ||
		agy[0].RemainingPercent == nil || *agy[0].RemainingPercent != 75 || agy[0].ResetsAt != 0 {
		t.Fatalf("unexpected Antigravity usage: %+v, %v", agy, err)
	}
	var zcode zcodeUsagePayload
	if err := json.Unmarshal([]byte(`{"code":200,"data":{"limits":[{"type":"CREDIT_LIMIT","unit":6,"number":1,"percentage":100,"remaining":0,"usage":2000,"nextResetTime":1796600000000},{"type":"TOKENS_LIMIT","unit":3,"number":5,"percentage":10},{"type":"TIME_LIMIT","unit":5,"number":1,"percentage":5}]}}`), &zcode); err != nil {
		t.Fatal(err)
	}
	zlines := zcode.lines()
	if len(zlines) != 2 || zlines[0].Label != "每周" || zlines[0].Detail != "0 / 2000" ||
		zlines[0].ResetsAt != 1796600000 || zlines[1].Label != "5 小时" {
		t.Fatalf("unexpected ZCode usage: %+v", zlines)
	}
	var deepSeek deepSeekUsagePayload
	if err := json.Unmarshal([]byte(`{"is_available":false,"balance_infos":[{"currency":"CNY","total_balance":"0.00"}]}`), &deepSeek); err != nil {
		t.Fatal(err)
	}
	balances := deepSeek.lines()
	if len(balances) != 1 || balances[0].Detail != "0.00 CNY" || balances[0].RemainingPercent != nil {
		t.Fatalf("unexpected DeepSeek balance: %+v", balances)
	}
}
