package policy

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strconv"
	"strings"

	"github.com/google/uuid"
)

// Inhibition (#635 §3.1, §3.2): the rules are stored in the versioned policy document and
// compiled with it, so the dispatcher and the simulator share one Compiled.Inhibits.

// Source is one inhibition source at a time W (§3.2): an episode active at W, its alert key, its
// rule and its routing labels (alertLabels with the rule head in effect at W).
type Source struct {
	Key    [24]byte
	Rule   uuid.UUID
	Labels map[string]string
}

// cinhibit is a compiled inhibition rule.
type cinhibit struct {
	id, name string
	src, tgt []matcher
	equal    []string
}

// SourceSet is one deadline's sources indexed per rule: the sources matching the rule's source
// side, by their equal labels' values, each list in key order.
type SourceSet struct {
	byRule []map[string][]Source
}

// Inhibition is a target's inhibition: the first inhibiting rule and its reported source (the
// lowest key among the inhibiting sources).
type Inhibition struct {
	RuleID, RuleName string
	Source           Source
}

// InhibitStep is one inhibition rule of a trace: whether the target matched its target side (else
// its first failing matcher) and, if it inhibits, the source reported.
type InhibitStep struct {
	RuleID        string  `json:"ruleId"`
	Name          string  `json:"name"`
	TargetMatched bool    `json:"targetMatched"`
	TargetFailed  *Failed `json:"targetFailed,omitempty"`
	Inhibits      bool    `json:"inhibits"`
	Source        *Source `json:"-"`
}

// InhibitKey is an inhibition rule's key: source set ‖ "\x00" ‖ target set ‖ "\x00" ‖ the sorted
// equal names joined by "," (the sets as MatcherSet).
func InhibitKey(r InhibitRule) string {
	eq := slices.Clone(r.Equal)
	slices.SortFunc(eq, func(a, b string) int { return bytes.Compare([]byte(a), []byte(b)) })
	return MatcherSet(r.SourceMatchers) + "\x00" + MatcherSet(r.TargetMatchers) + "\x00" + strings.Join(eq, ",")
}

// InhibitID is the id of an inhibition rule key: "i" + 16 hex of SHA-256("ik1\x00" ‖ key).
func InhibitID(key string) string {
	h := sha256.Sum256(append([]byte("ik1\x00"), key...))
	return "i" + hex.EncodeToString(h[:8])
}

// compileInhibits compiles the validated rules; a second rule with the same key gets "#n".
func (c *Compiled) compileInhibits(rs []InhibitRule) {
	seen := map[string]int{}
	for _, r := range rs {
		key := InhibitKey(r)
		n := seen[key]
		seen[key]++
		if n > 0 {
			key += "#" + strconv.Itoa(n)
		}
		eq := slices.Clone(r.Equal)
		c.inhibits = append(c.inhibits, cinhibit{id: InhibitID(key), name: r.Name, src: compileMatchers(r.SourceMatchers),
			tgt: compileMatchers(r.TargetMatchers), equal: eq})
	}
}

// HasInhibit reports whether the version has an inhibition rule: every group of the organisation
// then takes the organisation-wide cutoff and reads the sources at its deadline (§4.2).
func (c *Compiled) HasInhibit() bool { return len(c.inhibits) > 0 }

// InhibitIDs are the version's inhibition rule ids in order.
func (c *Compiled) InhibitIDs() []string {
	out := make([]string, 0, len(c.inhibits))
	for _, r := range c.inhibits {
		out = append(out, r.id)
	}
	return out
}

// all reports whether every matcher holds for the labels.
func all(ms []matcher, labels map[string]string) bool {
	for i := range ms {
		if !ms[i].holds(labels) {
			return false
		}
	}
	return true
}

// firstFail is the first matcher of ms that does not hold, with the label's value.
func firstFail(ms []matcher, labels map[string]string) *Failed {
	for i := range ms {
		m := &ms[i]
		if m.holds(labels) {
			continue
		}
		f := &Failed{Matcher: m.text}
		if v, ok := labels[m.name]; ok {
			f.Value = &v
		}
		return f
	}
	return nil
}

// equalKey is the values of the equal labels (a missing label reads "").
func equalKey(equal []string, labels map[string]string) string {
	var b strings.Builder
	for i, n := range equal {
		if i > 0 {
			b.WriteByte(0xff)
		}
		b.WriteString(labels[n])
	}
	return b.String()
}

// Sources indexes src for the version's rules: per rule, the sources matching its source side, by
// the values of its equal labels, in key order.
func (c *Compiled) Sources(src []Source) *SourceSet {
	sorted := slices.Clone(src)
	slices.SortFunc(sorted, func(a, b Source) int { return bytes.Compare(a.Key[:], b.Key[:]) })
	s := &SourceSet{byRule: make([]map[string][]Source, len(c.inhibits))}
	for i := range c.inhibits {
		r := &c.inhibits[i]
		idx := map[string][]Source{}
		for _, x := range sorted {
			if all(r.src, x.Labels) {
				k := equalKey(r.equal, x.Labels)
				idx[k] = append(idx[k], x)
			}
		}
		s.byRule[i] = idx
	}
	return s
}

// inhibitedBy is rule i's lowest-key source inhibiting the target, or nil: a source matching the
// source side with the target's equal values; when the target matches the source side too, a
// source also matching the target side is skipped (an alert never inhibits itself).
func (c *Compiled) inhibitedBy(i int, target map[string]string, s *SourceSet) *Source {
	if s == nil || i >= len(s.byRule) {
		return nil
	}
	r := &c.inhibits[i]
	twoSided := all(r.src, target)
	for _, x := range s.byRule[i][equalKey(r.equal, target)] {
		if twoSided && all(r.tgt, x.Labels) {
			continue
		}
		return &x
	}
	return nil
}

// Inhibits is the target's inhibition (§3.2): the first rule whose target side matches and that
// has an inhibiting source; nil when none.
func (c *Compiled) Inhibits(target map[string]string, s *SourceSet) *Inhibition {
	for i := range c.inhibits {
		r := &c.inhibits[i]
		if !all(r.tgt, target) {
			continue
		}
		if x := c.inhibitedBy(i, target, s); x != nil {
			return &Inhibition{RuleID: r.id, RuleName: r.name, Source: *x}
		}
	}
	return nil
}

// InhibitTrace is every rule's step for the target, in order (the simulator's).
func (c *Compiled) InhibitTrace(target map[string]string, s *SourceSet) []InhibitStep {
	out := make([]InhibitStep, 0, len(c.inhibits))
	for i := range c.inhibits {
		r := &c.inhibits[i]
		st := InhibitStep{RuleID: r.id, Name: r.name}
		if f := firstFail(r.tgt, target); f != nil {
			st.TargetFailed = f
			out = append(out, st)
			continue
		}
		st.TargetMatched = true
		if x := c.inhibitedBy(i, target, s); x != nil {
			st.Inhibits, st.Source = true, x
		}
		out = append(out, st)
	}
	return out
}
