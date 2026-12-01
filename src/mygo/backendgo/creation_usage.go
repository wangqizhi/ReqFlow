package backendgo

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const creationUsageLookback = 2 * time.Minute

type creationUsageSample struct {
	before, at time.Time
}

func cliCreationUsage(args map[string]any) (map[string]any, []any, error) {
	client, session := coreString(args["usage-client"]), coreString(args["session"])
	if client != "" && !coreIn(client, "codex", "claude-code", "zcode", "pi", "dsh", "antigravity") {
		return nil, nil, errors.New("不支持的 --usage-client")
	}
	if session == "" && client != "" {
		session = os.Getenv(usageSessionEnv[client])
	}
	if value, ok := args["usage"]; ok {
		var raw any
		if json.Unmarshal([]byte(coreString(value)), &raw) != nil {
			return nil, nil, errors.New("--usage 必须是 JSON 数组")
		}
		rows, err := validateTokenUsage(raw)
		if client == "" {
			client = "cli"
		}
		return map[string]any{"client": client}, rows, err
	}
	if client == "" || session == "" && client != "antigravity" {
		return nil, nil, nil
	}
	cwd := coreString(args["usage-cwd"])
	if cwd == "" {
		cwd, _ = os.Getwd()
	}
	if !filepath.IsAbs(cwd) {
		return nil, nil, errors.New("--usage-cwd 需要绝对路径")
	}
	before := time.Now().UTC()
	meta := map[string]any{"client": client, "sessionId": session, "cwd": cwd, "requestedAt": before.Format(time.RFC3339Nano)}
	rows, sampleAt := readCreationUsage(meta)
	if !sampleAt.IsZero() {
		meta["sampleAt"] = sampleAt.Format(time.RFC3339Nano)
	}
	return meta, rows, nil
}

func readCreationUsage(meta map[string]any) ([]any, time.Time) {
	client, session := coreString(meta["client"]), coreString(meta["sessionId"])
	before := usageStamp(meta["requestedAt"])
	if session == "" || before.IsZero() || client == "antigravity" {
		return nil, time.Time{}
	}
	sample := creationUsageSample{before: before}
	rows := taskUsage(client, coreString(meta["cwd"]), session, before.Add(-creationUsageLookback).Format(time.RFC3339Nano), &sample)
	if len(rows) == 0 {
		return nil, time.Time{}
	}
	return rows, sample.at
}

func creationStatsKey(id string) string { return "create:" + id }

type createdUsageItem struct {
	id, project string
	event, meta map[string]any
}

func addCreationStatsUsage(home string, state map[string]any, reports map[string][]any) {
	var items []createdUsageItem
	agyItems := map[string]createdUsageItem{}
	for _, p := range coreList(state["projects"]) {
		project := coreMap(p)
		for _, v := range coreList(project["items"]) {
			item := coreMap(v)
			for _, h := range coreList(item["history"]) {
				event := coreMap(h)
				meta := coreMap(event["creationUsage"])
				if event["event"] != "创建" || len(meta) == 0 {
					continue
				}
				created := createdUsageItem{coreString(item["id"]), coreString(project["id"]), event, meta}
				items = append(items, created)
				if meta["client"] == "antigravity" && len(coreList(event["usage"])) == 0 {
					agyItems[created.id] = created
				}
			}
		}
	}
	if len(items) == 0 {
		return
	}
	agy := antigravityCreationSamples(home, agyItems)
	executionWindows := statsUsageWindows(state, reports)
	seen := map[string]bool{}
	sort.Slice(items, func(i, j int) bool {
		a, b := usageStamp(items[i].event["time"]), usageStamp(items[j].event["time"])
		if a.Equal(b) {
			return items[i].id < items[j].id
		}
		return a.Before(b)
	})
	for _, item := range items {
		client := coreString(item.meta["client"])
		rows, at := coreList(item.event["usage"]), usageStamp(item.meta["sampleAt"])
		if len(rows) == 0 {
			if client == "antigravity" {
				rows, at = agy[item.id].rows, agy[item.id].at
			} else {
				rows, at = readCreationUsage(item.meta)
			}
		}
		if len(rows) == 0 {
			continue
		}
		if !at.IsZero() {
			session := coreString(coreMap(rows[0])["sessionId"])
			key := client + "\x00" + session + "\x00" + at.UTC().Format(time.RFC3339Nano)
			if seen[key] || usageInWindow(executionWindows[client], item.project, session, at) {
				continue
			}
			seen[key] = true
			rows = append([]any(nil), rows...)
			for index, row := range rows {
				copy := coreMap(coreClone(row))
				copy["sampleAt"] = at.UTC().Format(time.RFC3339Nano)
				rows[index] = copy
			}
		}
		reports[creationStatsKey(item.id)] = rows
	}
}

type recoveredCreationUsage struct {
	rows []any
	at   time.Time
}

func antigravityCreationSamples(home string, items map[string]createdUsageItem) map[string]recoveredCreationUsage {
	result := map[string]recoveredCreationUsage{}
	if home == "" || len(items) == 0 {
		return result
	}
	var earliest time.Time
	for _, item := range items {
		if at := usageStamp(item.event["time"]); earliest.IsZero() || at.Before(earliest) {
			earliest = at
		}
	}
	sessions, ambiguous := map[string]string{}, map[string]bool{}
	store := func(id, session string, groups *usageGroups, at time.Time) {
		if ambiguous[id] {
			return
		}
		if previous := sessions[id]; previous != "" && previous != session {
			delete(result, id)
			ambiguous[id] = true
			return
		}
		sessions[id] = session
		if rows, err := validateTokenUsage(groups.result()); err == nil && len(rows) > 0 && result[id].at.IsZero() {
			result[id] = recoveredCreationUsage{rows, at}
		}
	}
	// Prefer the database used by the local Antigravity usage totals, so the
	// sample timestamp used to exclude the duplicate is identical.
	roots := antigravityRoots(home)
	for _, root := range roots {
		for _, file := range usageFiles(filepath.Join(root, "conversations"), time.Time{}, func(name string) bool {
			return strings.HasSuffix(name, ".db")
		}) {
			session := strings.TrimSuffix(filepath.Base(file), ".db")
			if !antigravityUUID.MatchString(session) {
				continue
			}
			receipts := antigravityDatabaseCreationReceipts(file, items)
			if len(receipts) == 0 {
				continue
			}
			byItem := map[string]*usageGroups{}
			for id, stamp := range receipts {
				byItem[id] = newUsageGroups("antigravity-session", session, &creationUsageSample{before: stamp})
			}
			readAntigravityStatsDB(file, session, map[string]bool{}, func(_, _, _ string, step localUsageStep) {
				for id, groups := range byItem {
					if !step.at.Before(receipts[id].Add(-creationUsageLookback)) {
						groups.addStep(step)
					}
				}
			})
			for id, groups := range byItem {
				store(id, session, groups, groups.sample.at)
			}
		}
	}
	for _, root := range roots {
		for _, file := range usageFiles(filepath.Join(root, "brain"), earliest, func(name string) bool {
			return name == "transcript_full.jsonl" || name == "transcript.jsonl"
		}) {
			session := filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(file))))
			if !antigravityUUID.MatchString(session) {
				continue
			}
			log := readAntigravityTranscript(file, session, nil, items)
			for id, stamp := range log.creations {
				sample := creationUsageSample{before: stamp}
				groups := newUsageGroups("antigravity-session", session, &sample)
				for _, step := range log.steps {
					if !step.time.Before(stamp.Add(-creationUsageLookback)) {
						groups.addStep(localUsageStep{at: step.time, model: step.model, input: step.input + step.cached, cached: step.cached, output: step.output})
					}
				}
				store(id, session, groups, sample.at)
			}
		}
	}
	return result
}

func antigravityDatabaseCreationReceipts(file string, items map[string]createdUsageItem) map[string]time.Time {
	result := map[string]time.Time{}
	db, err := openUsageDB(file)
	if err != nil {
		return result
	}
	defer db.Close()
	rows, err := db.Query("SELECT step_payload, metadata FROM steps WHERE instr(step_payload, CAST('usageReceipt' AS BLOB)) > 0")
	if err != nil {
		return result
	}
	defer rows.Close()
	for rows.Next() {
		var payload, metadata []byte
		if rows.Scan(&payload, &metadata) != nil {
			continue
		}
		id := antigravityCreationReceipt(string(payload), items)
		if id == "" {
			continue
		}
		fields := antigravityFields(metadata)
		request := usageStamp(items[id].meta["requestedAt"])
		for _, key := range []uint64{1, 8} {
			if receipt := antigravityProtoTime(firstProto(fields[key]).data); !request.IsZero() && !receipt.Before(request.Truncate(time.Second)) && receipt.Sub(request) <= time.Minute {
				result[id] = request
				break
			}
		}
	}
	return result
}

func antigravityCreationReceipt(content string, items map[string]createdUsageItem) string {
	if !strings.Contains(content, `"usageReceipt"`) {
		return ""
	}
	for offset := strings.IndexByte(content, '{'); offset >= 0; {
		var receipt struct {
			OK           bool                `json:"ok"`
			UsageReceipt string              `json:"usageReceipt"`
			Project      struct{ ID string } `json:"project"`
		}
		if json.NewDecoder(strings.NewReader(content[offset:])).Decode(&receipt) == nil && receipt.OK {
			if item, exists := items[receipt.UsageReceipt]; exists && receipt.Project.ID == item.project {
				return item.id
			}
		}
		next := strings.IndexByte(content[offset+1:], '{')
		if next < 0 {
			break
		}
		offset += next + 1
	}
	return ""
}
