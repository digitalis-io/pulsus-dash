package silences

import (
	"encoding/json"

	"github.com/google/uuid"
)

// Input is a silence as it is sent.
type Input struct {
	UID             *string
	Scope, Schedule json.RawMessage
	Reason          *string
	ConfirmRules    *int64
}

// ParseInput reads a silence as it is sent.
func ParseInput([]byte) (Input, error) { return Input{}, nil }

// CoversRule is whether the scope covers what the rule itself raises.
func (m Matcher) CoversRule(uuid.UUID, Alert) bool { return false }

// InPlace is Match without the conditions.
func (m Matcher) InPlace(Alert) bool { return false }

// Reads is whether a condition is on the label.
func (m Matcher) Reads(string) bool { return false }

// NeedsLabels is whether the scope has conditions.
func (m Matcher) NeedsLabels() bool { return false }
