package completion

import (
	"arcssh/internal/model"
	"strings"
	"unicode"
)

const (
	MaxCandidates = 100
	maxLineBytes  = 4096
	maxTokens     = 128
)

// Kind distinguishes commands, options, values, and paths.
type Kind uint8

const (
	KindCommand Kind = iota
	KindOption
	KindValue
	KindPath
)

func (k Kind) String() string {
	switch k {
	case KindCommand:
		return "command"
	case KindOption:
		return "option"
	case KindValue:
		return "value"
	case KindPath:
		return "path"
	default:
		return "command"
	}
}

// Candidate represents one auto-completion item.
type Candidate struct {
	Text        string
	Insert      string
	Desc        string
	Kind        Kind
	FromCatalog bool
}

// Result summarizes completion candidates for a command line.
type Result struct {
	Prefix     string
	Word       string
	Candidates []Candidate
	Suppressed bool
}

type commandWrapper struct {
	operands    int
	assignments bool
	fileFlags   []string
}

var commandWrappers = map[string]commandWrapper{
	"sudo":    {fileFlags: []string{"-e", "--edit"}},
	"doas":    {},
	"env":     {assignments: true},
	"nice":    {},
	"nohup":   {},
	"timeout": {operands: 1},
	"watch":   {},
	"xargs":   {},
}

func commandOffset(catalog *Catalog, tokens []string) (start int, root, pending *Node) {
	if len(tokens) == 0 {
		return 0, nil, nil
	}
	for start = 0; ; {
		root = catalog.Root(tokens[start])
		if root == nil {
			return start, nil, nil
		}
		wrapper, ok := commandWrappers[root.Token]
		if !ok {
			return start, root, nil
		}
		next, atCommand := wrapper.offset(catalog, root, tokens[start+1:])
		if !atCommand {
			return start, root, nil
		}
		if next < 0 {
			return len(tokens), nil, root
		}
		start += next + 1
	}
}

func (w commandWrapper) offset(catalog *Catalog, node *Node, args []string) (next int, atCommand bool) {
	var expectValue, flagsStopped bool
	operands := 0
	for i, token := range args {
		if expectValue {
			expectValue = false
			continue
		}
		if !flagsStopped && token == "--" {
			flagsStopped = true
			continue
		}
		if !flagsStopped && strings.HasPrefix(token, "-") && len(token) > 1 {
			flag, attached, ok := wrapperFlag(catalog, node, token)
			if !ok || w.fileFlag(token) {
				return 0, false
			}
			if !attached && flag.Value && !flag.Optional {
				expectValue = true
			}
			continue
		}
		if w.assignments && isAssignment(token) {
			continue
		}
		if operands < w.operands {
			operands++
			continue
		}
		return i, true
	}
	if expectValue || operands < w.operands {
		return 0, false
	}
	return -1, true
}

func wrapperFlag(catalog *Catalog, node *Node, token string) (flag Flag, attached, ok bool) {
	if strings.HasPrefix(token, "--") {
		name, _, hasVal := strings.Cut(token, "=")
		f, found := catalog.FindFlag(node, name)
		return f, hasVal, found
	}
	if len(token) != 2 {
		return Flag{}, false, false
	}
	f, found := catalog.FindFlag(node, token)
	return f, false, found
}

func (w commandWrapper) fileFlag(token string) bool {
	name, _, _ := strings.Cut(token, "=")
	for _, f := range w.fileFlags {
		if name == f {
			return true
		}
	}
	return false
}

func isAssignment(token string) bool {
	name, _, ok := strings.Cut(token, "=")
	if !ok || name == "" {
		return false
	}
	for i, r := range name {
		if !(unicode.IsLetter(r) || r == '_' || (i > 0 && unicode.IsDigit(r))) {
			return false
		}
	}
	return true
}

func addWrappedCommand(catalog *Catalog, wrapper *Node, word string, result *Result) {
	switch {
	case strings.HasPrefix(word, "--"):
		addLongFlags(catalog, wrapper, word, nil, result)
	case strings.HasPrefix(word, "-"):
		addShortFlags(catalog, wrapper, word, nil, result)
	default:
		if _, isEnv := commandWrappers[wrapper.Token]; isEnv && wrapper.Token == "env" && isAssignment(word) {
			return
		}
		addRoots(catalog, word, result)
	}
}

// Complete calculates completion candidates for the end of line using catalog,
// supporting subcommands, flags, enum values, and multi-layer wrapper pass-through.
func Complete(catalog *Catalog, line string) Result {
	if catalog == nil || len(line) > maxLineBytes || strings.ContainsAny(line, "\t\r\n") {
		return Result{Suppressed: true}
	}
	for _, r := range line {
		if !lineRuneAllowed(r) {
			return Result{Suppressed: true}
		}
	}
	if strings.HasPrefix(line, " ") || strings.Contains(line, "  ") {
		return Result{Suppressed: true}
	}

	var prefix, word string
	if strings.HasSuffix(line, " ") {
		prefix, word = line, ""
	} else if idx := strings.LastIndexByte(line, ' '); idx >= 0 {
		prefix, word = line[:idx+1], line[idx+1:]
	} else {
		word = line
	}

	result := Result{Prefix: prefix, Word: word}
	var tokens []string
	if trimmed := strings.TrimSuffix(prefix, " "); trimmed != "" {
		tokens = strings.Split(trimmed, " ")
		if len(tokens) > maxTokens {
			return Result{Suppressed: true}
		}
	}
	if len(tokens) == 0 {
		addRoots(catalog, word, &result)
		return result
	}

	start, root, pending := commandOffset(catalog, tokens)
	if pending != nil {
		addWrappedCommand(catalog, pending, word, &result)
		return result
	}
	tokens = tokens[start:]
	if root == nil {
		return result
	}

	node := root
	var expect *Flag
	positional := false
	flagsStopped := false
	used := make(map[string]bool)

	for _, tok := range tokens[1:] {
		if expect != nil {
			expect = nil
			continue
		}
		if !flagsStopped {
			if tok == "--" {
				flagsStopped = true
				continue
			}
			if strings.HasPrefix(tok, "--") {
				name, _, hasVal := strings.Cut(tok, "=")
				flag, ok := catalog.FindFlag(node, name)
				if !ok {
					return Result{Suppressed: true}
				}
				used[flag.Token()] = true
				if !hasVal && flag.Value && !flag.Optional {
					expect = &flag
				}
				continue
			}
			if strings.HasPrefix(tok, "-") && len(tok) > 1 {
				if len(tok) != 2 {
					return Result{Suppressed: true}
				}
				flag, ok := catalog.FindFlag(node, tok)
				if !ok {
					return Result{Suppressed: true}
				}
				used[flag.Token()] = true
				if flag.Value && !flag.Optional {
					expect = &flag
				}
				continue
			}
		}
		if flagsStopped || positional || tok == "-" {
			positional = true
			continue
		}
		if child := childByToken(node, tok); child != nil {
			node = child
			continue
		}
		positional = true
	}

	if expect != nil {
		addValues(expect, word, &result)
		return result
	}
	if flagsStopped {
		return result
	}
	if word == "" {
		if positional {
			return result
		}
		addChildren(node, "", &result)
		addLongFlags(catalog, node, "", used, &result)
		return result
	}
	if strings.HasPrefix(word, "--") {
		if name, val, hasVal := strings.Cut(word, "="); hasVal {
			flag, ok := catalog.FindFlag(node, name)
			if !ok || !flag.Value {
				return result
			}
			addValues(&flag, val, &result)
			return result
		}
		addLongFlags(catalog, node, word, used, &result)
		return result
	}
	if strings.HasPrefix(word, "-") {
		if len(word) > 2 {
			return result
		}
		addShortFlags(catalog, node, word, used, &result)
		return result
	}
	if positional {
		return result
	}
	addChildren(node, word, &result)
	return result
}

// CompleteForTerminal converts matches from BuiltinCatalog() into model.CommandCompletionItem slices.
func CompleteForTerminal(line string) ([]model.CommandCompletionItem, bool) {
	res := Complete(BuiltinCatalog(), line)
	if res.Suppressed {
		return nil, true
	}
	return ToModelItems(res), false
}

// ToModelItems converts Result into ArcSSH model.CommandCompletionItem records.
func ToModelItems(res Result) []model.CommandCompletionItem {
	replaceStart := len(res.Prefix)
	replaceEnd := len(res.Prefix) + len(res.Word)
	if strings.HasPrefix(res.Word, "--") {
		if idx := strings.IndexByte(res.Word, '='); idx >= 0 {
			replaceStart += idx + 1
		}
	}
	items := make([]model.CommandCompletionItem, 0, len(res.Candidates))
	for i, c := range res.Candidates {
		items = append(items, model.CommandCompletionItem{
			Label:        c.Text,
			InsertText:   c.Insert,
			Kind:         c.Kind.String(),
			Description:  c.Desc,
			Score:        100 - i,
			ReplaceStart: replaceStart,
			ReplaceEnd:   replaceEnd,
		})
	}
	return items
}

func lineRuneAllowed(r rune) bool {
	if r >= 0x80 || unicode.IsLetter(r) || unicode.IsDigit(r) {
		return true
	}
	return r == ' ' || strings.ContainsRune("-_.:@%+,=/", r)
}

func childByToken(node *Node, token string) *Node {
	for _, c := range node.Children {
		if c.Token == token {
			return c
		}
		for _, a := range c.Aliases {
			if a == token {
				return c
			}
		}
	}
	return nil
}

func addRoots(catalog *Catalog, prefix string, result *Result) {
	for _, r := range catalog.Roots() {
		addCandidate(result, r.Token, prefix, r.Desc, KindCommand)
		for _, a := range r.Aliases {
			addCandidate(result, a, prefix, r.Desc, KindCommand)
		}
	}
}

func addChildren(node *Node, prefix string, result *Result) {
	for _, c := range node.Children {
		if c.Hidden {
			continue
		}
		addCandidate(result, c.Token, prefix, c.Desc, KindCommand)
		for _, a := range c.Aliases {
			addCandidate(result, a, prefix, c.Desc, KindCommand)
		}
	}
}

func addLongFlags(catalog *Catalog, node *Node, prefix string, used map[string]bool, result *Result) {
	for _, f := range catalog.VisibleFlags(node) {
		if f.Long == "" {
			continue
		}
		if used[f.Token()] && !f.Repeatable {
			continue
		}
		addCandidate(result, f.Token(), prefix, f.Desc, KindOption)
	}
}

func addShortFlags(catalog *Catalog, node *Node, prefix string, used map[string]bool, result *Result) {
	for _, f := range catalog.VisibleFlags(node) {
		if f.Short == "" {
			continue
		}
		if used[f.Token()] && !f.Repeatable {
			continue
		}
		addCandidate(result, f.ShortToken(), prefix, f.Desc, KindOption)
	}
}

func addValues(flag *Flag, prefix string, result *Result) {
	for _, v := range flag.Values {
		addCandidate(result, v.Text, prefix, v.Desc, KindValue)
	}
}

func addCandidate(result *Result, text, prefix, desc string, kind Kind) {
	if len(result.Candidates) >= MaxCandidates {
		return
	}
	if !strings.HasPrefix(text, prefix) || text == prefix {
		return
	}
	for _, existing := range result.Candidates {
		if existing.Text == text && existing.Kind == kind {
			return
		}
	}
	result.Candidates = append(result.Candidates, Candidate{
		Text:        text,
		Insert:      text[len(prefix):],
		Desc:        desc,
		Kind:        kind,
		FromCatalog: true,
	})
}
