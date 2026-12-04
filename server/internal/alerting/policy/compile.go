package policy

import (
	"time"

	"github.com/google/uuid"
)

// Node is a compiled node: its id, the ids from the root to it, its name, its effective receiver
// reference, groupBy (All for "...") and timings.
type Node struct {
	ID      string
	Path    []string
	Name    string
	Ref     string
	GroupBy []string
	All     bool
	Timing  Timing
}

// Compiled is a validated tree ready to route.
type Compiled struct {
	Version int64
}

// Compile validates t (receivers excepted) and compiles it.
func Compile(t Tree, version int64) (*Compiled, []FieldError) {
	return &Compiled{Version: version}, nil
}

// Node returns the node with the id.
func (c *Compiled) Node(id string) (*Node, bool) { return nil, false }

// Root is the root node.
func (c *Compiled) Root() *Node { return &Node{} }

// MaxRepeat is the longest RepeatInterval of any node.
func (c *Compiled) MaxRepeat() time.Duration { return 0 }

// Builtin is the tree shown at version 0: the interim route, one group per rule.
func Builtin() Tree { return Tree{} }

// MatcherSet is the canonical text of a matcher set (§3.2).
func MatcherSet(ms []Matcher) string { return "" }

// RouteID is the id of a route key: "r" + 16 hex of SHA-256("rk1\x00" ‖ key).
func RouteID(key string) string { return "" }

// GroupKey is the routed group key r1|<ref>|{k="v",…}.
func GroupKey(ref string, labels map[string]string) string { return "" }

// GroupHash is SHA-256("g2\x00" ‖ key).
func GroupHash(key string) [32]byte { return [32]byte{} }

// Fingerprint is a routed alert's wire fingerprint: 16 hex of SHA-256("fp1" ‖ rule ‖ labels hash).
func Fingerprint(rule uuid.UUID, labelsHash [8]byte) string { return "" }

// idAt is the id of the node at the child index path below the root.
func (c *Compiled) idAt(path []int) string { return "" }
