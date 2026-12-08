package backendgo

import (
	"bufio"
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"
)

var agentSessionID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)

type agentRecovery struct {
	session, runFile, cwd string
}

// Keep the original plugin snapshot so completion still checks the run, batch and item versions.
func localAgentSnapshot(home, client, runID, project, root, dataFile string) (agentRecovery, error) {
	dir := filepath.Join(home, ".reqflow-"+client)
	dirs := []string{dir}
	if config := os.Getenv("REQFLOW_PLUGIN_CONFIG"); config != "" {
		dirs = append(dirs, filepath.Dir(config))
	}
	for _, dir := range dirs {
		file := filepath.Join(dir, "runs", runID+".json")
		value, err := desktopReadJSON(file, nil)
		snapshot := coreMap(value)
		cwd := coreString(snapshot["cwd"])
		if err == nil && snapshot["id"] == runID && snapshot["projectId"] == project && snapshot["claimed"] == true &&
			usageDirInRoot(cwd, root) && strings.EqualFold(filepath.Clean(coreString(snapshot["dataFile"])), filepath.Clean(dataFile)) {
			return agentRecovery{runFile: file, cwd: cwd}, nil
		}
	}
	return agentRecovery{}, errors.New("未找到此任务的本机领取记录，无法恢复原会话")
}

func findAgentConversation(home, client, runID, project, root string, execution map[string]any) string {
	if session := coreString(execution["sessionId"]); agentSessionID.MatchString(session) {
		return session
	}
	since := usageStamp(execution["startedAt"])
	if since.IsZero() {
		return ""
	}
	if client == "antigravity" {
		runs := map[string]*antigravityRun{}
		addAntigravityWindow(runs, project, execution, time.Now())
		var session string
		for _, dir := range antigravityRoots(home) {
			files, _ := filepath.Glob(filepath.Join(dir, "brain", "*", ".system_generated", "logs", "transcript*.jsonl"))
			for _, file := range files {
				name := filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(file))))
				if !antigravityUUID.MatchString(name) || !updatedSince(file, since) || !readAntigravityTranscript(file, name, runs).runs[runID] {
					continue
				}
				if session != "" && session != name {
					return ""
				}
				session = name
			}
		}
		return session
	}
	// Older bridge versions do not record a session ID. Only use a transcript
	// with the original run UUID and project path, never the most recent chat.
	var pattern string
	switch client {
	case "codex":
		pattern = filepath.Join(cmp.Or(os.Getenv("CODEX_HOME"), filepath.Join(home, ".codex")), "sessions", "*", "*", "*", "*.jsonl")
	case "claude-code":
		pattern = filepath.Join(cmp.Or(os.Getenv("CLAUDE_CONFIG_DIR"), filepath.Join(home, ".claude")), "projects", "*", "*.jsonl")
	case "pi":
		piHome := cmp.Or(os.Getenv("PI_CODING_AGENT_DIR"), filepath.Join(home, ".pi", "agent"))
		pattern = filepath.Join(cmp.Or(os.Getenv("PI_CODING_AGENT_SESSION_DIR"), filepath.Join(piHome, "sessions")), "*", "*.jsonl")
	case "dsh":
		pattern = filepath.Join(home, ".dsh", "sessions", "*", "*", "session.v4.jsonl.zstd")
	case "zcode":
		pattern = filepath.Join(home, ".zcode", "cli", "rollout", "model-io-*.jsonl")
	default:
		return ""
	}
	files, _ := filepath.Glob(pattern)
	var session string
	for _, name := range files {
		if !updatedSince(name, since) {
			continue
		}
		if found := matchAgentTranscript(name, client, root, runID, project); found != "" {
			if session != "" && session != found {
				return ""
			}
			session = found
		}
	}
	return session
}

func updatedSince(file string, since time.Time) bool {
	info, err := os.Stat(file)
	return err == nil && info.Mode().IsRegular() && !info.ModTime().Before(since)
}

func matchAgentTranscript(file, client, root, runID, project string) string {
	f, err := os.Open(file)
	if err != nil {
		return ""
	}
	defer f.Close()
	var session string
	marker := []byte(runID + ".json")
	scanner := bufio.NewScanner(f)
	if client == "dsh" {
		decoder, err := zstd.NewReader(f, zstd.WithDecoderConcurrency(1))
		if err != nil {
			return ""
		}
		defer decoder.Close()
		scanner = bufio.NewScanner(decoder)
	} else if client == "zcode" {
		session = strings.TrimSuffix(strings.TrimPrefix(filepath.Base(file), "model-io-"), ".jsonl")
		db := filepath.Join(filepath.Dir(filepath.Dir(file)), "db", "db.sqlite")
		if !agentSessionID.MatchString(session) || !zcodeSessionInRoot(db, session, root) {
			return ""
		}
	}
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		if session != "" && !bytes.Contains(line, marker) {
			continue
		}
		var record map[string]any
		if json.Unmarshal(line, &record) != nil {
			continue
		}
		if session == "" {
			metadata := record
			if client == "codex" && record["type"] == "session_meta" {
				metadata = coreMap(record["payload"])
			}
			if usageDirInRoot(coreString(metadata["cwd"]), root) {
				session = coreString(metadata["id"])
				if client == "claude-code" {
					session = coreString(metadata["sessionId"])
				}
			}
		}
		if agentSessionID.MatchString(session) && bytes.Contains(line, marker) && agentTranscriptReceipt(record, runID, project) {
			return session
		}
	}
	return ""
}

func agentTranscriptReceipt(value any, runID, project string) bool {
	switch node := value.(type) {
	case string:
		if strings.Contains(node, runID+".json") {
			id, projectID, ok := decodeAntigravityReceipt(node)
			return ok && id == runID && projectID == project
		}
	case []any:
		for _, item := range node {
			if agentTranscriptReceipt(item, runID, project) {
				return true
			}
		}
	case map[string]any:
		if node["ok"] == true && antigravityRunID(coreString(node["runFile"])) == runID && coreMap(node["project"])["id"] == project {
			return true
		}
		for _, item := range node {
			if agentTranscriptReceipt(item, runID, project) {
				return true
			}
		}
	}
	return false
}

func (b *Backend) resumeAgent(project, itemID, runID string) (any, error) {
	if !antigravityUUID.MatchString(runID) {
		return nil, errors.New("执行记录无效")
	}
	p, err := b.desktopProject(project)
	if err != nil {
		return nil, err
	}
	target := coreFind(coreList(p["items"]), itemID)
	exec := ActiveAIExecution(target)
	if exec["runId"] != runID {
		return nil, errors.New("任务状态已变化，请刷新")
	}
	client, root := coreString(exec["client"]), coreString(p["dir"])
	agent := client
	if client == "antigravity" {
		agent = "agy"
	}
	if !coreIn(agent, "codex", "claude-code", "pi", "agy", "dsh", "zcode") {
		return nil, errors.New("此 Agent 不支持从 ReqFlow 恢复")
	}
	if info, err := os.Stat(root); err != nil || !info.IsDir() || !filepath.IsAbs(root) {
		return nil, errors.New("请关联有效的本地项目目录")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	recovery, err := localAgentSnapshot(home, client, runID, project, root, b.Workspace.DataFile())
	if err != nil {
		return nil, err
	}
	recovery.session = findAgentConversation(home, client, runID, project, root, exec)
	if recovery.session == "" {
		return nil, errors.New("未找到与此领取记录对应的会话。请确认 CLI 已保存原对话")
	}
	b.shutdownMu.Lock()
	defer b.shutdownMu.Unlock()
	if b.shuttingDown {
		return nil, errors.New("ReqFlow 正在关闭")
	}
	b.agentMu.Lock()
	defer b.agentMu.Unlock()
	for id, run := range b.agentRuns {
		run.mu.Lock()
		active := !run.done && !run.dismissed
		run.mu.Unlock()
		if run.project != project || !active || run.agent == "shell" {
			continue
		}
		if run.claimRun == runID || run.claimRun == "" && run.agent == agent && run.assignments[itemID].version == coreNum(exec["version"]) && run.assignments[itemID].batch == exec["batchId"] {
			return agentStarted(id, run), nil
		}
		if agentHasCurrentAssignments(p, run, false) {
			return nil, errors.New("此项目已有执行中的 Agent 终端")
		}
	}
	unlock, err := lockAgentRecovery(b.DataDir, client, recovery.session)
	if err != nil {
		return nil, err
	}
	// Re-read after finding the transcript and taking the session lock. A task
	// might have been released or completed by the original Agent in the meantime.
	p, err = b.desktopProject(project)
	if err != nil {
		unlock()
		return nil, err
	}
	assignments := map[string]agentAssignment{}
	var items []string
	for _, value := range coreList(p["items"]) {
		item := coreMap(value)
		claim := ActiveAIExecution(item)
		batch := ScheduledBatch(p, item)
		if claim["runId"] == runID && claim["client"] == client && coreNum(claim["version"]) == coreNum(item["version"]) && batch != nil && batch["id"] == claim["batchId"] {
			id := coreString(item["id"])
			items = append(items, id)
			assignments[id] = agentAssignment{version: coreNum(item["version"]), batch: coreString(batch["id"])}
		}
	}
	if _, exists := assignments[itemID]; !exists || p["dir"] != root {
		unlock()
		return nil, errors.New("任务状态已变化，请刷新")
	}
	prompt := fmt.Sprintf("继续处理原会话中尚未完成的 ReqFlow 需求。沿用原领取记录 %s，在 %s 按原工作流回写待验证。不要重新领取或释放这些需求。若插件的完成工具未加载此领取记录，使用同一插件的 CLI complete 命令，传入该领取记录和完成报告。", recovery.runFile, recovery.cwd)
	var pty agentPTY
	switch agent {
	case "dsh":
		pty, err = startDshChatPTY(recovery.cwd, prompt, coreString(p["name"]), recovery)
	case "zcode":
		pty, err = startZCodeTask(recovery.cwd, prompt, recovery)
	default:
		pty, err = startAgentPTY(recovery.cwd, agent, prompt, b.readAgentLaunchOptions()[agent], recovery)
	}
	if err != nil {
		unlock()
		return nil, err
	}
	id := coreUUID()
	run := &agentRun{pty: pty, project: project, items: items, assignments: assignments, agent: agent, claimRun: runID}
	if b.agentRuns == nil {
		b.agentRuns = map[string]*agentRun{}
	}
	b.agentRuns[id] = run
	drained := make(chan struct{})
	go func() { defer close(drained); run.collect() }()
	go func() { defer unlock(); b.waitAgent(run, drained) }()
	return agentStarted(id, run), nil
}
