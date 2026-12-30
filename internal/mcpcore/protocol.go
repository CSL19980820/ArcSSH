package mcpcore

import (
	"arcssh/internal/version"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"slices"
)

type object = map[string]any

func failure(id json.RawMessage, code int, msg string) object {
	return object{"jsonrpc": "2.0", "id": id, "error": object{"code": code, "message": msg}}
}

func (e *Engine) Handle(ctx context.Context, c Caller, raw []byte) any {
	raw = bytes.TrimSpace(raw)
	if !json.Valid(raw) {
		return failure(nil, -32700, "Parse error")
	}
	if raw[0] == '[' {
		var batch []json.RawMessage
		json.Unmarshal(raw, &batch)
		if len(batch) == 0 {
			return failure(nil, -32600, "Empty batch")
		}
		var out []any
		for _, r := range batch {
			if v := e.one(ctx, c, r); v != nil {
				out = append(out, v)
			}
		}
		if len(out) == 0 {
			return nil
		}
		return out
	}
	return e.one(ctx, c, raw)
}

func negotiateProtocolVersion(requested string) string {
	switch requested {
	case "2025-11-25", "2025-06-18":
		return requested
	default:
		return "2025-03-26"
	}
}

func toolSchema(name string) object {
	props := object{}
	required := []string{}
	desc := name
	hostProps := func() {
		props["hostId"] = object{"type": "string", "description": "Saved ArcSSH host ID (optional if hostName is provided)"}
		props["hostName"] = object{"type": "string", "description": "Saved ArcSSH host name or address (case-insensitive)"}
	}
	switch name {
	case "arcssh_list_hosts":
		hostProps()
		desc = "List saved SSH hosts permitted by MCP access policy (without secrets)"
	case "arcssh_list_services":
		hostProps()
		desc = "List mounted services and configured ports/URLs permitted by MCP access policy"
	case "arcssh_host_status":
		hostProps()
		desc = "Probe live CPU, memory, disk, network and latency on a saved SSH host"
	case "arcssh_discover_services":
		hostProps()
		desc = "Discover listening services, ports, working directories and logs on a saved host"
	case "arcssh_sftp_list":
		hostProps()
		props["path"] = object{"type": "string", "description": "Clean absolute remote directory path"}
		props["showHidden"] = object{"type": "boolean", "description": "Include dotfiles when true"}
		required = []string{"path"}
		desc = "List remote directory entries over SFTP"
	case "arcssh_sftp_read":
		hostProps()
		props["path"] = object{"type": "string", "description": "Clean absolute remote UTF-8 text file path (subject to configured edit size limit)"}
		required = []string{"path"}
		desc = "Read a UTF-8 text file over SFTP"
	case "arcssh_sftp_tail":
		hostProps()
		props["path"] = object{"type": "string", "description": "Clean absolute remote log/text file path"}
		props["lines"] = object{"type": "integer", "minimum": 1, "maximum": 1000, "description": "Number of trailing lines to return (default 100, max 1000)"}
		props["offsetBytes"] = object{"type": "integer", "minimum": 0, "description": "Optional byte offset for ranged read instead of tail"}
		props["maxBytes"] = object{"type": "integer", "minimum": 1, "maximum": 262144, "description": "Maximum bytes to read when using offsetBytes (default 65536, max 262144)"}
		required = []string{"path"}
		desc = "Read trailing lines or a bounded byte range of a large remote log file over SFTP (read-only)"
	case "arcssh_sftp_write":
		hostProps()
		props["path"] = object{"type": "string", "description": "Clean absolute remote target file path"}
		props["content"] = object{"type": "string", "description": "UTF-8 file content to write atomically (subject to configured edit size limit)"}
		required = []string{"path", "content"}
		desc = "Write a UTF-8 text file atomically over SFTP (requires write; system paths require high-risk approval)"
	case "arcssh_sftp_relay":
		props["srcHostId"] = object{"type": "string", "description": "Source saved ArcSSH host ID"}
		props["srcHostName"] = object{"type": "string", "description": "Source saved ArcSSH host name"}
		props["srcPath"] = object{"type": "string", "description": "Clean absolute source file or directory path"}
		props["dstHostId"] = object{"type": "string", "description": "Destination saved ArcSSH host ID"}
		props["dstHostName"] = object{"type": "string", "description": "Destination saved ArcSSH host name"}
		props["dstPath"] = object{"type": "string", "description": "Clean absolute destination path (must not already exist)"}
		props["timeoutSec"] = object{"type": "integer", "minimum": 1, "maximum": 300}
		required = []string{"srcPath", "dstPath"}
		desc = "Stream files or directories directly from source host to destination host via SFTP"
	case "arcssh_exec_readonly":
		hostProps()
		props["command"] = object{"type": "string", "description": "Safe read-only diagnostic shell command; safe read-only filter pipes (| grep, | awk, | head, | tail, | sort, | uniq, | wc) are allowed to keep output compact, while redirections, command substitutions and mutating commands are rejected"}
		props["timeoutSec"] = object{"type": "integer", "minimum": 1, "maximum": 120}
		required = []string{"command"}
		desc = "Execute a statically verified read-only diagnostic command on a saved host"
	case "arcssh_exec":
		hostProps()
		props["command"] = object{"type": "string", "description": "Shell command to run on the host"}
		props["timeoutSec"] = object{"type": "integer", "minimum": 1, "maximum": 120}
		required = []string{"command"}
		desc = "Execute a shell command on a saved host. Explain its effect first. ArcSSH asks the user in the client or desktop to approve high-risk commands, optionally for equivalent service actions in this session. Never retry a declined or cancelled operation."
	case "arcssh_exec_start":
		hostProps()
		props["command"] = object{"type": "string", "description": "Long-running shell command to start asynchronously (builds, scans, log tailing)"}
		props["timeoutSec"] = object{"type": "integer", "minimum": 1, "maximum": 1800, "description": "Optional max lifetime in seconds (default 600, max 1800)"}
		required = []string{"command"}
		desc = "Start a long-running command and return a jobId. Explain its effect first. The same approval rules as arcssh_exec apply. Do not retry after refusal."
	case "arcssh_exec_poll":
		props["jobId"] = object{"type": "string", "description": "Async job ID returned by arcssh_exec_start"}
		props["offsetBytes"] = object{"type": "integer", "minimum": 0, "description": "Byte offset to resume incremental output from (reuse returned nextOffset)"}
		props["maxBytes"] = object{"type": "integer", "minimum": 1, "maximum": 262144, "description": "Maximum bytes to return per poll (default 65536, max 262144)"}
		required = []string{"jobId"}
		desc = "Poll incremental output and completion status of an async job started by arcssh_exec_start"
	case "arcssh_exec_stop":
		props["jobId"] = object{"type": "string", "description": "Async job ID to stop"}
		required = []string{"jobId"}
		desc = "Cancel and clean up a running async job started by arcssh_exec_start"
	case "arcssh_exec_batch_readonly":
		props["hostIds"] = object{"type": "array", "items": object{"type": "string"}, "description": "Target saved host IDs (total 2-20 hosts combined with hostNames)"}
		props["hostNames"] = object{"type": "array", "items": object{"type": "string"}, "description": "Target saved host names or addresses (total 2-20 hosts combined with hostIds)"}
		props["command"] = object{"type": "string", "description": "Statically verified read-only diagnostic command executed concurrently across target hosts (safe read-only filter pipes such as | grep, | awk, | head, | tail, | sort, | uniq, | wc are allowed to keep output compact)"}
		props["timeoutSec"] = object{"type": "integer", "minimum": 1, "maximum": 120}
		props["maxConcurrency"] = object{"type": "integer", "minimum": 1, "maximum": 8, "description": "Max concurrent hosts (default 6, max 8)"}
		required = []string{"command"}
		desc = "Run a verified read-only diagnostic command concurrently across 2-20 authorized hosts with atomic ACL pre-check"
	case "arcssh_open_terminal":
		hostProps()
		props["remoteDir"] = object{"type": "string", "description": "Optional absolute directory to open/cd into in desktop terminal"}
		desc = "Open an interactive SSH terminal tab for the target host in the running ArcSSH desktop app"
	case "arcssh_ask_user":
		props["title"] = object{"type": "string", "description": "Optional concise dialog/card title"}
		props["questions"] = object{
			"type":        "array",
			"minItems":    1,
			"maxItems":    6,
			"description": "1 to 6 structured clarifying questions for the user",
			"items": object{
				"type": "object",
				"properties": object{
					"id":          object{"type": "string", "description": "Stable question ID"},
					"header":      object{"type": "string", "description": "Optional short step label"},
					"question":    object{"type": "string", "description": "Clear question text for the user"},
					"multiSelect": object{"type": "boolean", "description": "Allow multiple selections when true"},
					"allowCustom": object{"type": "boolean", "description": "Allow free-text custom answer (default true)"},
					"options": object{
						"type":     "array",
						"minItems": 1,
						"maxItems": 12,
						"items": object{
							"type": "object",
							"properties": object{
								"label":       object{"type": "string"},
								"description": object{"type": "string"},
							},
							"required": []string{"label"},
						},
					},
				},
				"required": []string{"question", "options"},
			},
		}
		props["question"] = object{"type": "string", "description": "Shorthand single question text (when omitting questions array)"}
		props["options"] = object{"type": "array", "description": "Shorthand options array for single question"}
		props["multiSelect"] = object{"type": "boolean", "description": "Shorthand multiSelect flag for single question"}
		props["allowCustom"] = object{"type": "boolean", "description": "Shorthand allowCustom flag for single question"}
		desc = "Display an interactive multiple-choice / free-text question card in the ArcSSH desktop UI whenever asking the user questions, offering choices, or clarifying target hosts/actions (always prefer this over plain-text numbered lists or built-in ask_question)"
	}
	return object{
		"name":        name,
		"description": desc,
		"inputSchema": object{
			"type":                 "object",
			"properties":           props,
			"required":             required,
			"additionalProperties": false,
		},
	}
}

func (e *Engine) one(ctx context.Context, c Caller, raw []byte) any {
	var req struct {
		JSONRPC, Method string
		ID, Params      json.RawMessage
	}
	if json.Unmarshal(raw, &req) != nil || req.JSONRPC != "2.0" || req.Method == "" {
		return failure(nil, -32600, "Invalid request")
	}
	if req.ID == nil {
		return nil
	}
	if len(req.ID) == 0 || (req.ID[0] != '"' && (req.ID[0] < '0' || req.ID[0] > '9') && req.ID[0] != '-') {
		return failure(nil, -32600, "Invalid id")
	}
	var result any
	switch req.Method {
	case "initialize":
		var initParams struct {
			ProtocolVersion string `json:"protocolVersion"`
			ClientInfo      struct {
				Name    string `json:"name"`
				Version string `json:"version"`
			} `json:"clientInfo"`
		}
		_ = json.Unmarshal(req.Params, &initParams)
		if initParams.ClientInfo.Name != "" {
			e.rememberClient(c.Source, initParams.ClientInfo.Name, initParams.ClientInfo.Version)
		}
		result = object{
			"protocolVersion": negotiateProtocolVersion(initParams.ProtocolVersion),
			"serverInfo":      object{"name": "arcssh", "version": version.Version},
			"capabilities":    object{"tools": object{}, "resources": object{}},
		}
	case "ping":
		result = object{}
	case "tools/list":
		tools := []object{}
		p := e.Policy.Get()
		for _, name := range Tools {
			if v, set := p.EnabledTools[name]; set && !v {
				continue
			}
			tools = append(tools, toolSchema(name))
		}
		result = object{"tools": tools}
	case "resources/list":
		result = object{"resources": []object{
			{"uri": "arcssh://hosts", "name": "Hosts", "mimeType": "application/json"},
			{"uri": "arcssh://services", "name": "Mounted services", "mimeType": "application/json"},
		}}
	case "resources/templates/list":
		result = object{"resourceTemplates": []object{}}
	case "tools/call", "resources/read":
		var params struct {
			Name, URI string
			Arguments json.RawMessage
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return failure(req.ID, -32602, "Invalid params")
		}
		tool := params.Name
		if req.Method == "resources/read" {
			switch params.URI {
			case "arcssh://hosts":
				tool = "arcssh_list_hosts"
			case "arcssh://services":
				tool = "arcssh_list_services"
			default:
				return failure(req.ID, -32002, "Unknown resource")
			}
			params.Arguments = nil
		}
		if !slices.Contains(Tools, tool) {
			return failure(req.ID, -32602, "Unknown tool")
		}
		if c.ClientName == "" {
			c.ClientName, c.ClientVersion = e.lastClient(c.Source)
		}
		if c.Form != nil {
			form := *c.Form
			form.parent = string(req.ID)
			c.Form = &form
		}
		v, err := e.Call(ctx, c, tool, params.Arguments)
		body, marshalErr := json.Marshal(v)
		if marshalErr != nil {
			return failure(req.ID, -32603, "Result encoding failed")
		}
		if req.Method == "resources/read" {
			if err != nil {
				return failure(req.ID, -32001, err.Error())
			}
			result = object{"contents": []object{{"uri": params.URI, "mimeType": "application/json", "text": string(body)}}}
		} else {
			text := string(body)
			if err != nil {
				text = err.Error()
			}
			result = object{"content": []object{{"type": "text", "text": text}}, "isError": err != nil}
		}
	default:
		return failure(req.ID, -32601, fmt.Sprintf("Unknown method %q", req.Method))
	}
	return object{"jsonrpc": "2.0", "id": req.ID, "result": result}
}
