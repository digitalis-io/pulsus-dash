package policy

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Node is a compiled node: its id, the ids from the root to it, its place in the tree (the child
// indexes from the root, [] for the root), its name, its effective receiver reference, groupBy (All
// for "...") and timings.
type Node struct {
	ID      string
	Path    []string
	At      []int
	Name    string
	Ref     string
	GroupBy []string
	All     bool
	// Incident is groupBy ["@incident"]: one group per incident and receiver reference (#694).
	Incident bool
	// Owner is an effective ownerOfOrigin (#703): the node's groups are placed under
	// OwnerRef(Ref), and Ref stays the configured receiver, the fallback.
	Owner  bool
	Timing Timing
}

// matcher is a compiled matcher; text is its canonical text (§3.2).
type matcher struct {
	name, op, value, text string
	re                    *regexp.Regexp
}

// holds reports whether the matcher holds for the labels (a missing label reads "").
func (m *matcher) holds(labels map[string]string) bool {
	v := labels[m.name]
	switch m.op {
	case "=":
		return v == m.value
	case "!=":
		return v != m.value
	case "=~":
		return m.re.MatchString(v)
	default:
		return !m.re.MatchString(v)
	}
}

type cnode struct {
	node     *Node
	matchers []matcher
	cont     bool
	children []*cnode
}

// Compiled is a validated tree ready to route; it is read-only and shared.
type Compiled struct {
	Version   int64
	root      *cnode
	nodes     map[string]*Node
	maxRepeat time.Duration
	// hasIncident is true when a node groups by incident (#694), hasOwner when a node routes to the
	// owner of the origin (#703).
	hasIncident bool
	hasOwner    bool
	// inhibits are the inhibition rules in order (#635 §3.1).
	inhibits []cinhibit
}

// Compile validates t (receivers excepted, Validate with live nil) and compiles it (§3.3): node
// ids from the route keys, effective receivers, groupBy and timings.
func Compile(t Tree, version int64) (*Compiled, []FieldError) {
	if fe := Validate(t, nil); fe != nil {
		return nil, fe
	}
	gb := []string{"alertname"}
	if t.GroupBy != nil {
		gb = slices.Clone(*t.GroupBy)
	}
	ref := DefaultRef
	if t.Receiver != nil {
		ref = *t.Receiver
	}
	rootKey := "{}"
	root := &Node{ID: RouteID(rootKey), Ref: ref, Timing: inherit(DefaultTiming, t.Settings), Owner: t.OwnerOfOrigin != nil && *t.OwnerOfOrigin}
	root.Path, root.At = []string{root.ID}, []int{}
	setGroupBy(root, gb)
	c := &Compiled{Version: version, nodes: map[string]*Node{root.ID: root}, maxRepeat: root.Timing.RepeatInterval, hasIncident: root.Incident,
		hasOwner: root.Owner}
	c.root = &cnode{node: root}
	c.root.children = c.compileRoutes(t.Routes, root, rootKey)
	c.compileInhibits(t.InhibitRules)
	return c, nil
}

// compileMatchers compiles validated matchers.
func compileMatchers(ms []Matcher) []matcher {
	out := make([]matcher, 0, len(ms))
	for _, m := range ms {
		cm := matcher{name: m.Name, op: m.Op, value: m.Value, text: matcherText(m)}
		if m.Op == "=~" || m.Op == "!~" {
			cm.re = regexp.MustCompile("^(?:" + m.Value + ")$") // validated by Validate
		}
		out = append(out, cm)
	}
	return out
}

func setGroupBy(n *Node, gb []string) {
	n.GroupBy = gb
	n.All = len(gb) == 1 && gb[0] == AllLabels
	n.Incident = len(gb) == 1 && gb[0] == IncidentGroup
}

// inherit applies a node's timings over its parent's (validated: they parse).
func inherit(t Timing, s Settings) Timing {
	if s.GroupWait != nil {
		t.GroupWait, _ = ParseDuration(*s.GroupWait)
	}
	if s.GroupInterval != nil {
		t.GroupInterval, _ = ParseDuration(*s.GroupInterval)
	}
	if s.RepeatInterval != nil {
		t.RepeatInterval, _ = ParseDuration(*s.RepeatInterval)
	}
	return t
}

func (c *Compiled) compileRoutes(rs []Route, parent *Node, parentKey string) []*cnode {
	out := make([]*cnode, 0, len(rs))
	sets := map[string]int{}
	for i := range rs {
		r := &rs[i]
		set := MatcherSet(r.Matchers)
		key := parentKey + "/" + set
		if n := sets[set]; n > 0 {
			key += "#" + strconv.Itoa(n)
		}
		sets[set]++
		n := &Node{ID: RouteID(key), Name: r.Name, Ref: parent.Ref, Timing: inherit(parent.Timing, r.Settings), Owner: parent.Owner}
		if r.OwnerOfOrigin != nil {
			n.Owner = *r.OwnerOfOrigin
		}
		c.hasOwner = c.hasOwner || n.Owner
		n.Path = append(slices.Clone(parent.Path), n.ID)
		n.At = append(slices.Clone(parent.At), i)
		if r.Receiver != nil {
			n.Ref = *r.Receiver
		}
		gb := parent.GroupBy
		if r.GroupBy != nil {
			gb = slices.Clone(*r.GroupBy)
		}
		setGroupBy(n, gb)
		c.hasIncident = c.hasIncident || n.Incident
		c.nodes[n.ID] = n
		c.maxRepeat = max(c.maxRepeat, n.Timing.RepeatInterval)
		cn := &cnode{node: n, cont: r.Continue, matchers: compileMatchers(r.Matchers)}
		cn.children = c.compileRoutes(r.Routes, n, key)
		out = append(out, cn)
	}
	return out
}

// Node returns the node with the id.
func (c *Compiled) Node(id string) (*Node, bool) {
	n, ok := c.nodes[id]
	return n, ok
}

// Root is the root node.
func (c *Compiled) Root() *Node { return c.root.node }

// HasIncident reports whether any node groups by incident (#694): the dispatcher's ingest then
// waits for the incident grouper.
func (c *Compiled) HasIncident() bool { return c.hasIncident }

// MaxRepeat is the longest RepeatInterval of any node.
func (c *Compiled) MaxRepeat() time.Duration { return c.maxRepeat }

// idAt is the id of the node at the child index path below the root.
func (c *Compiled) idAt(path []int) string {
	n := c.root
	for _, i := range path {
		n = n.children[i]
	}
	return n.node.ID
}

// HasOwner reports whether any node routes to the owner of the origin (#703): the dispatcher then
// reads the organisation's ownership view before its owner groups' deadlines.
func (c *Compiled) HasOwner() bool { return c.hasOwner }

// OwnerRef is the placement reference of an owner-of-origin node whose receiver reference is ref
// (#703, ADR-0083): "@owner:" + ref. A contact point uid (^[a-z0-9-]{1,40}$) never starts with
// "@", so the two never collide.
func OwnerRef(ref string) string { return OwnerPrefix + ref }

// SplitRef splits a placement reference into the configured receiver reference (the fallback) and
// whether it is an owner-of-origin reference.
func SplitRef(ref string) (base string, owner bool) { return strings.CutPrefix(ref, OwnerPrefix) }

// Builtin is the tree shown at version 0: the interim route of ADR-0076 §8, the default contact
// point, one group per rule, 10 s / 5 min / 4 h.
func Builtin() Tree {
	gb := []string{"pulsus_rule_uid"}
	w, i, r := "10s", "5m", "4h"
	return Tree{Settings: Settings{GroupBy: &gb, GroupWait: &w, GroupInterval: &i, RepeatInterval: &r}, Routes: []Route{}}
}

func matcherText(m Matcher) string { return m.Name + m.Op + strconv.Quote(m.Value) }

// MatcherSet is the canonical text of a matcher set (§3.2): "{" + the matchers' texts (name, op,
// quoted value), sorted bytewise and joined by "," + "}".
func MatcherSet(ms []Matcher) string {
	texts := make([]string, len(ms))
	for i, m := range ms {
		texts[i] = matcherText(m)
	}
	slices.SortFunc(texts, func(a, b string) int { return bytes.Compare([]byte(a), []byte(b)) })
	return "{" + strings.Join(texts, ",") + "}"
}

// RouteID is the id of a route key: "r" + 16 hex of SHA-256("rk1\x00" ‖ key).
func RouteID(key string) string {
	h := sha256.Sum256(append([]byte("rk1\x00"), key...))
	return "r" + hex.EncodeToString(h[:8])
}

// GroupKey is the routed group key r1|<ref>|{k="v",…} (§3.2): the labels sorted, the values
// quoted. A legacy key (default:{rule="…"}) has no "|", so the two never collide.
func GroupKey(ref string, labels map[string]string) string {
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	var b strings.Builder
	b.WriteString("r1|")
	b.WriteString(ref)
	b.WriteString("|{")
	for i, k := range keys {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(strconv.Quote(labels[k]))
	}
	b.WriteByte('}')
	return b.String()
}

// The key forms of an incident node's groups (#694 §3.2). Neither contains "|{", so neither collides
// with a label group's key r1|<ref>|{…} or a legacy default:{…} key.
const (
	incidentKeyMark = "|@incident="
	ruleKeyMark     = "|@rule="
)

// IncidentKey is the group key of an incident's group at a receiver reference (#694):
// r1|<ref>|@incident=<incident id>.
func IncidentKey(ref string, inc uuid.UUID) string {
	return "r1|" + ref + incidentKeyMark + inc.String()
}

// RuleKey is the group key of a rule's fallback group at a receiver reference (#694), for an
// episode placed at an incident node without an incident: r1|<ref>|@rule=<rule id>.
func RuleKey(ref string, rule uuid.UUID) string { return "r1|" + ref + ruleKeyMark + rule.String() }

// ParseIncidentKey is the incident of an IncidentKey; ok is false for any other key.
func ParseIncidentKey(key string) (uuid.UUID, bool) { return parseKey(key, incidentKeyMark) }

// ParseRuleKey is the rule of a RuleKey; ok is false for any other key.
func ParseRuleKey(key string) (uuid.UUID, bool) { return parseKey(key, ruleKeyMark) }

// parseKey reads r1|<ref><mark><uuid>: a canonical uuid after the last mark.
func parseKey(key, mark string) (uuid.UUID, bool) {
	i := strings.LastIndex(key, mark)
	if !strings.HasPrefix(key, "r1|") || i < len("r1|") {
		return uuid.UUID{}, false
	}
	s := key[i+len(mark):]
	id, err := uuid.Parse(s)
	if err != nil || id.String() != s {
		return uuid.UUID{}, false
	}
	return id, true
}

// GroupHash is SHA-256("g2\x00" ‖ key).
func GroupHash(key string) [32]byte { return sha256.Sum256(append([]byte("g2\x00"), key...)) }

// Fingerprint is a routed alert's wire fingerprint (N6): 16 hex of SHA-256("fp1" ‖ rule ‖ labels
// hash), so two rules with the same series labels differ.
func Fingerprint(rule uuid.UUID, labelsHash [8]byte) string {
	b := make([]byte, 0, 3+16+8)
	b = append(b, "fp1"...)
	b = append(b, rule[:]...)
	b = append(b, labelsHash[:]...)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:8])
}

// NodeIDs are the ids of every node, the root included, in no particular order.
func (c *Compiled) NodeIDs() []string {
	out := make([]string, 0, len(c.nodes))
	for id := range c.nodes {
		out = append(out, id)
	}
	return out
}
