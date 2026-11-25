package piagent

import (
	"arcssh/internal/model"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
)

type wire struct {
	Type, Command, ToolCallID, ToolName string
	Success, IsError, Aborted           bool
	Args, Result                        json.RawMessage
	Message                             *struct{ Role string }
	Usage                               struct{ Input, Output int }
	AssistantMessageEvent               struct {
		Type, Delta, Content string
		ContentIndex         int
	}
	Data struct {
		Disposition string
		Models      []struct {
			ID, Name, Provider string
			ThinkingLevels     []string
			Reasoning          bool
			ThinkingLevelMap   map[string]json.RawMessage
		}
	}
}

type contentBlock struct {
	kind  string
	value strings.Builder
}
type messageBlocks struct {
	prefix string
	blocks map[int]*contentBlock
}

func modelLevels(reasoning bool, mapped map[string]json.RawMessage) []string {
	if !reasoning {
		return []string{"off"}
	}
	out := []string{}
	for _, level := range []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"} {
		v, found := mapped[level]
		if string(v) == "null" || !found && (level == "xhigh" || level == "max") {
			continue
		}
		out = append(out, level)
	}
	return out
}
func (r *Runtime) event(id string, w wire, message *messageBlocks) error {
	e := model.PiRunEvent{RunID: id, Type: w.Type, InputTokens: w.Usage.Input, OutputTokens: w.Usage.Output}
	switch w.Type {
	case "message_start", "agent_end":
		r.mu.Lock()
		message.prefix = r.runs[id].view.Text
		r.mu.Unlock()
		clear(message.blocks)
		return nil
	case "turn_start", "turn_end":
	case "message_update":
		if w.Message != nil && w.Message.Role != "assistant" {
			return nil
		}
		update := w.AssistantMessageEvent
		e.Type = update.Type
		block := message.blocks[update.ContentIndex]
		if block == nil {
			block = &contentBlock{}
			message.blocks[update.ContentIndex] = block
		}
		switch e.Type {
		case "thinking_delta", "text_delta":
			e.Text = update.Delta
			block.kind = e.Type
			block.value.WriteString(e.Text)
		case "text_end", "thinking_end":
			e.Type = strings.TrimSuffix(e.Type, "_end") + "_delta"
			before := block.value.String()
			block.kind = e.Type
			block.value.Reset()
			block.value.WriteString(update.Content)
			if strings.HasPrefix(update.Content, before) {
				e.Text = strings.TrimPrefix(update.Content, before)
				if e.Text == "" {
					return nil
				}
			} else {
				if e.Type == "text_delta" {
					r.mu.Lock()
					v := r.runs[id]
					v.text.Reset()
					v.text.WriteString(message.prefix)
					for _, i := range slices.Sorted(maps.Keys(message.blocks)) {
						if b := message.blocks[i]; b.kind == "text_delta" {
							v.text.WriteString(b.value.String())
						}
					}
					v.view.Text = v.text.String()
					r.mu.Unlock()
				}
				return nil
			}
		case "error":
			return errors.New("Pi assistant reported an error")
		default:
			return nil
		}
	case "tool_execution_start":
		e.Type = "tool_call_start"
		e.ToolCallID = w.ToolCallID
		e.ToolName = w.ToolName
		e.ArgsJSON = string(w.Args)
	case "tool_execution_end":
		e.Type = "tool_call_end"
		e.ToolCallID = w.ToolCallID
		e.ToolName = w.ToolName
		e.ResultText = string(w.Result)
		e.IsError = w.IsError
	default:
		return nil
	}
	if e.Type == "text_delta" {
		r.mu.Lock()
		v := r.runs[id]
		v.text.WriteString(e.Text)
		v.view.Text = v.text.String()
		r.mu.Unlock()
	}
	r.emit("pi:event", e)
	return nil
}
