package backendgo

import (
	"cmp"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

type agentPTY interface {
	io.ReadWriteCloser
	Resize(int, int) error
	Wait(context.Context) (uint32, error)
}

// agentTerminalLabel 是终端会话里展示的 Agent 名称；新增交互 Agent 时同步登记。
func agentTerminalLabel(agent string) string {
	if agent == "codex" {
		return "Codex"
	}
	if agent == "zcode" {
		return "ZCode"
	}
	if agent == "pi" {
		return "Pi"
	}
	if agent == "claude-code" {
		return "Claude Code"
	}
	if agent == "dsh" {
		return "DeepSeek Harness"
	}
	if agent == "agy" {
		return "Antigravity (agy)"
	}
	return agent
}

func agentMatchesExecutionClient(agent, client string) bool {
	return agent == client || (agent == "agy" && client == "antigravity")
}

const agentOutputLimit = 2 * 1024 * 1024
const agentOutputSlack = 64 * 1024
const finishedAgentOutputBudget = 32 * 1024 * 1024

// ConPTY redraws use absolute cursor positions. Replay each span at its original size.
type agentGrid struct {
	offset     int64
	cols, rows int
}

func (r *agentRun) recordGrid(cols, rows int) {
	n := len(r.grids)
	if n > 0 && r.grids[n-1].offset == r.total {
		r.grids = r.grids[:n-1]
	}
	r.grids = append(r.grids, agentGrid{r.total, cols, rows})
	for len(r.grids) > 512 || (len(r.grids) > 1 && r.grids[1].offset <= r.total-agentOutputLimit) {
		r.grids = r.grids[1:]
	}
}

func (r *agentRun) gridSpan(offset, end int64) (agentGrid, int64) {
	grid := agentGrid{0, 100, 24}
	for i := len(r.grids) - 1; i >= 0; i-- {
		if r.grids[i].offset <= offset {
			grid = r.grids[i]
			break
		}
		end = min(end, r.grids[i].offset)
	}
	return grid, end
}

type agentRun struct {
	grids        []agentGrid
	mu           sync.Mutex
	control      sync.Mutex
	pty          agentPTY
	project      string
	items        []string
	assignments  map[string]agentAssignment // Protected by Backend.agentMu, like items.
	agent        string
	claimRun     string // A resumed terminal must retain the original claim if it exits again.
	output       []byte
	total        int64
	lastWrite    int64 // 最近一次 PTY 输出的 Unix 毫秒；total 为 0 时无效
	done         bool
	dismissed    bool
	windowAnchor bool
	closeOnce    sync.Once
}

type agentAssignment struct {
	version int64
	batch   string
}

func (r *agentRun) close() { r.closeOnce.Do(func() { _ = r.pty.Close() }) }
func (r *agentRun) idleMilliseconds(now int64) int64 {
	if r.total <= 0 || r.lastWrite <= 0 {
		return 0
	}
	idle := now - r.lastWrite
	if idle < 0 {
		return 0
	}
	return idle
}

// Keep a small amount of slack to amortize compaction. Readers see at most
// agentOutputLimit bytes, with offsets measured against all output produced.
func (r *agentRun) appendOutput(data []byte) {
	r.total += int64(len(data))
	if r.dismissed {
		return
	}
	if len(data) >= agentOutputLimit {
		r.output = append(r.output[:0], data[len(data)-agentOutputLimit:]...)
		return
	}
	if len(r.output)+len(data) > agentOutputLimit+agentOutputSlack {
		keep := agentOutputLimit - len(data)
		copy(r.output, r.output[len(r.output)-keep:])
		r.output = r.output[:keep]
	}
	if needed := len(r.output) + len(data); cap(r.output) < needed {
		capacity := min(max(needed, 2*cap(r.output)), agentOutputLimit+agentOutputSlack)
		output := make([]byte, len(r.output), capacity)
		copy(output, r.output)
		r.output = output
	}
	r.output = append(r.output, data...)
}

func (r *agentRun) collect() {
	buffer := make([]byte, 8192)
	for {
		n, err := r.pty.Read(buffer)
		if n > 0 {
			r.mu.Lock()
			r.appendOutput(buffer[:n])
			r.lastWrite = time.Now().UnixMilli()
			r.mu.Unlock()
		}
		if err != nil {
			return
		}
	}
}

// One interactive session receives a combined prompt for all selected requirements.
func (b *Backend) desktopAgent(channel string, args []any) (any, error) {
	if channel == "agent:resume" {
		return b.resumeAgent(desktopText(args, 0), desktopText(args, 1), desktopText(args, 2))
	}
	if channel == "agent:shell:start" {
		project := desktopText(args, 0)
		p, err := b.desktopProject(project)
		if err != nil {
			return nil, err
		}
		root := coreString(p["dir"])
		info, err := os.Stat(root)
		if err != nil || !info.IsDir() || !filepath.IsAbs(root) {
			return nil, errors.New("请关联有效的本地项目目录")
		}
		pty, err := startShellPTY(root)
		if err != nil {
			return nil, err
		}
		id := coreUUID()
		run := &agentRun{pty: pty, project: project, agent: "shell"}
		b.agentMu.Lock()
		if b.agentRuns == nil {
			b.agentRuns = map[string]*agentRun{}
		}
		b.agentRuns[id] = run
		b.agentMu.Unlock()
		drained := make(chan struct{})
		go func() { defer close(drained); run.collect() }()
		go b.waitAgent(run, drained)
		return desktopOK(map[string]any{"runId": id}), nil
	}
	if channel == "agent:start" {
		project, agent := desktopText(args, 0), desktopText(args, 1)
		ids := desktopList(desktopArg(args, 2))
		if agent != "codex" && agent != "pi" && agent != "zcode" && agent != "claude-code" && agent != "dsh" && agent != "agy" {
			return nil, errors.New("目前支持指派给 Codex、Pi、ZCode、Claude Code、DeepSeek Harness 或 Antigravity (agy)")
		}
		if len(ids) == 0 {
			return nil, errors.New("请至少选择一条需求")
		}
		settings, err := desktopReadJSON(filepath.Join(b.DataDir, "local-agents.json"), map[string]any{})
		if err != nil {
			return nil, err
		}
		enabled := agent == "codex"
		for _, value := range desktopList(settings) {
			if value == agent {
				enabled = true
			}
		}
		if !enabled {
			return nil, errors.New("请先在 Local Agent 配置中开启 " + agentTerminalLabel(agent))
		}
		// 模型与思考等级按 Local Agent 中的设置传入，仅 Codex 与 Antigravity (agy) 支持。
		launch := b.readAgentLaunchOptions()
		p, err := b.desktopProject(project)
		if err != nil {
			return nil, err
		}
		root := coreString(p["dir"])
		info, err := os.Stat(root)
		if err != nil || !info.IsDir() || !filepath.IsAbs(root) {
			return nil, errors.New("请关联有效的本地项目目录")
		}
		items := []any{}
		itemIDs := []string{}
		labels := []string{}
		assignments := map[string]agentAssignment{}
		for _, value := range ids {
			id := coreString(value)
			item := coreFind(coreList(p["items"]), value)
			if slices.Contains(itemIDs, id) || item == nil || coreExecutor(item) != "ai" || ActiveAIExecution(item) != nil || coreTruthy(item["archived"]) || !coreIn(coreString(item["status"]), "ready", "in_progress") {
				return nil, errors.New("需求不可指派，请刷新排期状态")
			}
			batch := ScheduledBatch(p, item)
			if batch == nil {
				return nil, errors.New("需求不可指派，请刷新排期状态")
			}
			items = append(items, item)
			itemIDs = append(itemIDs, id)
			assignments[id] = agentAssignment{version: coreNum(item["version"]), batch: coreString(batch["id"])}
			labels = append(labels, coreString(item["number"])+"（需求 ID："+id+"）")
		}
		b.agentMu.Lock()
		defer b.agentMu.Unlock()
		if b.agentRuns == nil {
			b.agentRuns = map[string]*agentRun{}
		}
		workspace, err := b.Workspace.Get()
		if err != nil {
			return nil, err
		}
		prompt := renderCorePrompt(coreString(coreMap(workspace["state"])["corePromptTemplate"]), p, items, labels)
		for id, r := range b.agentRuns {
			r.mu.Lock()
			done := r.done || r.dismissed
			r.mu.Unlock()
			if r.project == project && !done && r.agent != "shell" {
				if dshAssignmentsFinished(p, r.items) {
					continue
				}
				// A reverted or rescheduled requirement also ends its assignment, even
				// when its version has not changed. Keep terminals available for verification.
				if !agentHasCurrentAssignments(p, r, false) {
					if !agentHasCurrentAssignments(p, r, true) {
						go r.close()
					}
					continue
				}
				if r.agent == agent && len(r.items) == len(itemIDs) && func() bool {
					for _, id := range itemIDs {
						if r.assignments[id] != assignments[id] {
							return false
						}
					}
					return true
				}() {
					return agentStarted(id, r), nil
				}
				if agent == "dsh" && r.agent == agent && dshAssignmentsFinished(p, r.items) {
					if err := queueDshPrompt(r, prompt); err != nil {
						return nil, err
					}
					for _, itemID := range itemIDs {
						if !slices.Contains(r.items, itemID) {
							r.items = append(r.items, itemID)
						}
						if r.assignments == nil {
							r.assignments = map[string]agentAssignment{}
						}
						r.assignments[itemID] = assignments[itemID]
					}
					return agentStarted(id, r), nil
				}
				return nil, errors.New("此项目已有 " + agentTerminalLabel(r.agent) + " 会话，请先完成或停止当前会话")
			}
		}
		var pty agentPTY
		if agent == "zcode" {
			pty, err = startZCodeTask(root, prompt)
		} else if agent == "dsh" {
			pty, err = startDshChatPTY(root, prompt, coreString(p["name"]))
		} else {
			pty, err = startAgentPTY(root, agent, prompt, launch[agent])
		}
		if err != nil {
			return nil, err
		}
		id := coreUUID()
		r := &agentRun{pty: pty, project: project, items: itemIDs, assignments: assignments, agent: agent}
		b.agentRuns[id] = r
		drained := make(chan struct{})
		go func() { defer close(drained); r.collect() }()
		go b.waitAgent(r, drained)
		return agentStarted(id, r), nil
	}
	b.agentMu.Lock()
	id := desktopText(args, 0)
	r := b.agentRuns[id]
	b.agentMu.Unlock()
	if r == nil {
		if channel == "agent:status" || channel == "agent:terminal:status" || channel == "agent:dismiss" {
			return desktopOK(map[string]any{"closed": true, "done": true}), nil
		}
		return nil, errors.New("终端会话不存在")
	}
	if channel == "agent:read" {
		r.mu.Lock()
		defer r.mu.Unlock()
		offset := desktopInt(desktopArg(args, 1))
		output := r.output[max(0, len(r.output)-agentOutputLimit):]
		base := r.total - int64(len(output))
		truncated := offset < base
		if offset < base || offset > r.total {
			offset = base
		}
		end := r.total
		var grid agentGrid
		if size := desktopInt(desktopArg(args, 2)); size > 0 {
			end = offset + min(end-offset, size, agentOutputSlack)
			grid, end = r.gridSpan(offset, end)
		}
		return desktopOK(map[string]any{"cols": grid.cols, "rows": grid.rows, "more": end < r.total, "data": base64.StdEncoding.EncodeToString(output[offset-base : end-base]), "offset": end, "done": r.done && end == r.total, "truncated": truncated, "idleMs": r.idleMilliseconds(time.Now().UnixMilli())}), nil
	}
	// 指派的交互终端与发布终端共用窗口机制：最大化后在独立窗口继续同一个会话。
	if channel == "agent:terminal:status" {
		r.mu.Lock()
		closed := r.dismissed
		r.mu.Unlock()
		_, detached, err := b.terminalWindowID(id)
		return desktopOK(map[string]any{"detached": detached, "closed": closed, "peers": b.currentTerminalPeers(id)}), err
	}
	if channel == "agent:terminal:open" || channel == "agent:terminal:close" {
		id := desktopText(args, 0)
		windowID, _, err := b.terminalWindowID(id)
		if err != nil {
			return nil, err
		}
		if channel == "agent:terminal:close" {
			_, err := desktopNative(b, "terminal.close", windowID)
			return desktopOK(nil), err
		}
		name := r.project
		if p, err := b.desktopProject(r.project); err == nil {
			name = coreString(p["name"])
		}
		query := "&agent=" + url.QueryEscape(r.agent) + "&project=" + url.QueryEscape(name)
		if windowID == id {
			r.mu.Lock()
			if r.dismissed {
				r.mu.Unlock()
				return nil, errors.New("终端会话已关闭")
			}
			r.windowAnchor = true
			r.mu.Unlock()
		}
		_, err = desktopNative(b, "terminal.open", windowID, name+" · "+agentTerminalLabel(r.agent), query)
		if err != nil && windowID == id {
			b.AgentTerminalWindowClosed(id)
		}
		return desktopOK(nil), err
	}
	if channel == "agent:status" {
		r.mu.Lock()
		defer r.mu.Unlock()
		return desktopOK(map[string]any{"done": r.done, "closed": r.dismissed, "idleMs": r.idleMilliseconds(time.Now().UnixMilli())}), nil
	}
	if channel == "agent:dismiss" {
		b.agentMu.Lock()
		r.mu.Lock()
		r.dismissed = true
		r.output = nil
		if r.done && !r.windowAnchor {
			delete(b.agentRuns, id)
		}
		done := r.done
		r.mu.Unlock()
		b.agentMu.Unlock()
		if !done {
			go r.close()
		}
		return desktopOK(nil), nil
	}
	if channel == "agent:stop" {
		go r.close()
		return desktopOK(nil), nil
	}
	r.control.Lock()
	defer r.control.Unlock()
	r.mu.Lock()
	done := r.done || r.dismissed
	r.mu.Unlock()
	if done {
		return nil, errors.New(agentTerminalLabel(r.agent) + " 会话已结束")
	}
	switch channel {
	case "agent:write":
		if r.agent == "zcode" {
			return nil, errors.New("ZCode 为任务日志模式，不支持继续输入")
		}
		input := desktopText(args, 1)
		if len(input) > 64*1024 {
			return nil, errors.New("终端输入过长")
		}
		_, err := r.pty.Write([]byte(input))
		return desktopOK(nil), err
	case "agent:resize":
		cols, rows := int(desktopInt(desktopArg(args, 1))), int(desktopInt(desktopArg(args, 2)))
		if cols < 2 || cols > 500 || rows < 2 || rows > 200 {
			return nil, errors.New("终端尺寸无效")
		}
		if err := r.pty.Resize(cols, rows); err != nil {
			return nil, err
		}
		r.mu.Lock()
		r.recordGrid(cols, rows)
		r.mu.Unlock()
		return desktopOK(nil), nil
	}
	return nil, errors.New("未知终端操作")
}

// Wait for the CLI to stop before releasing, including a claim made just before
// exit. Mark done only after cleanup so the UI cannot offer reassignment early.
func (b *Backend) waitAgent(r *agentRun, drained <-chan struct{}) {
	code, err := r.pty.Wait(context.Background())
	r.close()
	<-drained
	message := fmt.Sprintf("\r\n[%s 已退出，退出码 %d]\r\n", agentTerminalLabel(r.agent), code)
	if err != nil {
		message = fmt.Sprintf("\r\n[%s 会话结束：%v]\r\n", agentTerminalLabel(r.agent), err)
	}
	if r.claimRun != "" {
		message += "[原领取记录已保留，未完成的任务可在执行中页面恢复或释放]\r\n"
	} else {
		count, releaseErr := b.releaseAgentExecutions(r)
		if releaseErr != nil {
			message += fmt.Sprintf("[释放任务失败：%v；请在执行中页面释放剩余任务]\r\n", releaseErr)
		} else if count > 0 {
			message += fmt.Sprintf("[已释放 %d 条任务，可在排期表重新指派]\r\n", count)
		}
	}
	b.agentMu.Lock()
	defer b.agentMu.Unlock()
	r.mu.Lock()
	r.appendOutput([]byte(message))
	r.done = true
	r.lastWrite = time.Now().UnixMilli()
	remove := r.dismissed && !r.windowAnchor
	r.mu.Unlock()
	if remove {
		for id, run := range b.agentRuns {
			if run == r {
				delete(b.agentRuns, id)
				break
			}
		}
	}
	b.trimFinishedAgentOutput()
}

// An agent-hosted window may still display the publish tab after its CLI
// closes. Keep the session's routing information until the window closes.
func (b *Backend) AgentTerminalWindowClosed(id string) {
	b.agentMu.Lock()
	defer b.agentMu.Unlock()
	if r := b.agentRuns[id]; r != nil {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.windowAnchor = false
		if r.dismissed && r.done {
			delete(b.agentRuns, id)
		}
	}
}

// Caller holds agentMu. Keep metadata for older tabs while releasing their
// output buffers once completed sessions exceed the shared replay budget.
func (b *Backend) trimFinishedAgentOutput() {
	type savedOutput struct {
		run       *agentRun
		size      int
		writtenAt int64
	}
	var finished []savedOutput
	total := 0
	for _, r := range b.agentRuns {
		r.mu.Lock()
		if r.done && len(r.output) != 0 {
			total += cap(r.output)
			finished = append(finished, savedOutput{r, cap(r.output), r.lastWrite})
		}
		r.mu.Unlock()
	}
	if total <= finishedAgentOutputBudget {
		return
	}
	slices.SortFunc(finished, func(a, b savedOutput) int { return cmp.Compare(a.writtenAt, b.writtenAt) })
	for _, saved := range finished {
		saved.run.mu.Lock()
		saved.run.output = nil
		saved.run.mu.Unlock()
		total -= saved.size
		if total <= finishedAgentOutputBudget {
			break
		}
	}
}

// BeginShutdown fences both terminal cleanup and late renderer release requests
// before MyGO starts tearing down terminal windows and child processes.
func (b *Backend) BeginShutdown() {
	b.shutdownMu.Lock()
	defer b.shutdownMu.Unlock()
	b.shuttingDown = true
}

func (b *Backend) releaseAgentExecutions(r *agentRun) (int, error) {
	b.shutdownMu.Lock()
	defer b.shutdownMu.Unlock()
	if b.shuttingDown {
		return 0, nil
	}
	b.agentMu.Lock()
	assignments := make(map[string]agentAssignment, len(r.assignments))
	for id, assignment := range r.assignments {
		assignments[id] = assignment
	}
	b.agentMu.Unlock()
	p, err := b.desktopProject(r.project) // Read fresh storage, including external plugin claims.
	if err != nil {
		return 0, err
	}
	count := 0
	var failures []error
	for id, assignment := range assignments {
		item := coreFind(coreList(p["items"]), id)
		if item == nil {
			continue
		}
		execution := ActiveAIExecution(item)
		if execution == nil || !agentMatchesExecutionClient(r.agent, coreString(execution["client"])) || coreNum(execution["version"]) != assignment.version || coreString(execution["batchId"]) != assignment.batch {
			continue
		}
		runID := coreString(execution["runId"])
		_, err := b.Workspace.Mutate(map[string]any{"op": "executionRelease", "project": r.project, "id": id, "run": runID, "note": agentTerminalLabel(r.agent) + " 终端会话已结束，任务返回排期表"}, nil)
		if err != nil {
			// Completion or a new owner between the read and mutation is harmless.
			current, readErr := b.desktopProject(r.project)
			if readErr == nil {
				latest := coreFind(coreList(current["items"]), id)
				if latest == nil || ActiveAIExecution(latest) == nil || ActiveAIExecution(latest)["runId"] != runID {
					continue
				}
			}
			failures = append(failures, fmt.Errorf("%s: %w", id, err))
			continue
		}
		count++
	}
	return count, errors.Join(failures...)
}

func dshAssignmentsFinished(project map[string]any, ids []string) bool {
	for _, id := range ids {
		item := coreFind(coreList(project["items"]), id)
		if item != nil && !coreTruthy(item["archived"]) && !coreIn(coreString(item["status"]), "pending_verification", "archived") {
			return false
		}
	}
	return true
}

func agentStarted(id string, run *agentRun) map[string]any {
	assignments := make(map[string]any, len(run.assignments))
	for itemID, assignment := range run.assignments {
		assignments[itemID] = map[string]any{"version": assignment.version, "batchId": assignment.batch}
	}
	return desktopOK(map[string]any{"runId": id, "agent": run.agent, "items": run.items, "assignments": assignments, "preserveClaim": run.claimRun != ""})
}

func agentHasCurrentAssignments(project map[string]any, run *agentRun, includeVerification bool) bool {
	for id, assignment := range run.assignments {
		item := coreFind(coreList(project["items"]), id)
		if item == nil || coreTruthy(item["archived"]) || coreNum(item["version"]) != assignment.version {
			continue
		}
		if includeVerification && item["status"] == "pending_verification" {
			return true
		}
		if coreIn(coreString(item["status"]), "ready", "in_progress") && coreExecutor(item) == "ai" && ScheduledBatch(project, item)["id"] == assignment.batch {
			return true
		}
	}
	return false
}

// Send only a short control line through ConPTY; a full multiline prompt can
// exceed the console line limit or be split into separate chat turns.
func queueDshPrompt(run *agentRun, prompt string) error {
	file, err := os.CreateTemp("", "reqflow-dsh-task-*.txt")
	if err != nil {
		return err
	}
	name := file.Name()
	_, err = file.WriteString(prompt)
	closeErr := file.Close()
	if err == nil {
		err = closeErr
	}
	if err == nil {
		run.control.Lock()
		_, err = run.pty.Write([]byte("/reqflow-task-file " + name + "\r"))
		run.control.Unlock()
	}
	if err != nil {
		_ = os.Remove(name)
	}
	return err
}

// Only this process's live task terminals need their owning desktop to stay open.
func (b *Backend) HasRunningAgentTasks() bool {
	workspace, err := b.Workspace.Get()
	projects := coreList(coreMap(workspace["state"])["projects"])
	b.agentMu.Lock()
	defer b.agentMu.Unlock()
	for _, r := range b.agentRuns {
		r.mu.Lock()
		active := !r.done && r.agent != "shell"
		r.mu.Unlock()
		if !active {
			continue
		}
		if err != nil {
			return true
		}
		p := coreFind(projects, r.project)
		for _, id := range r.items {
			i := coreFind(coreList(p["items"]), id)
			if i != nil && coreIn(coreString(i["status"]), "ready", "in_progress") && !coreTruthy(i["archived"]) {
				return true
			}
		}
	}
	return false
}

const DefaultCorePromptTemplate = `使用 ReqFlow Agent 执行当前项目需求。仅领取并执行以下 {{requirement_count}} 条需求：{{requirement_ids}}，其他需求不属于本轮。完成后通过 ReqFlow Agent 回写待验证，保留人工验收。

` + DefaultProjectPromptTemplate

func renderCorePrompt(template string, p map[string]any, items []any, labels []string) string {
	if strings.TrimSpace(template) == "" {
		template = DefaultCorePromptTemplate
	}
	// One pass: placeholder-like text in user input must remain literal.
	return buildPromptTemplate(template, p, items, []string{"{{requirement_count}}", fmt.Sprint(len(items)), "{{requirement_ids}}", strings.Join(labels, "、"), "{{project_prompt}}", buildPromptTemplate(DefaultProjectPromptTemplate, p, items, nil)}) + memoryPromptSuffix()
}
