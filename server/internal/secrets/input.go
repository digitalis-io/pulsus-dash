package secrets

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"
	"unicode/utf8"
)

// Op is what one SecretInput does to its field.
type Op uint8

// The operations: keep the stored value (or nothing), set or replace it, clear it.
const (
	OpKeep Op = iota
	OpSet
	OpClear
)

// maxValue bounds a value in bytes (SecretValue.maxLength; the ciphertext CHECK allows it plus
// the tag).
const maxValue = 16384

// Input decodes one SecretInput (§3.4): absent (the zero value), {"keep":true} or any
// SecretStatus echo ({"set":true,…} keeps the stored value; {"set":false,…} creates and deletes
// nothing) is OpKeep; {"value": 1..16384 bytes of UTF-8 without U+0000} is OpSet; null is OpClear;
// anything else is secret.invalid_form. Errors never carry the value. The value is zeroed by
// ApplyAll once sealed.
type Input struct {
	op    Op
	value []byte
	// noLast4: the sealed row keeps no last4 (SystemValue, WithoutLast4).
	noLast4 bool
}

// SystemValue is an OpSet input for a system-owned secret, such as an organisation's key: the
// value is taken as is (not decoded from JSON; it must still be 1 to 16384 bytes) and its row
// keeps no last4, so no part of the key is stored in clear. User secrets keep their last4.
func SystemValue(v []byte) Input {
	return Input{op: OpSet, value: v, noLast4: true}
}

// WithoutLast4 is in, sealed without last4: for a user secret whose last characters are themselves a
// credential (#755: a URL that ends in its signature).
func (in Input) WithoutLast4() Input {
	in.noLast4 = true
	return in
}

// Op is the decoded operation.
func (in Input) Op() Op { return in.op }

// String prints the operation only: an Input never prints its value.
func (in Input) String() string {
	switch in.op {
	case OpSet:
		return "set([redacted])"
	case OpClear:
		return "clear"
	default:
		return "keep"
	}
}

// GoString is String.
func (in Input) GoString() string { return in.String() }

// Format prints String for every verb.
func (in Input) Format(f fmt.State, _ rune) { _, _ = f.Write([]byte(in.String())) }

// LogValue is String.
func (in Input) LogValue() slog.Value { return slog.StringValue(in.String()) }

func invalid(key string) error { return &InputError{Key: key} }

// UnmarshalJSON decodes b as a SecretInput.
func (in *Input) UnmarshalJSON(b []byte) error {
	b = bytes.TrimSpace(b)
	if string(b) == "null" {
		*in = Input{op: OpClear}
		return nil
	}
	var obj map[string]json.RawMessage
	if len(b) == 0 || b[0] != '{' || json.Unmarshal(b, &obj) != nil {
		return invalid("secret.invalid_form")
	}
	if raw, ok := obj["value"]; ok {
		if len(obj) != 1 {
			return invalid("secret.invalid_form")
		}
		v, err := decodeValue(raw)
		if err != nil {
			return err
		}
		*in = Input{op: OpSet, value: v}
		return nil
	}
	if raw, ok := obj["keep"]; ok {
		if len(obj) != 1 || string(bytes.TrimSpace(raw)) != "true" {
			return invalid("secret.invalid_form")
		}
		*in = Input{op: OpKeep}
		return nil
	}
	if !statusEcho(obj) {
		return invalid("secret.invalid_form")
	}
	*in = Input{op: OpKeep}
	return nil
}

// statusEcho reports whether obj is a SecretStatus: set (boolean, required), last4 (1 to 4
// characters) and rotated_at (RFC 3339), nothing else.
func statusEcho(obj map[string]json.RawMessage) bool {
	// json.Unmarshal accepts null for a bool, so the literal is checked first.
	var set bool
	if raw, ok := obj["set"]; !ok || string(bytes.TrimSpace(raw)) == "null" || json.Unmarshal(raw, &set) != nil {
		return false
	}
	for k, raw := range obj {
		switch k {
		case "set":
		case "last4":
			var s string
			if json.Unmarshal(raw, &s) != nil || utf8.RuneCountInString(s) < 1 || utf8.RuneCountInString(s) > 4 {
				return false
			}
		case "rotated_at":
			var s string
			if json.Unmarshal(raw, &s) != nil {
				return false
			}
			if _, err := time.Parse(time.RFC3339Nano, s); err != nil {
				return false
			}
		default:
			return false
		}
	}
	return true
}

// decodeValue decodes a JSON string value. The raw text is checked for UTF-8 first, because the
// decoder replaces invalid bytes with U+FFFD.
func decodeValue(raw json.RawMessage) ([]byte, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '"' {
		return nil, invalid("secret.invalid_form")
	}
	if !utf8.Valid(raw) {
		return nil, invalid("secret.not_utf8")
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return nil, invalid("secret.invalid_form")
	}
	switch {
	case len(s) == 0:
		return nil, invalid("secret.empty")
	case len(s) > maxValue:
		return nil, invalid("secret.too_long")
	case !utf8.ValidString(s):
		return nil, invalid("secret.not_utf8")
	case bytes.IndexByte([]byte(s), 0) >= 0:
		return nil, invalid("secret.value.nul")
	}
	return []byte(s), nil
}
