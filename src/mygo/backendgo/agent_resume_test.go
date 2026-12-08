package backendgo

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestAgentResumeLegacyTranscriptRequiresOriginalReceipt(t *testing.T) {
	home, root, unrelated := t.TempDir(), t.TempDir(), t.TempDir()
	runID, project, session := coreUUID(), coreUUID(), coreUUID()
	t.Setenv("CODEX_HOME", home)
	day := filepath.Join(home, "sessions", "2026", "12", "08")
	if err := os.MkdirAll(day, 0o700); err != nil {
		t.Fatal(err)
	}
	receipt := coreJSON(map[string]any{"ok": true, "runFile": filepath.Join(home, runID+".json"), "project": map[string]any{"id": project}})
	write := func(id, cwd, output string) {
		t.Helper()
		meta := coreJSON(map[string]any{"type": "session_meta", "payload": map[string]any{"id": id, "cwd": cwd}})
		result := coreJSON(map[string]any{"type": "response_item", "payload": map[string]any{"type": "function_call_output", "output": "Output: " + output}})
		if err := os.WriteFile(filepath.Join(day, id+".jsonl"), []byte(meta+"\n"+result+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	execution := map[string]any{"startedAt": time.Now().Add(-time.Hour).Format(time.RFC3339Nano)}
	find := func() string { return findAgentConversation(home, "codex", runID, project, root, execution) }
	write(coreUUID(), root, "mention only: "+runID+".json")
	write(coreUUID(), unrelated, receipt)
	if got := find(); got != "" {
		t.Fatalf("matched an unrelated transcript: %s", got)
	}
	write(session, root, receipt)
	if got := find(); got != session {
		t.Fatalf("original transcript: got %q, want %q", got, session)
	}
	write(coreUUID(), root, receipt)
	if got := find(); got != "" {
		t.Fatalf("matched an ambiguous transcript: %s", got)
	}
}
