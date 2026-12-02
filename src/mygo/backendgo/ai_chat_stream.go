package backendgo

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"regexp"
	"slices"
	"strings"
)

var chatProgressID = regexp.MustCompile(`^[a-f0-9-]{36}$`)

type chatProgress struct {
	Phase     string
	Text      string
	Reasoning string
	Reply     string
	StartedAt int64
}

type chatStreamBlock struct {
	value map[string]any
	text  strings.Builder
}

// Normalize both providers' events to their non-streaming response shape so
// tool parsing, model detection and token accounting share the same path.
func readAIChatStream(body io.Reader, anthropic bool, progress func(string, string)) (map[string]any, error) {
	return readAIChatStreamWithSnapshot(body, anthropic, progress, nil)
}

func readAIChatStreamWithSnapshot(body io.Reader, anthropic bool, progress func(string, string), snapshot func(reasoning, reply string)) (map[string]any, error) {
	const limit = 8 * 1024 * 1024
	const snapshotLimit = 120000
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 4096), limit+1)
	var size int
	var event, answer, reasoning strings.Builder
	var recent []rune
	blocks := map[int]*chatStreamBlock{}
	usage, result := map[string]any{}, map[string]any{}
	finished := false
	phase := "response"
	emitSnapshot := func() {
		if snapshot == nil {
			return
		}
		rText := reasoning.String()
		if len(rText) > snapshotLimit {
			rText = rText[len(rText)-snapshotLimit:]
		}
		aText := answer.String()
		if len(aText) > snapshotLimit {
			aText = aText[len(aText)-snapshotLimit:]
		}
		snapshot(rText, aText)
	}
	show := func(next, text string) {
		if progress == nil || (phase == next && text == "") {
			return
		}
		if phase != next {
			recent = recent[:0]
		}
		phase = next
		recent = append(recent, []rune(text)...)
		if len(recent) > 240 {
			recent = append(recent[:0], recent[len(recent)-240:]...)
		}
		progress(phase, string(recent))
	}
	consume := func(raw string) error {
		if raw == "[DONE]" {
			finished = true
			return nil
		}
		var data map[string]any
		if json.Unmarshal([]byte(raw), &data) != nil || data == nil {
			return errors.New("AI 返回的流式响应格式无效")
		}
		if data["error"] != nil || data["type"] == "error" {
			return errors.New("AI 生成中断，请重试")
		}
		maps.Copy(usage, aiMap(data["usage"]))
		if model := aiString(data["model"]); model != "" {
			result["model"] = model
		}
		if anthropic {
			index := int(aiNumber(data["index"]))
			switch data["type"] {
			case "message_start":
				message := aiMap(data["message"])
				result["model"] = message["model"]
				maps.Copy(usage, aiMap(message["usage"]))
			case "content_block_start":
				if value := aiMap(data["content_block"]); value != nil {
					blocks[index] = &chatStreamBlock{value: value}
					if value["type"] == "tool_use" {
						show("tools", "")
					}
				}
			case "content_block_delta":
				if block := blocks[index]; block != nil {
					delta := aiMap(data["delta"])
					switch delta["type"] {
					case "text_delta":
						text := aiString(delta["text"])
						block.text.WriteString(text)
						if text != "" {
							answer.WriteString(text)
							emitSnapshot()
						}
						show("reply", "")
					case "thinking_delta":
						text := aiString(delta["thinking"])
						block.text.WriteString(text)
						if text != "" {
							reasoning.WriteString(text)
							emitSnapshot()
							show("reasoning", text)
						}
					case "input_json_delta":
						block.text.WriteString(aiString(delta["partial_json"]))
					}
				}
			case "message_stop":
				finished = true
			}
			return nil
		}
		for _, raw := range aiArray(data["choices"]) {
			choice := aiMap(raw)
			if aiNumber(choice["index"]) != 0 {
				continue
			}
			finished = finished || aiString(choice["finish_reason"]) != ""
			delta := aiMap(choice["delta"])
			thought := aiString(delta["reasoning_content"])
			if thought == "" {
				thought = aiString(delta["reasoning"])
			}
			if thought != "" {
				reasoning.WriteString(thought)
				emitSnapshot()
				show("reasoning", thought)
			}
			if text := aiString(delta["content"]); text != "" {
				answer.WriteString(text)
				emitSnapshot()
				show("reply", "")
			}
			for _, raw := range aiArray(delta["tool_calls"]) {
				call := aiMap(raw)
				index := int(aiNumber(call["index"]))
				block := blocks[index]
				if block == nil {
					block = &chatStreamBlock{value: map[string]any{"name": ""}}
					blocks[index] = block
				}
				function := aiMap(call["function"])
				block.value["name"] = aiString(block.value["name"]) + aiString(function["name"])
				block.text.WriteString(aiString(function["arguments"]))
				show("tools", "")
			}
		}
		return nil
	}
	for scanner.Scan() {
		line := scanner.Text()
		size += len(line) + 1
		if size > limit {
			return nil, errors.New("AI 响应过大")
		}
		if line == "" && event.Len() > 0 {
			if err := consume(event.String()); err != nil {
				return nil, err
			}
			event.Reset()
		} else if data, ok := strings.CutPrefix(line, "data:"); ok {
			if event.Len() > 0 {
				event.WriteByte('\n')
			}
			event.WriteString(strings.TrimPrefix(data, " "))
		}
	}
	if scanner.Err() != nil {
		return nil, errors.New("读取 AI 流式响应失败")
	}
	if event.Len() > 0 {
		if err := consume(event.String()); err != nil {
			return nil, err
		}
	}
	if !finished {
		return nil, errors.New("AI 流式响应未完成，请重试")
	}
	result["usage"] = usage
	parts := []any{}
	for _, index := range slices.Sorted(maps.Keys(blocks)) {
		block := blocks[index]
		if !anthropic {
			block.value["arguments"] = block.text.String()
			parts = append(parts, map[string]any{"function": block.value})
			continue
		}
		switch block.value["type"] {
		case "text":
			block.value["text"] = aiString(block.value["text"]) + block.text.String()
		case "thinking":
			block.value["thinking"] = aiString(block.value["thinking"]) + block.text.String()
		case "tool_use":
			if block.text.Len() > 0 {
				var input any
				if json.Unmarshal([]byte(block.text.String()), &input) != nil {
					return nil, errors.New("AI 流式工具参数未完整返回")
				}
				block.value["input"] = input
			}
		}
		parts = append(parts, block.value)
	}
	if anthropic {
		result["content"] = parts
	} else {
		message := map[string]any{"content": answer.String(), "reasoning_content": reasoning.String(), "tool_calls": parts}
		result["choices"] = []any{map[string]any{"message": message}}
	}
	return result, nil
}
