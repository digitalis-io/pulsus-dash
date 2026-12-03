package spec

import (
	"encoding/json"
	"fmt"

	boardspec "github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// CheckEnvelope checks a whole request body of POST or PUT /alerting/rules (AlertRuleWrite): the
// raw pass, then exactly one object {"spec": …} with no other, repeated or wrongly cased key and
// no trailing data. The spec's own value is not inspected; Parse checks it, with pointers
// relative to the spec. Pointers here are relative to the body.
func CheckEnvelope(body []byte) []FieldError {
	if f := checkRaw(body); f != nil {
		return f
	}
	return checkShape(body, tEnvelope)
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
// newer than SchemaVersion is ErrSchemaTooNew.
func Decode(raw []byte, schemaVersion int64) (Rule, error) {
	if schemaVersion > SchemaVersion {
		return Rule{}, fmt.Errorf("%w: %d > %d", ErrSchemaTooNew, schemaVersion, SchemaVersion)
	}
	var r Rule
	if err := json.Unmarshal(raw, &r); err != nil {
		return Rule{}, fmt.Errorf("rulespec: decode stored spec: %w", err)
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

// ParsePreview is a stub until #528's preview route lands.
func ParsePreview(raw []byte) (Rule, error) {
	return Rule{}, &ValidationError{Fields: []FieldError{{Pointer: "", MessageKey: keyInvalid}}}
}
