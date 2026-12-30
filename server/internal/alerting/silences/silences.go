// Package silences is what a silence matches and when it holds (ALR-077, ALR-078, ADR-0098): its scope and its
// schedule as they are sent, the exact windows a schedule stands for, and what becomes of them when a person ends
// or changes a silence. It does no I/O. A silence only ever holds messages back: evaluation, states and history go on.
package silences

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The codes of what is refused.
const (
	CodeSchema     = "silence.schema.invalid"
	CodeEmpty      = "silence.scope.empty"
	CodeMasked     = "silence.label.masked"
	CodeEndMissing = "silence.end.missing"
	CodeTooLong    = "silence.too_long"
	CodeTooFar     = "silence.too_far"
	CodeTimesEqual = "silence.times_equal"
	CodeZone       = "silence.zone"
	CodeNoWindow   = "silence.no_window"
	CodeRepeats    = "silence.repeats"
	CodeLimit      = "silence.limit"
)

// Error is a refused scope or schedule: its code and the JSON pointer, inside the scope or the schedule, of what it is about.
type Error struct{ Code, Pointer string }

func (e *Error) Error() string { return strings.TrimSpace(e.Code + " " + e.Pointer) }

func refuse(code, pointer string) error { return &Error{Code: code, Pointer: pointer} }

// decode reads raw into v strictly: a member unknown, repeated or in another case, a null and a value of the wrong type
// are refused. A null isn't read as absent, because a part of a scope that goes missing makes the silence wider.
func decode(raw []byte, sh *redact.Shape, v any) error {
	if fe := redact.ExactKeys(raw, sh); fe != nil {
		return refuse(CodeSchema, fe.Pointer)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if s, ok := tok.(string); err != nil || tok == nil || (ok && strings.IndexByte(s, 0) >= 0) {
			return refuse(CodeSchema, "")
		}
	}
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) {
		return refuse(CodeSchema, "")
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return refuse(CodeSchema, "")
	}
	return nil
}
