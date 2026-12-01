package backendgo

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCreationUsageDeduplicatesPreciseSessionSample(t *testing.T) {
	dir, root := t.TempDir(), t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", dir)
	sessions := filepath.Join(dir, "sessions", "fixture-project")
	if err := os.MkdirAll(sessions, 0700); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	at := now.Add(-time.Second).Truncate(time.Millisecond)
	assistant := func(stamp time.Time, input, output int) map[string]any {
		return map[string]any{"type": "message", "timestamp": stamp.Format(time.RFC3339Nano),
			"message": map[string]any{"role": "assistant", "model": "test-model", "usage": map[string]any{"input": input, "output": output, "cacheRead": 5}}}
	}
	writeUsageLines(t, filepath.Join(sessions, "log_exact.jsonl"), false,
		map[string]any{"type": "session", "id": "exact", "cwd": root},
		assistant(now.Add(-10*time.Second), 900, 100),
		assistant(at, 25, 7),
		assistant(now.Add(time.Minute), 750, 80))
	args := map[string]any{"usage-client": "pi", "usage-cwd": root, "session": "exact"}
	meta, usage, err := cliCreationUsage(args)
	in, cached, out := usageTotals(usage)
	if err != nil || in != 30 || cached != 5 || out != 7 || !usageStamp(meta["sampleAt"]).Equal(at) {
		t.Fatalf("unexpected sample: %v %v %v", meta, usage, err)
	}
	if _, rows, err := cliCreationUsage(map[string]any{"usage-client": "pi", "usage-cwd": t.TempDir(), "session": "exact"}); err != nil || len(rows) != 0 {
		t.Fatalf("session from a different project matched: %v %v", rows, err)
	}
	project := "project-1"
	created := func(id string, stamp time.Time) map[string]any {
		return map[string]any{"id": id, "history": []any{map[string]any{"event": "创建", "time": stamp.Format(time.RFC3339Nano), "creationUsage": meta, "usage": usage}}}
	}
	state := map[string]any{"projects": []any{map[string]any{"id": project, "items": []any{created("first", now), created("second", now.Add(time.Second))}}}}
	reports := map[string][]any{}
	addCreationStatsUsage(dir, state, reports)
	if len(reports) != 1 || len(reports[creationStatsKey("first")]) != 1 || len(reports[creationStatsKey("second")]) != 0 {
		t.Fatal(reports)
	}
	windows := statsUsageWindows(state, reports)["pi"]
	if !usageInWindow(windows, project, "exact", at) || usageInWindow(windows, project, "other", at) || usageInWindow(windows, project, "exact", at.Add(time.Millisecond)) {
		t.Fatal(windows)
	}
	if coreHas(coreMap(usage[0]), "sampleAt") {
		t.Fatal("statistics mutated persisted usage rows")
	}
}

func TestAntigravityCreationUsageRequiresMatchingReceipt(t *testing.T) {
	home := t.TempDir()
	t.Setenv("ANTIGRAVITY_DATA_DIR", "")
	session := "c395da56-34b4-4efc-9687-4fbe9fe292ba"
	logDir := filepath.Join(home, ".config", "antigravity", "brain", session, ".system_generated", "logs")
	if err := os.MkdirAll(logDir, 0700); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	stamp := func(t time.Time) string { return t.Format(time.RFC3339Nano) }
	writeUsageLines(t, filepath.Join(logDir, "transcript_full.jsonl"), false,
		map[string]any{"type": "PLANNER_RESPONSE", "status": "DONE", "source": "MODEL", "step_index": 2, "created_at": stamp(now.Add(-time.Second)),
			"model": "gemini-fixture", "input_tokens": 17, "cache_read_tokens": 11, "output_tokens": 4},
		map[string]any{"type": "GENERIC", "status": "DONE", "created_at": stamp(now), "content": `{"ok":true,"usageReceipt":"match","project":{"id":"project-1"}}`},
		map[string]any{"type": "GENERIC", "status": "DONE", "created_at": stamp(now), "content": `{"ok":true,"usageReceipt":"wrong","project":{"id":"another-project"}}`})
	event := map[string]any{"event": "创建", "time": stamp(now)}
	meta := map[string]any{"client": "antigravity", "requestedAt": stamp(now)}
	matches := antigravityCreationSamples(home, map[string]createdUsageItem{
		"match": {"match", "project-1", event, meta},
		"wrong": {"wrong", "project-1", event, meta},
	})
	in, cached, out := usageTotals(matches["match"].rows)
	if len(matches) != 1 || in != 28 || cached != 11 || out != 4 {
		t.Fatal(matches)
	}
}
