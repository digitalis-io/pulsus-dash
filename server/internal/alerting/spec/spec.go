package spec

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	boardspec "github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// CheckEnvelope checks a whole request body of PUT /alerting/rules/{uid} (AlertRuleWrite): the
// raw pass, then exactly one object {"spec": …} with no other, repeated or wrongly cased key and
// no trailing data. The spec's own value is not inspected; Parse checks it, with pointers
// relative to the spec. Pointers here are relative to the body.
func CheckEnvelope(body []byte) []FieldError {
	if f := checkRaw(body); f != nil {
		return f
	}
	return checkShape(body, tEnvelope)
}

// CheckCreateEnvelope is CheckEnvelope for POST /alerting/rules (AlertRuleCreate), {"uid": "…", "spec": …} with uid optional.
func CheckCreateEnvelope(body []byte) []FieldError {
	if f := checkRaw(body); f != nil {
		return f
	}
	return checkShape(body, tCreate)
}

// Parse validates a spec (the raw pass, the shape pass, then the rules pass; each stops the
// later ones) and returns it decoded, or a *ValidationError.
func Parse(raw []byte) (Rule, error) {
	if f := checkRaw(raw); f != nil {
		return Rule{}, &ValidationError{Fields: f}
	}
	if f := checkShape(raw, tRule); f != nil {
		return Rule{}, &ValidationError{Fields: f}
	}
	var r Rule
	if err := json.Unmarshal(raw, &r); err != nil {
		// The shape pass admits only what decodes; this is a defect, not the caller's error.
		return Rule{}, fmt.Errorf("rulespec: decode after the shape pass: %w", err)
	}
	if f := validate(&r); len(f) > 0 {
		return Rule{}, &ValidationError{Fields: f}
	}
	return r, nil
}

// Decode reads a stored spec (canonical JSON written by Canonical) at schemaVersion: a version
// newer than SchemaVersion is ErrSchemaTooNew. The policies keepLast and ok that noData once had
// read as absent.
func Decode(raw []byte, schemaVersion int64) (Rule, error) {
	if schemaVersion > SchemaVersion {
		return Rule{}, fmt.Errorf("%w: %d > %d", ErrSchemaTooNew, schemaVersion, SchemaVersion)
	}
	var r Rule
	if err := json.Unmarshal(raw, &r); err != nil {
		return Rule{}, fmt.Errorf("rulespec: decode stored spec: %w", err)
	}
	if r.NoData != nil && slices.Contains([]string{"keepLast", "ok"}, *r.NoData) {
		r.NoData = nil
	}
	return r, nil
}

// Canonical is the canonical JSON of r (internal/spec.Canonical of the marshalled rule): keys
// sorted, absent and empty optional members omitted, so [] links and {} labels are not stored.
func Canonical(r Rule) ([]byte, error) {
	b, err := json.Marshal(r)
	if err != nil {
		return nil, fmt.Errorf("rulespec: canonical: %w", err)
	}
	return boardspec.Canonical(b)
}

// ContentHash is the SHA-256 of a canonical spec (alert_rule_versions.content_hash).
func ContentHash(canon []byte) [32]byte { return boardspec.ContentHash(canon) }

// DurationSeconds is a duration of the interval, for, keepFiringFor or over pattern in seconds
// ("0" is 0). It reads only a duration the rules pass accepted; it is the rules pass's own
// conversion, exported for internal/alertcore.
func DurationSeconds(d string) int64 { return seconds(d) }

// previewPlaceholders are the members a preview draft lacks (#528 §3.6 step 2): fixed values the
// rules pass accepts, so every other check runs on the draft as a save would.
const previewPlaceholders = `"title":"preview","ownerTeam":"preview","severity":"SEV4","for":"0"`

// ParsePreview validates the draft of a rule preview (OpenAPI AlertRulePreviewDraft, #528 §3.6
// step 2) and returns it as a rule: the raw pass on the draft's bytes, the shape pass of the
// closed draft (kind, queries, condition {ref}, interval; optional tenant, vars, varAll, filters,
// fanOut), then the draft's members in document order with the placeholders and the condition
// written as the tick's (`threshold` above 0 on the ref; an `absence` kind `noData` over 1m)
// through Parse with all its passes. Pointers are relative to the draft; a *ValidationError
// otherwise.
func ParsePreview(raw []byte) (Rule, error) {
	if f := checkRaw(raw); f != nil {
		return Rule{}, &ValidationError{Fields: f}
	}
	if f := checkShape(raw, tPreviewDraft); f != nil {
		return Rule{}, &ValidationError{Fields: f}
	}
	doc, err := previewDocument(raw)
	if err != nil {
		// The shape pass admits only what this walk reads; this is a defect, not the caller's error.
		return Rule{}, fmt.Errorf("rulespec: preview draft after the shape pass: %w", err)
	}
	return Parse(doc)
}

// previewDocument is the rule spec of a shape-clean draft: its members in document order, the
// condition replaced, then the placeholders.
func previewDocument(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if _, err := dec.Token(); err != nil { // '{'
		return nil, err
	}
	var kind string
	var ref json.RawMessage
	out := []byte{'{'}
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, err
		}
		key, ok := tok.(string)
		if !ok {
			return nil, errors.New("rulespec: a key that is not a string")
		}
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, err
		}
		switch key {
		case "kind":
			if err := json.Unmarshal(v, &kind); err != nil {
				return nil, err
			}
		case "condition":
			var c struct {
				Ref json.RawMessage `json:"ref"`
			}
			if err := json.Unmarshal(v, &c); err != nil {
				return nil, err
			}
			ref = c.Ref
			continue
		}
		k, err := json.Marshal(key)
		if err != nil {
			return nil, err
		}
		out = append(append(append(append(out, k...), ':'), v...), ',')
	}
	cond := `{"type":"threshold","ref":` + string(ref) + `,"op":"above","value":0}`
	if kind == "absence" {
		cond = `{"type":"noData","ref":` + string(ref) + `,"over":"1m"}`
	}
	out = append(out, `"condition":`...)
	out = append(out, cond...)
	out = append(out, ',')
	out = append(out, previewPlaceholders...)
	return append(out, '}'), nil
}
