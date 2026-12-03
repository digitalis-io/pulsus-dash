package redact

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// check is Parse, then Validate: the field errors of raw (nil when it is valid).
func check(raw string) []FieldError {
	d, err := Parse([]byte(raw))
	if err == nil {
		err = d.Validate()
	}
	if err == nil {
		return nil
	}
	var ve *ValidationError
	if !errors.As(err, &ve) {
		return []FieldError{{Pointer: "?", MessageKey: err.Error()}}
	}
	return ve.Fields
}

func docWithRules(rules ...string) string {
	return `{"schemaVersion":1,"rules":[` + strings.Join(rules, ",") + `]}`
}

func rule(name, match, pattern string) string {
	return fmt.Sprintf(`{"name":%q,"match":%q,"pattern":%q}`, name, match, pattern)
}

func keysDoc(keys ...string) string {
	q := make([]string, len(keys))
	for i, k := range keys {
		q[i] = fmt.Sprintf("%q", k)
	}
	return `{"schemaVersion":1,"protectedKeys":[` + strings.Join(q, ",") + `]}`
}

// TestValidateRejects (T18-024): each §3.4 limit refuses its document with exactly its pointer
// and message key.
func TestValidateRejects(t *testing.T) {
	many := func(n int, f func(i int) string) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = f(i)
		}
		return out
	}
	heavy := `[a-z]{900}[0-9]{900}`
	cases := []struct {
		name, doc string
		want      FieldError
	}{
		{"size", `{"schemaVersion":1}` + strings.Repeat(" ", MaxDocBytes), FieldError{"", "redaction.size.exceeded"}},
		{"not json", `[`, FieldError{"", "redaction.schema.invalid"}},
		{"two values", `{"schemaVersion":1} {}`, FieldError{"", "redaction.schema.invalid"}},
		{"unknown field", `{"schemaVersion":1,"extra":1}`, FieldError{"/extra", "redaction.schema.invalid"}},
		{"schema version", `{"schemaVersion":99}`, FieldError{"/schemaVersion", "redaction.schema.invalid"}},
		{"no schema version", `{}`, FieldError{"/schemaVersion", "redaction.schema.invalid"}},
		{"detector", `{"schemaVersion":1,"detectors":{"sms":true}}`, FieldError{"/detectors/sms", "redaction.detector.unknown"}},
		{"keys", keysDoc(many(257, func(i int) string { return fmt.Sprintf("k%d", i) })...), FieldError{"/protectedKeys", "redaction.keys.too_many"}},
		{"key shape", keysDoc("ok", "bad key"), FieldError{"/protectedKeys/1", "redaction.key.invalid"}},
		{"key duplicate", keysDoc("Customer_ID", "customer_id"), FieldError{"/protectedKeys/1", "redaction.key.duplicate"}},
		{"rules", docWithRules(many(65, func(i int) string { return rule(fmt.Sprintf("r%d", i), "value", "x") })...), FieldError{"/rules", "redaction.rules.too_many"}},
		{"name", docWithRules(rule("Bad", "value", "x")), FieldError{"/rules/0/name", "redaction.rule.name.invalid"}},
		{"name duplicate", docWithRules(rule("a", "value", "x"), rule("a", "key", "y")), FieldError{"/rules/1/name", "redaction.rule.name.duplicate"}},
		{"match", docWithRules(rule("a", "both", "x")), FieldError{"/rules/0/match", "redaction.rule.match.invalid"}},
		{"pattern length", docWithRules(rule("a", "value", strings.Repeat("x", 513))), FieldError{"/rules/0/pattern", "redaction.pattern.too_long"}},
		{"pattern syntax", docWithRules(rule("a", "value", "(?=a)")), FieldError{"/rules/0/pattern", "redaction.pattern.invalid"}},
		{"pattern size", docWithRules(rule("a", "value", "[a-z]{999}[0-9]{999}[A-Z]{999}")), FieldError{"/rules/0/pattern", "redaction.pattern.too_complex"}},
		{"matches empty", docWithRules(rule("a", "value", "a*")), FieldError{"/rules/0/pattern", "redaction.pattern.matches_empty"}},
		{"total size", docWithRules(many(23, func(i int) string { return rule(fmt.Sprintf("h%d", i), "value", heavy) })...), FieldError{"/rules", "redaction.total.too_complex"}},
	}
	for _, c := range cases {
		got := check(c.doc)
		if len(got) != 1 || got[0] != c.want {
			t.Errorf("%s: fields %v, want exactly [%v]", c.name, got, c.want)
		}
	}
	// A built-in key repeated is a no-op, and the example document is valid.
	if got := check(keysDoc("password", "customer_id")); got != nil {
		t.Errorf("built-in key: fields %v, want none", got)
	}
	// Several refusals come back together, ordered by pointer.
	got := check(`{"schemaVersion":1,"protectedKeys":["bad key"],"rules":[` + rule("b", "value", "a*") + "," + rule("Bad", "both", "x") + `]}`)
	want := []FieldError{{"/protectedKeys/0", "redaction.key.invalid"}, {"/rules/0/pattern", "redaction.pattern.matches_empty"},
		{"/rules/1/match", "redaction.rule.match.invalid"}, {"/rules/1/name", "redaction.rule.name.invalid"}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("several: %v, want %v", got, want)
	}
}

// TestDocCanonical: keys lower-cased, deduplicated and sorted; absent detectors take their
// defaults; rules keep their order.
func TestDocCanonical(t *testing.T) {
	d, err := Parse([]byte(`{"schemaVersion":1,"protectedKeys":["Zeta","alpha"],"rules":[` + rule("z", "value", "q") + "," + rule("a", "key", "^k") + `]}`))
	if err != nil {
		t.Fatal(err)
	}
	want := `{"schemaVersion":1,"detectors":{"phone":true,"ip":false},"protectedKeys":["alpha","zeta"],` +
		`"rules":[{"name":"z","match":"value","pattern":"q"},{"name":"a","match":"key","pattern":"^k"}]}`
	if got := string(d.Canonical()); got != want {
		t.Errorf("Canonical = %s\nwant %s", got, want)
	}
	if got := string(DefaultDoc().Canonical()); got != `{"schemaVersion":1,"detectors":{"phone":true,"ip":false},"protectedKeys":[],"rules":[]}` {
		t.Errorf("DefaultDoc().Canonical() = %s", got)
	}
}
