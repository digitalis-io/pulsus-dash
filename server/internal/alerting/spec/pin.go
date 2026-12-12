package spec

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
)

// Pin is AlertRulePin (#579, T16 §5.3): the board, and either an existing Panel with the rule's
// Refs to link or NewPanel.
type Pin struct {
	Board, Panel string
	Refs         []string
	NewPanel     bool
}

// tPin is the closed AlertRulePin.
var tPin = valueType{kind: kObject, shape: []field{{"board", true, tString}, {"panel", false, tString},
	{"refs", false, tStrings}, {"newPanel", false, tBool}}}

// pinRefsMax is the most refs a pin links.
const pinRefsMax = 4

// ParsePin validates a pin request body (#579 §3.6) and returns it, or a *ValidationError with
// pointers relative to the body, the first pass with a problem only: the raw and shape passes
// (rule.json.*; a value outside its schema, a board or panel off the uid pattern, refs not 1 to 4
// unique of A–D, or newPanel other than true, is rule.json.type at its pointer), then the body's
// own rules in order: both or neither of panel and newPanel ("" rule.pin.target.invalid), refs
// missing with a panel (/refs rule.pin.refs.required) or sent with newPanel (/refs
// rule.pin.refs.unexpected). The rules that need the rule or the board are the service's.
func ParsePin(body []byte) (Pin, error) {
	if f := checkRaw(body); f != nil {
		return Pin{}, &ValidationError{Fields: f}
	}
	if f := checkShape(body, tPin); f != nil {
		return Pin{}, &ValidationError{Fields: f}
	}
	var raw struct {
		Board    string   `json:"board"`
		Panel    *string  `json:"panel"`
		Refs     []string `json:"refs"`
		NewPanel *bool    `json:"newPanel"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return Pin{}, fmt.Errorf("rulespec: decode pin after the shape pass: %w", err)
	}
	v := &validator{}
	typ := func(pointer string) {
		if len(v.fields) < maxFieldErrors {
			v.fields = append(v.fields, FieldError{Pointer: pointer, MessageKey: keyType})
		}
	}
	if !uidPattern.MatchString(raw.Board) {
		typ("/board")
	}
	if raw.Panel != nil && !uidPattern.MatchString(*raw.Panel) {
		typ("/panel")
	}
	if raw.Refs != nil {
		if len(raw.Refs) == 0 || len(raw.Refs) > pinRefsMax {
			typ("/refs")
		}
		for j, r := range raw.Refs {
			if !slices.Contains(queryRefs, r) || slices.Contains(raw.Refs[:j], r) {
				typ("/refs/" + strconv.Itoa(j))
			}
		}
	}
	if raw.NewPanel != nil && !*raw.NewPanel {
		typ("/newPanel")
	}
	if len(v.fields) > 0 {
		return Pin{}, &ValidationError{Fields: v.fields}
	}
	p := Pin{Board: raw.Board, Refs: raw.Refs, NewPanel: raw.NewPanel != nil}
	if raw.Panel != nil {
		p.Panel = *raw.Panel
	}
	if err := CheckPinTarget(p, raw.Refs != nil); err != nil {
		return Pin{}, err
	}
	return p, nil
}

// CheckPinTarget is the body's own rules of a pin (ParsePin's last pass; the service asks it
// again): exactly one of Panel and NewPanel, refs with a panel and none with a new panel.
// refsSent reports whether the body had refs.
func CheckPinTarget(p Pin, refsSent bool) error {
	field := func(pointer, key string) error {
		return &ValidationError{Fields: []FieldError{{Pointer: pointer, MessageKey: "rule.pin." + key}}}
	}
	switch {
	case (p.Panel != "") == p.NewPanel:
		return field("", "target.invalid")
	case p.Panel != "" && !refsSent:
		return field("/refs", "refs.required")
	case p.NewPanel && refsSent:
		return field("/refs", "refs.unexpected")
	}
	return nil
}
