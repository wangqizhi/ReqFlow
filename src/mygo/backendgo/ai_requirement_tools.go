package backendgo

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const aiRequirementToolName = "edit_requirement_drafts"
const aiPoolManageToolName = "manage_project_requirements"
const aiCreateTemplateToolName = "create_prompt_template"
const aiRequirementDraftLimit = 20

func validateCustomPromptTemplate(values map[string]any) (string, string, error) {
	name := strings.TrimSpace(coreString(values["name"]))
	content := strings.TrimSpace(coreString(values["content"]))
	if name == "" || content == "" || len([]rune(name)) > 80 || len([]rune(content)) > 20000 {
		return "", "", errors.New("请填写模板名称和内容，名称最多 80 字，内容最多 20000 字")
	}
	return name, content, nil
}

func aiCreateTemplateToolDefinition(anthropic bool) map[string]any {
	schema := json.RawMessage(`{"type":"object","required":["name","content"],"additionalProperties":false,"properties":{"name":{"type":"string","maxLength":80},"content":{"type":"string","maxLength":20000}}}`)
	tool := map[string]any{"name": aiCreateTemplateToolName, "description": "用户明确要求创建提示词模板时，提供模板名称与正文供用户确认。"}
	if anthropic {
		tool["input_schema"] = schema
		return tool
	}
	tool["parameters"] = schema
	return map[string]any{"type": "function", "function": tool}
}

func aiPoolManageToolDefinition(anthropic bool) map[string]any {
	schema := json.RawMessage(`{
	  "type":"object",
	  "required":["reply","operations"],
	  "additionalProperties":false,
	  "properties":{
	    "reply":{"type":"string","description":"给用户的 Markdown 说明，需注明涉及需求当前所处阶段"},
	    "operations":{"type":"array","minItems":1,"maxItems":10,"items":{
	      "type":"object","required":["action"],"additionalProperties":false,
	      "properties":{
	        "action":{"type":"string","enum":["create","update","delete","inspect"]},
	        "ref":{"type":"string","description":"update/delete/inspect 时必填，如 REQ-360、需求 ID 或标题"},
	        "title":{"type":"string"},
	        "body":{"type":"string"},
	        "type":{"type":"string","enum":["feature","improvement","bug"]},
	        "priority":{"type":"string","enum":["P0","P1","P2"]},
	        "criteria":{"type":"array","items":{"type":"string"}},
	        "reason":{"type":"string"}
	      }
	    }}
	  }
	}`)
	tool := map[string]any{
		"name":        aiPoolManageToolName,
		"description": "对当前项目的需求池执行新增、修改、删除或查询需求状态。仅处于「需求池」的需求可被修改或删除；已进入排期表、执行中、待验证或归档的需求将被锁定拒绝并提示先回退。",
	}
	if anthropic {
		tool["input_schema"] = schema
		return tool
	}
	tool["parameters"] = schema
	return map[string]any{"type": "function", "function": tool}
}

func aiRequirementToolDefinition(anthropic bool) map[string]any {
	schema := json.RawMessage(`{
	  "type":"object",
	  "required":["reply","changes"],
	  "additionalProperties":false,
	  "properties":{
	    "reply":{"type":"string","description":"给用户的 Markdown 说明"},
	    "changes":{"type":"array","minItems":1,"maxItems":20,"items":{
	      "type":"object","required":["action"],"additionalProperties":false,
	      "properties":{
	        "action":{"type":"string","enum":["create","update","list"]},
	        "id":{"type":"string","description":"update 使用 currentDrafts 中的 ID"},
	        "title":{"type":"string"},
	        "body":{"type":"string"},
	        "type":{"type":"string","enum":["feature","improvement","bug"]},
	        "priority":{"type":"string","enum":["P0","P1","P2"]}
	      }
	    }}
	  }
	}`)
	tool := map[string]any{
		"name":        aiRequirementToolName,
		"description": "查询、新增或修订当前对话中的候选需求。新增时必须填写 body 正文，type 默认为 feature，priority 默认为 P1。查询可直接读取 currentDrafts，用 list 记录查询；修改只填写目标字段，待用户提交后才进入需求池。",
	}
	if anthropic {
		tool["input_schema"] = schema
		return tool
	}
	tool["parameters"] = schema
	return map[string]any{"type": "function", "function": tool}
}

type aiRequirementToolResponse struct {
	calls           []map[string]any
	poolCalls       []map[string]any
	template        map[string]any
	allowPoolManage bool
	reasoning       []string
	invalid         bool
	rejected        bool
}

func (r *aiRequirementToolResponse) definitions(anthropic bool) []any {
	definitions := []any{aiRequirementToolDefinition(anthropic)}
	if r.allowPoolManage {
		definitions = append(definitions, aiPoolManageToolDefinition(anthropic), aiCreateTemplateToolDefinition(anthropic))
	}
	return definitions
}

func (r *aiRequirementToolResponse) addReasoning(text string) {
	if text = strings.TrimSpace(text); text != "" {
		r.reasoning = append(r.reasoning, text)
	}
}

func (r *aiRequirementToolResponse) add(name string, input any) {
	call, ok := input.(map[string]any)
	if !ok {
		r.invalid = true
		return
	}
	if name == aiRequirementToolName && len(r.calls) < aiRequirementDraftLimit {
		r.calls = append(r.calls, call)
		return
	}
	if r.allowPoolManage && name == aiPoolManageToolName && len(r.poolCalls) < aiRequirementDraftLimit {
		r.poolCalls = append(r.poolCalls, call)
		return
	}
	if r.allowPoolManage && name == aiCreateTemplateToolName && r.template == nil {
		r.template = call
		return
	}
	r.invalid = true
}

func (r *aiRequirementToolResponse) called() bool {
	return r.invalid || len(r.calls) > 0 || len(r.poolCalls) > 0 || r.template != nil
}

func normalizeAIRequirementDraft(item map[string]any) (map[string]any, error) {
	body := aiString(item["body"])
	if strings.TrimSpace(body) == "" {
		return nil, errors.New("AI 未提供有效的需求正文，请让 AI 补充正文")
	}
	for _, field := range []string{"title", "type", "priority"} {
		if _, ok := item[field].(string); !ok && item[field] != nil {
			return nil, fmt.Errorf("AI 返回的需求字段 %s 应为文本", field)
		}
	}
	kind := strings.ToLower(strings.TrimSpace(aiString(item["type"])))
	switch kind {
	case "", "功能", "新功能":
		kind = "feature"
	case "优化", "改进", "optimization", "enhancement":
		kind = "improvement"
	case "缺陷", "修复", "bugfix":
		kind = "bug"
	}
	if !coreIn(kind, "feature", "improvement", "bug") {
		return nil, errors.New("AI 返回的需求类型应为 feature、improvement 或 bug")
	}
	priority := strings.ToUpper(strings.TrimSpace(aiString(item["priority"])))
	switch priority {
	case "HIGH", "高":
		priority = "P0"
	case "", "MEDIUM", "中":
		priority = "P1"
	case "LOW", "低":
		priority = "P2"
	}
	if !coreIn(priority, "P0", "P1", "P2") {
		return nil, errors.New("AI 返回的优先级应为 P0、P1 或 P2")
	}
	criteria := []any{}
	switch value := item["criteria"].(type) {
	case nil:
	case string:
		for _, line := range strings.Split(value, "\n") {
			if line = strings.TrimSpace(line); line != "" {
				criteria = append(criteria, line)
			}
		}
	case []any:
		for _, c := range value {
			if _, ok := c.(string); !ok {
				return nil, errors.New("AI 返回的验收条件每项应为文本")
			}
		}
		criteria = value
	default:
		return nil, errors.New("AI 返回的验收条件应为文本或文本列表")
	}
	return map[string]any{"title": aiString(item["title"]), "body": body, "type": kind, "priority": priority, "criteria": criteria}, nil
}

func findProjectRequirementByRef(project map[string]any, ref string) map[string]any {
	key := strings.TrimSpace(ref)
	if key == "" || project == nil {
		return nil
	}
	items := aiArray(project["items"])
	lower := strings.ToLower(key)
	for _, raw := range items {
		item := aiMap(raw)
		if aiString(item["id"]) == key || strings.EqualFold(aiString(item["number"]), key) {
			return item
		}
	}
	for _, raw := range items {
		item := aiMap(raw)
		if strings.EqualFold(strings.TrimSpace(aiString(item["title"])), key) {
			return item
		}
	}
	var matched map[string]any
	for _, raw := range items {
		item := aiMap(raw)
		title := strings.ToLower(aiString(item["title"]))
		if title != "" && strings.Contains(title, lower) {
			if matched != nil {
				return nil
			}
			matched = item
		}
	}
	return matched
}

func aiStringSlice(value any) []string {
	list := aiArray(value)
	out := make([]string, 0, len(list))
	for _, entry := range list {
		if text, ok := entry.(string); ok {
			out = append(out, text)
		}
	}
	return out
}

func resolvePoolOperations(project map[string]any, ops []any) ([]any, []string, error) {
	if len(ops) == 0 || len(ops) > 10 {
		return nil, nil, errors.New("需求池操作数量无效，请重试")
	}
	resolved := make([]any, 0, len(ops))
	names := make([]string, 0, len(ops))
	for _, raw := range ops {
		op := aiMap(raw)
		action := aiString(op["action"])
		if !coreIn(action, "create", "update", "delete", "inspect") {
			return nil, nil, errors.New("需求池操作类型无效，请重试")
		}
		names = append(names, action)
		reason := aiLimit(strings.TrimSpace(aiString(op["reason"])), 300)
		if action == "create" {
			draft, err := normalizeAIRequirementDraft(op)
			if err != nil {
				return nil, nil, err
			}
			resolved = append(resolved, map[string]any{
				"action":     "create",
				"allowed":    true,
				"stage":      "pool",
				"stageLabel": "需求池",
				"editable":   true,
				"draft":      draft,
				"reason":     reason,
			})
			continue
		}
		ref := strings.TrimSpace(aiString(op["ref"]))
		target := findProjectRequirementByRef(project, ref)
		if target == nil {
			resolved = append(resolved, map[string]any{
				"action":      action,
				"ref":         ref,
				"found":       false,
				"allowed":     false,
				"blocked":     true,
				"blockReason": fmt.Sprintf("当前项目中未找到与「%s」匹配的需求，请核对编号或标题。", ref),
			})
			continue
		}
		stageKey, stageLabel, editable := requirementStageInfo(project, target)
		number := aiString(target["number"])
		entry := map[string]any{
			"action":     action,
			"ref":        ref,
			"found":      true,
			"targetId":   aiString(target["id"]),
			"number":     number,
			"title":      aiString(target["title"]),
			"stage":      stageKey,
			"stageLabel": stageLabel,
			"editable":   editable,
			"reason":     reason,
		}
		if action == "inspect" {
			entry["allowed"] = true
			entry["before"] = map[string]any{
				"title":    aiString(target["title"]),
				"body":     aiString(target["body"]),
				"type":     aiString(target["type"]),
				"priority": aiString(target["priority"]),
				"criteria": aiStringSlice(target["criteria"]),
			}
			resolved = append(resolved, entry)
			continue
		}
		if !editable {
			verb := "修改"
			if action == "delete" {
				verb = "删除"
			}
			entry["allowed"] = false
			entry["blocked"] = true
			entry["blockReason"] = fmt.Sprintf("%s 当前处于「%s」（已排期之后），不可通过聊天%s，请先在右侧 Flow 回退到需求池后再操作。", number, stageLabel, verb)
			resolved = append(resolved, entry)
			continue
		}
		before := map[string]any{
			"title":    aiString(target["title"]),
			"body":     aiString(target["body"]),
			"type":     aiString(target["type"]),
			"priority": aiString(target["priority"]),
			"criteria": aiStringSlice(target["criteria"]),
		}
		entry["before"] = before
		if action == "delete" {
			entry["allowed"] = true
			resolved = append(resolved, entry)
			continue
		}
		// update
		merged := map[string]any{
			"title":    aiString(target["title"]),
			"body":     aiString(target["body"]),
			"type":     aiString(target["type"]),
			"priority": aiString(target["priority"]),
			"criteria": aiArray(target["criteria"]),
		}
		for _, field := range []string{"title", "body", "type", "priority", "criteria"} {
			if value, ok := op[field]; ok && value != nil {
				merged[field] = value
			}
		}
		draft, err := normalizeAIRequirementDraft(merged)
		if err != nil {
			return nil, nil, err
		}
		entry["allowed"] = true
		entry["draft"] = draft
		resolved = append(resolved, entry)
	}
	return resolved, names, nil
}

func (r *aiRequirementToolResponse) result(text string, drafts []any) (map[string]any, error) {
	return r.resultWithProject(text, drafts, nil)
}

func (r *aiRequirementToolResponse) resultWithProject(text string, drafts []any, project map[string]any) (map[string]any, error) {
	if r.invalid {
		return nil, errors.New("AI 返回的候选需求工具调用无效，请重试")
	}
	replies := []string{}
	if text = strings.TrimSpace(text); text != "" {
		replies = append(replies, text)
	}
	var changes []any
	var poolActions []any
	var template map[string]string
	traces := make([]map[string]any, 0, len(r.calls)+len(r.poolCalls))
	if r.template != nil {
		name, content, err := validateCustomPromptTemplate(r.template)
		if err != nil {
			return nil, err
		}
		template = map[string]string{"name": name, "content": content}
		traces = append(traces, map[string]any{"name": aiCreateTemplateToolName, "operations": []string{"create"}})
	}
	for _, call := range r.calls {
		reply := strings.TrimSpace(aiString(call["reply"]))
		batch := aiArray(call["changes"])
		if len(batch) == 0 || len(changes)+len(batch) > aiRequirementDraftLimit {
			return nil, errors.New("AI 返回的候选需求变更数量无效，请重试")
		}
		if reply != "" && reply != text {
			replies = append(replies, reply)
		}
		changes = append(changes, batch...)
		operations := make([]string, 0, len(batch))
		for _, operation := range batch {
			operations = append(operations, aiString(aiMap(operation)["action"]))
		}
		traces = append(traces, map[string]any{"name": aiRequirementToolName, "operations": operations})
	}
	for _, call := range r.poolCalls {
		reply := strings.TrimSpace(aiString(call["reply"]))
		batch := aiArray(call["operations"])
		resolved, operations, err := resolvePoolOperations(project, batch)
		if err != nil {
			return nil, err
		}
		if reply != "" && reply != text {
			replies = append(replies, reply)
		}
		poolActions = append(poolActions, resolved...)
		traces = append(traces, map[string]any{"name": aiPoolManageToolName, "operations": operations})
	}
	var items []any
	if len(changes) > 0 {
		var err error
		items, err = applyAIRequirementChanges(drafts, changes)
		if err != nil {
			return nil, err
		}
	}
	if len(replies) == 0 {
		if template != nil {
			replies = append(replies, "已拟好提示词模板，请确认保存。")
		} else if len(poolActions) > 0 {
			replies = append(replies, "已解析本轮需求池调整请求。")
		} else {
			replies = append(replies, "已更新本轮候选需求。")
		}
	}
	out := map[string]any{"reply": strings.Join(replies, "\n\n"), "toolCalls": traces}
	if len(changes) > 0 {
		out["items"] = items
	} else {
		out["items"] = nil
	}
	if len(poolActions) > 0 {
		out["poolActions"] = poolActions
	}
	if template != nil {
		out["promptTemplate"] = template
	}
	return out, nil
}

func applyAIRequirementChanges(drafts, changes []any) ([]any, error) {
	items := make([]any, 0, len(drafts))
	items = append(items, drafts...)
	indexes := make(map[string]int, len(drafts))
	for i, draft := range drafts {
		if id := aiString(aiMap(draft)["id"]); id != "" {
			indexes[id] = i
		}
	}
	for _, value := range changes {
		change := aiMap(value)
		action, id := aiString(change["action"]), aiString(change["id"])
		index, exists := indexes[id]
		switch action {
		case "list":
			continue
		case "create", "update":
			fields := []string{"title", "body", "type", "priority", "criteria"}
			input := aiSubset(change, fields...)
			if action == "update" {
				if !exists {
					return nil, errors.New("AI 引用的候选需求不存在，请重试")
				}
				input = aiSubset(aiMap(items[index]), fields...)
				for _, field := range fields {
					if value, ok := change[field]; ok && value != nil {
						input[field] = value
					}
				}
			}
			if !coreHas(input, "criteria") {
				input["criteria"] = []any{}
			}
			draft, err := normalizeAIRequirementDraft(input)
			if err != nil {
				return nil, err
			}
			if action == "create" {
				items = append(items, draft)
			} else {
				draft["id"] = id
				items[index] = draft
			}
		default:
			return nil, errors.New("AI 返回的候选需求操作无效，请重试")
		}
	}
	raw, err := json.Marshal(items)
	if err != nil || len(items) > len(drafts)+aiRequirementDraftLimit || len(raw) > 200000 {
		return nil, errors.New("候选需求内容过多，请缩短说明后重试")
	}
	return items, nil
}
