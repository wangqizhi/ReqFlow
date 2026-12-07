package backendgo

import (
	"encoding/json"
	"slices"
	"testing"
)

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
