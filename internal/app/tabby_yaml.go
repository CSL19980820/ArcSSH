package app

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
)

const tabbyMaxYAMLDepth = 64

type tabbyYAMLKind int

const (
	tabbyYAMLNull tabbyYAMLKind = iota
	tabbyYAMLScalar
	tabbyYAMLMap
	tabbyYAMLSeq
)

type tabbyYAMLNode struct {
	Kind   tabbyYAMLKind
	Value  string
	Quoted bool
	IsNull bool
	Map    map[string]*tabbyYAMLNode
	Seq    []*tabbyYAMLNode
}

type yamlLine struct {
	indent int
	text   string
}

func parseTabbyYAML(text string) (*tabbyYAMLNode, error) {
	trimmed := strings.TrimSpace(strings.TrimPrefix(text, "\uFEFF"))
	if trimmed == "" {
		return nil, errors.New("Tabby YAML 内容为空")
	}
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		var raw any
		if err := json.Unmarshal([]byte(trimmed), &raw); err == nil {
			return jsonValueToTabbyNode(raw), nil
		}
	}

	rawLines := strings.Split(strings.ReplaceAll(strings.ReplaceAll(trimmed, "\r\n", "\n"), "\r", "\n"), "\n")
	lines := make([]yamlLine, 0, len(rawLines))
	for _, raw := range rawLines {
		cleaned := stripYAMLComment(raw)
		if strings.TrimSpace(cleaned) == "" {
			continue
		}
		trimmedLeft := strings.TrimLeft(cleaned, " ")
		if trimmedLeft == "---" || trimmedLeft == "..." {
			continue
		}
		if strings.HasPrefix(cleaned, "\t") || strings.Contains(cleaned[:len(cleaned)-len(trimmedLeft)], "\t") {
			return nil, errors.New("Tabby YAML 格式错误：不支持 Tab 缩进")
		}
		indent := len(cleaned) - len(trimmedLeft)
		lines = append(lines, yamlLine{
			indent: indent,
			text:   strings.TrimRight(trimmedLeft, " "),
		})
	}
	if len(lines) == 0 {
		return nil, errors.New("Tabby YAML 不包含有效配置内容")
	}
	node, _, err := parseYAMLBlock(lines, 0, lines[0].indent, 0)
	if err != nil {
		return nil, err
	}
	return node, nil
}

func jsonValueToTabbyNode(v any) *tabbyYAMLNode {
	switch x := v.(type) {
	case nil:
		return &tabbyYAMLNode{Kind: tabbyYAMLNull, IsNull: true}
	case string:
		return &tabbyYAMLNode{Kind: tabbyYAMLScalar, Value: x, Quoted: true}
	case bool:
		return &tabbyYAMLNode{Kind: tabbyYAMLScalar, Value: strconv.FormatBool(x)}
	case float64:
		return &tabbyYAMLNode{Kind: tabbyYAMLScalar, Value: strconv.FormatFloat(x, 'f', -1, 64)}
	case []any:
		out := &tabbyYAMLNode{Kind: tabbyYAMLSeq, Seq: make([]*tabbyYAMLNode, 0, len(x))}
		for _, item := range x {
			out.Seq = append(out.Seq, jsonValueToTabbyNode(item))
		}
		return out
	case map[string]any:
		out := &tabbyYAMLNode{Kind: tabbyYAMLMap, Map: make(map[string]*tabbyYAMLNode, len(x))}
		for k, val := range x {
			out.Map[k] = jsonValueToTabbyNode(val)
		}
		return out
	default:
		return &tabbyYAMLNode{Kind: tabbyYAMLNull, IsNull: true}
	}
}

func parseYAMLBlock(lines []yamlLine, idx int, minIndent int, depth int) (*tabbyYAMLNode, int, error) {
	if depth > tabbyMaxYAMLDepth {
		return nil, idx, errors.New("Tabby YAML 嵌套层数超出限制")
	}
	if idx >= len(lines) {
		return &tabbyYAMLNode{Kind: tabbyYAMLNull, IsNull: true}, idx, nil
	}
	if isYAMLSeqLine(lines[idx].text) {
		return parseYAMLSeq(lines, idx, lines[idx].indent, depth)
	}
	if _, _, ok := splitYAMLKeyValue(lines[idx].text); ok {
		return parseYAMLMap(lines, idx, lines[idx].indent, depth)
	}
	node, err := parseYAMLScalarOrFlow(lines[idx].text)
	return node, idx + 1, err
}

func parseYAMLMap(lines []yamlLine, idx int, mapIndent int, depth int) (*tabbyYAMLNode, int, error) {
	if depth > tabbyMaxYAMLDepth {
		return nil, idx, errors.New("Tabby YAML 嵌套层数超出限制")
	}
	out := &tabbyYAMLNode{Kind: tabbyYAMLMap, Map: make(map[string]*tabbyYAMLNode)}
	for idx < len(lines) {
		line := lines[idx]
		if line.indent < mapIndent {
			break
		}
		if line.indent > mapIndent {
			// Skip stray deeper lines instead of panicking on unsupported blocks.
			idx++
			continue
		}
		if isYAMLSeqLine(line.text) {
			break
		}
		k, rest, ok := splitYAMLKeyValue(line.text)
		if !ok {
			return nil, idx, errors.New("Tabby YAML 映射语法错误")
		}
		idx++
		if rest != "" {
			if rest == "|" || rest == "|-" || rest == ">" || rest == ">-" {
				scalar, nextIdx := consumeYAMLMultilineScalar(lines, idx, mapIndent, rest)
				out.Map[k] = &tabbyYAMLNode{Kind: tabbyYAMLScalar, Value: scalar, Quoted: true}
				idx = nextIdx
				continue
			}
			val, err := parseYAMLScalarOrFlow(rest)
			if err != nil {
				return nil, idx, err
			}
			out.Map[k] = val
			continue
		}
		if idx >= len(lines) || lines[idx].indent < mapIndent || (lines[idx].indent == mapIndent && !isYAMLSeqLine(lines[idx].text)) {
			out.Map[k] = &tabbyYAMLNode{Kind: tabbyYAMLNull, IsNull: true}
			continue
		}
		child, nextIdx, err := parseYAMLBlock(lines, idx, lines[idx].indent, depth+1)
		if err != nil {
			return nil, idx, err
		}
		out.Map[k] = child
		idx = nextIdx
	}
	return out, idx, nil
}

func parseYAMLSeq(lines []yamlLine, idx int, seqIndent int, depth int) (*tabbyYAMLNode, int, error) {
	if depth > tabbyMaxYAMLDepth {
		return nil, idx, errors.New("Tabby YAML 嵌套层数超出限制")
	}
	out := &tabbyYAMLNode{Kind: tabbyYAMLSeq}
	for idx < len(lines) {
		line := lines[idx]
		if line.indent < seqIndent || (line.indent == seqIndent && !isYAMLSeqLine(line.text)) {
			break
		}
		if line.indent > seqIndent {
			idx++
			continue
		}
		afterDash := strings.TrimSpace(strings.TrimPrefix(line.text, "-"))
		itemIndent := line.indent + 2
		idx++
		if afterDash == "" {
			if idx < len(lines) && lines[idx].indent > line.indent {
				child, nextIdx, err := parseYAMLBlock(lines, idx, lines[idx].indent, depth+1)
				if err != nil {
					return nil, idx, err
				}
				out.Seq = append(out.Seq, child)
				idx = nextIdx
			} else {
				out.Seq = append(out.Seq, &tabbyYAMLNode{Kind: tabbyYAMLNull, IsNull: true})
			}
			continue
		}
		if isYAMLSeqLine(afterDash) {
			synthetic := append([]yamlLine{{indent: itemIndent, text: afterDash}}, lines[idx:]...)
			child, consumed, err := parseYAMLSeq(synthetic, 0, itemIndent, depth+1)
			if err != nil {
				return nil, idx, err
			}
			out.Seq = append(out.Seq, child)
			idx += consumed - 1
			continue
		}
		if _, _, ok := splitYAMLKeyValue(afterDash); ok {
			// "- key: val" starts a mapping item; sibling keys sit at lines[idx].indent when nested.
			if idx < len(lines) && lines[idx].indent > line.indent {
				mapIndent := lines[idx].indent
				firstLine := yamlLine{indent: mapIndent, text: afterDash}
				synthetic := append([]yamlLine{firstLine}, lines[idx:]...)
				child, consumed, err := parseYAMLMap(synthetic, 0, mapIndent, depth+1)
				if err != nil {
					return nil, idx, err
				}
				out.Seq = append(out.Seq, child)
				idx += consumed - 1
			} else {
				synthetic := []yamlLine{{indent: itemIndent, text: afterDash}}
				child, _, err := parseYAMLMap(synthetic, 0, itemIndent, depth+1)
				if err != nil {
					return nil, idx, err
				}
				out.Seq = append(out.Seq, child)
			}
			continue
		}
		val, err := parseYAMLScalarOrFlow(afterDash)
		if err != nil {
			return nil, idx, err
		}
		out.Seq = append(out.Seq, val)
	}
	return out, idx, nil
}

func consumeYAMLMultilineScalar(lines []yamlLine, idx int, parentIndent int, style string) (string, int) {
	if idx >= len(lines) || lines[idx].indent <= parentIndent {
		return "", idx
	}
	baseIndent := lines[idx].indent
	var parts []string
	for idx < len(lines) && lines[idx].indent >= baseIndent {
		pad := ""
		if lines[idx].indent > baseIndent {
			pad = strings.Repeat(" ", lines[idx].indent-baseIndent)
		}
		parts = append(parts, pad+lines[idx].text)
		idx++
	}
	sep := "\n"
	if strings.HasPrefix(style, ">") {
		sep = " "
	}
	return strings.Join(parts, sep), idx
}

func isYAMLSeqLine(text string) bool {
	return text == "-" || strings.HasPrefix(text, "- ")
}

func splitYAMLKeyValue(text string) (key, val string, ok bool) {
	inSingle := false
	inDouble := false
	escaped := false
	colonIdx := -1
	for i := 0; i < len(text); i++ {
		ch := text[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble && ch == '\\' {
			escaped = true
			continue
		}
		if ch == '\'' && !inDouble {
			inSingle = !inSingle
			continue
		}
		if ch == '"' && !inSingle {
			inDouble = !inDouble
			continue
		}
		if !inSingle && !inDouble && ch == ':' {
			if i+1 == len(text) || text[i+1] == ' ' || text[i+1] == '\t' {
				colonIdx = i
				break
			}
		}
	}
	if colonIdx <= 0 {
		return "", "", false
	}
	rawKey := strings.TrimSpace(text[:colonIdx])
	k, _, _ := unquoteYAMLScalar(rawKey)
	if k == "" {
		return "", "", false
	}
	rest := ""
	if colonIdx+1 < len(text) {
		rest = strings.TrimSpace(text[colonIdx+1:])
	}
	return k, rest, true
}

func stripYAMLComment(raw string) string {
	inSingle := false
	inDouble := false
	escaped := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble && ch == '\\' {
			escaped = true
			continue
		}
		if ch == '\'' && !inDouble {
			inSingle = !inSingle
			continue
		}
		if ch == '"' && !inSingle {
			inDouble = !inDouble
			continue
		}
		if !inSingle && !inDouble && ch == '#' {
			if i == 0 || raw[i-1] == ' ' || raw[i-1] == '\t' {
				return raw[:i]
			}
		}
	}
	return raw
}

func parseYAMLScalarOrFlow(text string) (*tabbyYAMLNode, error) {
	s := strings.TrimSpace(text)
	if s == "" {
		return &tabbyYAMLNode{Kind: tabbyYAMLNull, IsNull: true}, nil
	}
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
		items := splitYAMLFlowItems(s[1 : len(s)-1])
		node := &tabbyYAMLNode{Kind: tabbyYAMLSeq, Seq: make([]*tabbyYAMLNode, 0, len(items))}
		for _, item := range items {
			child, err := parseYAMLScalarOrFlow(item)
			if err != nil {
				return nil, err
			}
			node.Seq = append(node.Seq, child)
		}
		return node, nil
	}
	if strings.HasPrefix(s, "{") && strings.HasSuffix(s, "}") {
		items := splitYAMLFlowItems(s[1 : len(s)-1])
		node := &tabbyYAMLNode{Kind: tabbyYAMLMap, Map: make(map[string]*tabbyYAMLNode, len(items))}
		for _, item := range items {
			k, rest, ok := splitYAMLKeyValue(item)
			if !ok {
				continue
			}
			child, err := parseYAMLScalarOrFlow(rest)
			if err != nil {
				return nil, err
			}
			node.Map[k] = child
		}
		return node, nil
	}
	val, quoted, isNull := unquoteYAMLScalar(s)
	if isNull {
		return &tabbyYAMLNode{Kind: tabbyYAMLNull, IsNull: true}, nil
	}
	return &tabbyYAMLNode{Kind: tabbyYAMLScalar, Value: val, Quoted: quoted}, nil
}

func splitYAMLFlowItems(inner string) []string {
	inner = strings.TrimSpace(inner)
	if inner == "" {
		return nil
	}
	var out []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	escaped := false
	depth := 0
	for i := 0; i < len(inner); i++ {
		ch := inner[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			continue
		}
		if inDouble && ch == '\\' {
			cur.WriteByte(ch)
			escaped = true
			continue
		}
		if ch == '\'' && !inDouble {
			inSingle = !inSingle
		} else if ch == '"' && !inSingle {
			inDouble = !inDouble
		} else if !inSingle && !inDouble {
			switch ch {
			case '[', '{':
				depth++
			case ']', '}':
				if depth > 0 {
					depth--
				}
			case ',':
				if depth == 0 {
					out = append(out, strings.TrimSpace(cur.String()))
					cur.Reset()
					continue
				}
			}
		}
		cur.WriteByte(ch)
	}
	if last := strings.TrimSpace(cur.String()); last != "" {
		out = append(out, last)
	}
	return out
}

func unquoteYAMLScalar(s string) (val string, quoted bool, isNull bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", false, true
	}
	if strings.HasPrefix(s, `"`) && strings.HasSuffix(s, `"`) && len(s) >= 2 {
		if unq, err := strconv.Unquote(s); err == nil {
			return unq, true, false
		}
		return s[1 : len(s)-1], true, false
	}
	if strings.HasPrefix(s, `'`) && strings.HasSuffix(s, `'`) && len(s) >= 2 {
		inner := s[1 : len(s)-1]
		return strings.ReplaceAll(inner, "''", "'"), true, false
	}
	lower := strings.ToLower(s)
	if lower == "null" || lower == "~" {
		return "", false, true
	}
	return s, false, false
}

func (n *tabbyYAMLNode) get(key string) *tabbyYAMLNode {
	if n == nil || n.Kind != tabbyYAMLMap {
		return nil
	}
	if v, ok := n.Map[key]; ok {
		return v
	}
	for k, v := range n.Map {
		if strings.EqualFold(k, key) {
			return v
		}
	}
	return nil
}

func (n *tabbyYAMLNode) asString() (string, bool) {
	if n == nil || n.Kind != tabbyYAMLScalar || n.IsNull {
		return "", false
	}
	return n.Value, true
}

func (n *tabbyYAMLNode) isStringScalar() bool {
	if n == nil || n.Kind != tabbyYAMLScalar || n.IsNull {
		return false
	}
	if n.Quoted {
		return true
	}
	lower := strings.ToLower(strings.TrimSpace(n.Value))
	if lower == "true" || lower == "false" {
		return false
	}
	if _, err := strconv.ParseFloat(n.Value, 64); err == nil {
		return false
	}
	return true
}

func (n *tabbyYAMLNode) asInt() (int, bool) {
	if n == nil || n.Kind != tabbyYAMLScalar || n.IsNull {
		return 0, false
	}
	if i, err := strconv.Atoi(strings.TrimSpace(n.Value)); err == nil {
		return i, true
	}
	if f, err := strconv.ParseFloat(strings.TrimSpace(n.Value), 64); err == nil {
		return int(f), true
	}
	return 0, false
}

func (n *tabbyYAMLNode) asBool() bool {
	if n == nil || n.Kind != tabbyYAMLScalar || n.IsNull {
		return false
	}
	b, _ := strconv.ParseBool(strings.TrimSpace(n.Value))
	return b
}
