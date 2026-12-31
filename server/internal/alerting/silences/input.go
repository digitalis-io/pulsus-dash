package silences

import (
	"bytes"
	"encoding/json"
	"slices"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Input is a silence as it is sent. Scope and Schedule are as they came: ParseScope and ParseSchedule read them. ConfirmRules is how many
// rules the sender saw that it covers.
type Input struct {
	UID          *string         `json:"uid"`
	Scope        json.RawMessage `json:"scope"`
	Schedule     json.RawMessage `json:"schedule"`
	Reason       *string         `json:"reason"`
	ConfirmRules *int64          `json:"confirmRules"`
}

var inputShape = &redact.Shape{Keys: map[string]*redact.Shape{"uid": nil, "scope": scopeShape, "schedule": scheduleShape, "reason": nil, "confirmRules": nil}}

// ParseInput reads a silence as it is sent: its form alone, and which members are there is for the caller to ask. An error's pointer is
// inside the whole.
func ParseInput(raw []byte) (Input, error) {
	var in Input
	if err := decode(raw, inputShape, &in); err != nil {
		return Input{}, err
	}
	for _, p := range []struct {
		name string
		raw  json.RawMessage
	}{{"scope", in.Scope}, {"schedule", in.Schedule}} {
		if p.raw != nil && !bytes.HasPrefix(bytes.TrimSpace(p.raw), []byte("{")) {
			return Input{}, refuse(CodeSchema, "/"+p.name)
		}
	}
	if in.ConfirmRules != nil && *in.ConfirmRules < 0 {
		return Input{}, refuse(CodeSchema, "/confirmRules")
	}
	return in, nil
}

// NeedsLabels is whether the scope has conditions, so that Match looks at labels.
func (m Matcher) NeedsLabels() bool { return len(m.scope.Conditions) > 0 }

// Reads is whether a condition is on the label.
func (m Matcher) Reads(label string) bool {
	return slices.ContainsFunc(m.scope.Conditions, func(c Condition) bool { return c.Label == label })
}

// InPlace is Match without the conditions.
func (m Matcher) InPlace(a Alert) bool {
	return m.match(a, func() bool { return m.keys[a.Key] }, nil)
}

// CoversRule is whether the scope covers the rule's alerts, at least one that it names or all that have no more labels than a's: those that
// the rule sets itself. A label that only a series has isn't among them, so alerts can be covered of a rule that isn't: MayCoverRule.
func (m Matcher) CoversRule(rule uuid.UUID, a Alert) bool {
	return m.match(a, m.names(rule), func(c Condition) bool { return c.holds(a.Labels) })
}

// MayCoverRule is whether the scope covers an alert of the rule that has the right labels besides a's: only a condition on a label of a's
// rules that out.
func (m Matcher) MayCoverRule(rule uuid.UUID, a Alert) bool {
	return m.match(a, m.names(rule), func(c Condition) bool { return a.Labels[c.Label] == "" || c.holds(a.Labels) })
}

// OnlyExcludes is whether the conditions on labels that a lacks are all "isNot": they name what isn't covered, and so may cover any alert
// whose labels aren't known yet. "is" and "startsWith" name what they cover.
func (m Matcher) OnlyExcludes(a Alert) bool {
	return !slices.ContainsFunc(m.scope.Conditions, func(c Condition) bool { return a.Labels[c.Label] == "" && c.Op != OpIsNot })
}

// names is whether the scope names an alert of the rule.
func (m Matcher) names(rule uuid.UUID) func() bool {
	return func() bool {
		for k := range m.keys {
			if bytes.Equal(k[:16], rule[:]) {
				return true
			}
		}
		return false
	}
}
