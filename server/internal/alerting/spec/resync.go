package spec

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
)

// ResyncExpect is AlertRuleResync's expect (#674 §3.1, T16 §5.3): the board head version and the
// panel hash the caller compared, which a drifted link's re-sync must still find on the board.
type ResyncExpect struct {
	BoardVersion int64
	PanelHash    string
}

// panelHashPattern is a query hash as the drift route answers it.
var panelHashPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// tResync is the closed AlertRuleResync: an optional expect of both members.
var tResync = valueType{kind: kObject, shape: []field{{"expect", false, valueType{kind: kObject, shape: []field{
	{"boardVersion", true, valueType{kind: kInt, min: "1", keyNotInt: keyType, keyRange: keyType}},
	{"panelHash", true, tString}}}}}}

// ParseResync validates a re-sync request body (#674 §3.1) and returns its expect: nil for an
// empty body (only whitespace) or one without expect, the unconditional re-sync of #579. Else a
// *ValidationError with pointers relative to the body, the first pass with a problem only: the raw
// and shape passes (rule.json.*; a boardVersion that is not an integer ≥ 1 is rule.json.type),
// then a panelHash off ^sha256:[0-9a-f]{64}$ (/expect/panelHash rule.json.type).
func ParseResync(body []byte) (*ResyncExpect, error) {
	if len(bytes.TrimSpace(body)) == 0 {
		return nil, nil //nolint:nilnil // no body is no expectation, not an error
	}
	if f := checkRaw(body); f != nil {
		return nil, &ValidationError{Fields: f}
	}
	if f := checkShape(body, tResync); f != nil {
		return nil, &ValidationError{Fields: f}
	}
	var raw struct {
		Expect *struct {
			BoardVersion int64  `json:"boardVersion"`
			PanelHash    string `json:"panelHash"`
		} `json:"expect"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, fmt.Errorf("rulespec: decode re-sync after the shape pass: %w", err)
	}
	if raw.Expect == nil {
		return nil, nil //nolint:nilnil // a body without expect is no expectation
	}
	if !panelHashPattern.MatchString(raw.Expect.PanelHash) {
		return nil, &ValidationError{Fields: []FieldError{{Pointer: "/expect/panelHash", MessageKey: keyType}}}
	}
	return &ResyncExpect{BoardVersion: raw.Expect.BoardVersion, PanelHash: raw.Expect.PanelHash}, nil
}
