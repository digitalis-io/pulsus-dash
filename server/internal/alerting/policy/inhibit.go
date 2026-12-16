package policy

import "github.com/google/uuid"

// Source is one inhibition source at a time W (#635 §3.2): an episode active at W, its alert key,
// its rule and its routing labels (alertLabels with the rule head in effect at W).
type Source struct {
	Key    [24]byte
	Rule   uuid.UUID
	Labels map[string]string
}

// SourceSet is the sources of one deadline indexed for the compiled version's inhibition rules.
type SourceSet struct{}

// Inhibition is a target's inhibition: the first inhibiting rule and its reported source.
type Inhibition struct {
	RuleID, RuleName string
	Source           Source
}

// InhibitStep is one inhibition rule of a trace.
type InhibitStep struct {
	RuleID        string  `json:"ruleId"`
	Name          string  `json:"name"`
	TargetMatched bool    `json:"targetMatched"`
	TargetFailed  *Failed `json:"targetFailed,omitempty"`
	Inhibits      bool    `json:"inhibits"`
	Source        *Source `json:"-"`
}

// Sources indexes src for the version's rules.
func (c *Compiled) Sources(src []Source) *SourceSet { return &SourceSet{} }

// Inhibits is the target's inhibition, or nil.
func (c *Compiled) Inhibits(target map[string]string, s *SourceSet) *Inhibition { return nil }

// InhibitTrace is every rule's step for the target.
func (c *Compiled) InhibitTrace(target map[string]string, s *SourceSet) []InhibitStep { return nil }

// HasInhibit reports whether the version has an inhibition rule.
func (c *Compiled) HasInhibit() bool { return false }

// InhibitID is the id of an inhibition rule key: "i" + 16 hex of SHA-256 of the key.
func InhibitID(key string) string { return "" }

// InhibitKey is an inhibition rule's key: source set ‖ "\x00" ‖ target set ‖ "\x00" ‖ the sorted
// equal names joined by ",".
func InhibitKey(r InhibitRule) string { return "" }

// InhibitIDs are the version's inhibition rule ids in order.
func (c *Compiled) InhibitIDs() []string { return nil }
