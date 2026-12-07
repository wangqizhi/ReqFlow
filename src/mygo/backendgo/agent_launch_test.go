package backendgo

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestAgentLaunchOptionsPersistAndValidate(t *testing.T) {
	b := aiTestBackend(t)
	if _, err := b.saveAgentLaunchOptions("codex", agentLaunchOptions{Model: " gpt-6.1-terra ", Effort: "high"}); err != nil {
		t.Fatal(err)
	}
	if _, err := b.saveAgentLaunchOptions("agy", agentLaunchOptions{Model: "gemini-4-carbon", Effort: "high"}); err != nil {
		t.Fatal(err)
	}
	options := b.readAgentLaunchOptions()
	if options["codex"] != (agentLaunchOptions{Model: "gpt-6.1-terra", Effort: "high"}) || options["agy"].Model != "gemini-4-carbon" {
		t.Fatal("launch options not persisted", options)
	}
	// 只设置思考等级时模型留空，由 CLI 配置决定。
	if _, err := b.saveAgentLaunchOptions("codex", agentLaunchOptions{Effort: "xhigh"}); err != nil {
		t.Fatal(err)
	}
	if options = b.readAgentLaunchOptions(); options["codex"].Model != "" || options["codex"].Effort != "xhigh" {
		t.Fatal(options)
	}
	for _, tc := range []struct {
		agent   string
		options agentLaunchOptions
	}{
		{"codex", agentLaunchOptions{Model: "gpt & echo injected"}},
		{"codex", agentLaunchOptions{Effort: "bogus"}},
		{"agy", agentLaunchOptions{Effort: "none"}},
		{"agy", agentLaunchOptions{Model: strings.Repeat("a", 121)}},
		{"pi", agentLaunchOptions{}},
	} {
		if _, err := b.saveAgentLaunchOptions(tc.agent, tc.options); err == nil {
			t.Fatalf("invalid launch options accepted: %s %+v", tc.agent, tc.options)
		}
	}
	if options = b.readAgentLaunchOptions(); options["codex"].Effort != "xhigh" || options["agy"].Model != "gemini-4-carbon" {
		t.Fatal("rejected save changed stored options", options)
	}
	// 无法识别的已存值按「遵从 CLI 配置」处理，不影响另一个 Agent。
	stored := map[string]any{"codex": map[string]any{"model": "bad & model"}, "agy": map[string]any{"model": "gemini-4-neon", "effort": "xhigh"}}
	if err := desktopAtomicJSON(filepath.Join(b.DataDir, "agent-launch.json"), stored); err != nil {
		t.Fatal(err)
	}
	if options = b.readAgentLaunchOptions(); options["codex"] != (agentLaunchOptions{}) || options["agy"].Effort != "xhigh" {
		t.Fatal(options)
	}
	if err := os.WriteFile(filepath.Join(b.DataDir, "agent-launch.json"), []byte("not json"), 0600); err != nil {
		t.Fatal(err)
	}
	if options = b.readAgentLaunchOptions(); options["agy"] != (agentLaunchOptions{}) || len(options) != len(agentLaunchTargets) {
		t.Fatal("unreadable file must fall back to CLI defaults", options)
	}
}

func TestAgentLaunchArguments(t *testing.T) {
	// REQ-405：留空的项不传参，遵从 CLI 自身配置。
	for _, tc := range []struct {
		agent   string
		options agentLaunchOptions
		want    string
	}{
		{"codex", agentLaunchOptions{}, ""},
		{"codex", agentLaunchOptions{Model: "gpt-6.1-terra"}, "--model gpt-6.1-terra"},
		{"codex", agentLaunchOptions{Effort: "high"}, "-c model_reasoning_effort=high"},
		{"codex", agentLaunchOptions{Model: "gpt-6.1-terra", Effort: "high"}, "--model gpt-6.1-terra -c model_reasoning_effort=high"},
		{"agy", agentLaunchOptions{Model: "gemini-4-carbon", Effort: "high"}, "--model gemini-4-carbon --effort high"},
		{"agy", agentLaunchOptions{Model: "gemini-pro-orchestrator"}, "--model gemini-pro-orchestrator"},
	} {
		if got := strings.Join(agentLaunchArgs(tc.agent, tc.options), " "); got != tc.want {
			t.Fatalf("%s %+v: got %q, want %q", tc.agent, tc.options, got, tc.want)
		}
	}
}

func TestAgentLaunchModelsFollowCliCatalog(t *testing.T) {
	// REQ-405：Codex 读取 CLI 维护的本地模型缓存，等级随模型返回。
	t.Setenv("CODEX_HOME", t.TempDir())
	cache := `{"models":[{"slug":"gpt-a","display_name":"GPT A","visibility":"list","supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}]},{"slug":"gpt-b","supported_reasoning_levels":[{"effort":"medium"}]}]}`
	if err := os.WriteFile(filepath.Join(codexHome(), "models_cache.json"), []byte(cache), 0600); err != nil {
		t.Fatal(err)
	}
	models, note, err := agentLaunchModels("codex")
	if err != nil || len(models) != 2 || !reflect.DeepEqual(models[0], cliModel{ID: "gpt-a", Name: "GPT A", ReasoningEfforts: []string{"low", "high"}}) || !strings.Contains(note, "本地模型缓存") {
		t.Fatal(models, note, err)
	}
	os.Remove(filepath.Join(codexHome(), "models_cache.json"))
	if models, note, err = agentLaunchModels("codex"); err != nil || len(models) != 0 || !strings.Contains(note, "未读取到可用模型") {
		t.Fatal("missing cache should fall back to manual input", models, note, err)
	}
	if _, _, err = agentLaunchModels("pi"); err == nil {
		t.Fatal("unsupported agent accepted")
	}
}

func TestParseAgyModels(t *testing.T) {
	// `agy models` 每行是「模型 ID<TAB>名称」：按系列归并，等级保持固定顺序，
	// 没有等级后缀的 Orchestrator 保留原名且不提供等级。
	output := "gemini-4-neon-high\tGemini 4 Neon (High)\r\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\r\n" +
		"gemini-4-carbon-medium\tGemini 4 Carbon (Medium)\r\ngemini-4-carbon-low\tGemini 4 Carbon (Low)\r\n" +
		"gemini-pro-orchestrator\tOrchestrator (Carbon)\r\nno tab line\r\n\tmissing id\r\nbad id\tBad (High)\r\n"
	want := []cliModel{
		{ID: "gemini-4-neon", Name: "Gemini 4 Neon", ReasoningEfforts: []string{"high", "xhigh"}},
		{ID: "gemini-4-carbon", Name: "Gemini 4 Carbon", ReasoningEfforts: []string{"low", "medium"}},
		{ID: "gemini-pro-orchestrator", Name: "Orchestrator (Carbon)"},
	}
	if models := parseAgyModels(output); !reflect.DeepEqual(models, want) {
		t.Fatalf("models = %+v, want %+v", models, want)
	}
	if models := parseAgyModels("Fetching available models...\n"); len(models) != 0 {
		t.Fatal("noise parsed as models", models)
	}
}
