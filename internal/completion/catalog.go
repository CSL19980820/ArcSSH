// Package completion implements lightweight offline CLI subcommand and flag
// completion with wrapper pass-through (sudo, env, timeout, watch, xargs, nohup, nice).
package completion

import "sort"

// Value represents one discrete argument candidate for a value-taking Flag.
type Value struct {
	Text string
	Desc string
}

// Flag defines a short/long CLI option on a command Node.
type Flag struct {
	Short      string
	Long       string
	Desc       string
	Value      bool
	Optional   bool
	Repeatable bool
	Persistent bool
	Values     []Value
}

// Token returns the preferred display token for this Flag (--long if present, else -s).
func (f Flag) Token() string {
	if f.Long != "" {
		return "--" + f.Long
	}
	if f.Short != "" {
		return "-" + f.Short
	}
	return ""
}

// ShortToken returns the -s form when Short is populated.
func (f Flag) ShortToken() string {
	if f.Short != "" {
		return "-" + f.Short
	}
	return ""
}

// Node represents a command or subcommand in the completion tree.
type Node struct {
	Token    string
	Aliases  []string
	Desc     string
	Hidden   bool
	Flags    []Flag
	Children []*Node

	parent *Node
	sorted bool
}

func (n *Node) prepare(parent *Node) {
	n.parent = parent
	if !n.sorted {
		sort.SliceStable(n.Children, func(i, j int) bool {
			return n.Children[i].Token < n.Children[j].Token
		})
		sort.SliceStable(n.Flags, func(i, j int) bool {
			return n.Flags[i].Token() < n.Flags[j].Token()
		})
		n.sorted = true
	}
	for _, c := range n.Children {
		c.prepare(n)
	}
}

// Catalog stores built-in CLI specifications indexed by command name and alias.
type Catalog struct {
	roots []*Node
	byKey map[string]*Node
}

// NewCatalog builds a ready-to-query Catalog from roots.
func NewCatalog(roots ...*Node) *Catalog {
	c := &Catalog{
		roots: make([]*Node, 0, len(roots)),
		byKey: make(map[string]*Node, len(roots)*2),
	}
	for _, r := range roots {
		if r == nil || r.Token == "" {
			continue
		}
		r.prepare(nil)
		c.roots = append(c.roots, r)
		c.byKey[r.Token] = r
		for _, a := range r.Aliases {
			c.byKey[a] = r
		}
	}
	sort.SliceStable(c.roots, func(i, j int) bool {
		return c.roots[i].Token < c.roots[j].Token
	})
	return c
}

// Roots returns all registered root command nodes in alphabetical order.
func (c *Catalog) Roots() []*Node {
	if c == nil {
		return nil
	}
	return c.roots
}

// Root looks up a root command by primary token or alias.
func (c *Catalog) Root(token string) *Node {
	if c == nil {
		return nil
	}
	return c.byKey[token]
}

// VisibleFlags returns flags applicable at node (node's own flags plus persistent ancestor flags).
func (c *Catalog) VisibleFlags(node *Node) []Flag {
	if node == nil {
		return nil
	}
	seen := make(map[string]bool)
	var out []Flag
	for cur := node; cur != nil; cur = cur.parent {
		for _, f := range cur.Flags {
			if cur != node && !f.Persistent {
				continue
			}
			key := f.Token()
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, f)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		return out[i].Token() < out[j].Token()
	})
	return out
}

// FindFlag matches a long (--foo) or short (-f) flag visible at node.
func (c *Catalog) FindFlag(node *Node, token string) (Flag, bool) {
	if node == nil || token == "" {
		return Flag{}, false
	}
	for cur := node; cur != nil; cur = cur.parent {
		for _, f := range cur.Flags {
			if cur != node && !f.Persistent {
				continue
			}
			if token == "--"+f.Long && f.Long != "" {
				return f, true
			}
			if token == "-"+f.Short && f.Short != "" {
				return f, true
			}
		}
	}
	return Flag{}, false
}
