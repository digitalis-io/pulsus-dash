package redact

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// TestCardIBANBoundaries (review r1 #1): a card or IBAN next to other words or numbers is still
// found when the longest candidate fails its check; the identifier disappears and the text
// around it is kept.
func TestCardIBANBoundaries(t *testing.T) {
	runCases(t, Default(), []applyCase{
		{"", "GB82 WEST 1234 5698 7654 32 REF", "[redacted-iban] REF"},
		{"", "GB82WEST12345698765432 REF 7", "[redacted-iban] REF 7"},
		{"", "iban GB82 WEST 1234 5698 7654 32 AB12 note", "iban [redacted-iban] AB12 note"},
		{"", "AB12 GB82 WEST 1234 5698 7654 32", "AB12 [redacted-iban]"},
		{"", "GB82WEST12345698765432REF", "[redacted-iban]REF"},
		{"", "card 4111 1111 1111 1111 22 due", "card [redacted-card] 22 due"},
		{"", "card 4111111111111111 7", "card [redacted-card] 7"},
		{"", "12 4111-1111-1111-1111 qty 3", "12 [redacted-card] qty 3"},
		{"", "4111 1111 1111 1111 5500 0000 0000 0004", "[redacted-card] [redacted-card]"},
		{"", "41111111111111112", "[redacted-card]2"},
		{"", "4111111111111112", "4111111111111112"},
		{"", "ts=1733212345678123", "ts=1733212345678123"},
	})
}

// TestApplyMemoryBounded (review r1 #3): with the most rules, each matching every byte of the
// value, what Apply holds stays bounded by the value's length, not rules × matches. (8 KiB keeps
// the race build quick; the bound is per byte, so the largest value scales it linearly.)
func TestApplyMemoryBounded(t *testing.T) {
	d := DefaultDoc()
	for i := range maxRules {
		d.Rules = append(d.Rules, Rule{Name: fmt.Sprintf("r%d", i), Match: "value", Pattern: "a"})
	}
	p := mustCompile(t, d)
	value := strings.Repeat("a", 8192)
	union, peak := 0, 0
	retainHook = func(n int) {
		if n == 5*len(value) {
			union = n
			return
		}
		peak = max(peak, n)
	}
	t.Cleanup(func() { retainHook = nil })
	out, err := p.Apply("", value)
	if err != nil || out != "[redacted-r0]" {
		t.Fatalf("Apply = %.30q, %v; want one [redacted-r0]", out, err)
	}
	if limit := 5*len(value) + (len(value)+1)*matchBytes; union+peak > limit {
		t.Errorf("held %d bytes (union %d, one pattern's matches %d), want at most %d", union+peak, union, peak, limit)
	}
	// The old span list alone would have been rules × matches × 24 bytes.
	if old := maxRules * len(value) * 24; union+peak >= old/16 {
		t.Errorf("held %d bytes, not far below the %d of a span per match", union+peak, old)
	}
}

// TestIPPunctuation (review r1 #4): prose punctuation around an address does not hide it.
func TestIPPunctuation(t *testing.T) {
	d := DefaultDoc()
	d.Detectors.IP = true
	runCases(t, mustCompile(t, d), []applyCase{
		{"", "host 10.0.0.1.", "host [redacted-ip]."},
		{"", "hosts 10.0.0.1, 10.0.0.2; done", "hosts [redacted-ip], [redacted-ip]; done"},
		{"", "addr [2001:db8::1]:443", "addr [[redacted-ip]]:443"},
		{"", "addr fe80::1, then", "addr [redacted-ip], then"},
		{"", "via ::ffff:10.0.0.1.", "via [redacted-ip]."},
		{"", "at 2001:db8::7:", "at [redacted-ip]:"},
		{"", "version 1.2.3", "version 1.2.3"},
	})
}

// TestKeyRuleZeroWidth (review r1 #8): a key rule matching with zero width (\b) masks the whole
// value; a value rule's empty matches mask nothing.
func TestKeyRuleZeroWidth(t *testing.T) {
	p := mustCompile(t, rulesDoc(Rule{Name: "any-key", Match: "key", Pattern: `\b`}, Rule{Name: "edges", Match: "value", Pattern: `\b`}))
	runCases(t, p, []applyCase{
		{"region", "eu-west", "[redacted]"},
		{"", "eu-west", "eu-west"},
	})
}

// TestAuditDiffReorder (review r1 #7): reordering rules can change the mask at a shared start,
// and the audit diff names the reordered rules.
func TestAuditDiffReorder(t *testing.T) {
	a := Rule{Name: "short", Match: "value", Pattern: "CUST"}
	b := Rule{Name: "long", Match: "value", Pattern: "CUST-[0-9]{6}"}
	c := Rule{Name: "other", Match: "value", Pattern: "ZZZ"}
	before, after := rulesDoc(a, b, c), rulesDoc(b, a, c)
	o1, _ := mustCompile(t, before).Apply("", "CUST-123456")
	o2, _ := mustCompile(t, after).Apply("", "CUST-123456")
	if o1 != "[redacted-short]" || o2 != "[redacted-long]" {
		t.Fatalf("masks %q then %q, want the reorder to change it", o1, o2)
	}
	raw, err := auditDiff(1, 2, before, after)
	if err != nil {
		t.Fatal(err)
	}
	var diff struct {
		Rules map[string][]string `json:"rules"`
	}
	if err := json.Unmarshal(raw, &diff); err != nil {
		t.Fatal(err)
	}
	want := map[string][]string{"added": {}, "removed": {}, "changed": {}, "reordered": {"long", "short"}}
	if !reflect.DeepEqual(diff.Rules, want) {
		t.Errorf("rules diff %v, want %v", diff.Rules, want)
	}
}

// TestParseNulls (review r1 #5): an explicit null is refused with its pointer, never read as a
// default; the loader fails closed on a stored document with one.
func TestParseNulls(t *testing.T) {
	cases := map[string]string{
		`{"schemaVersion":1,"detectors":{"phone":null}}`:                        "/detectors/phone",
		`{"schemaVersion":1,"detectors":null}`:                                  "/detectors",
		`{"schemaVersion":1,"protectedKeys":null}`:                              "/protectedKeys",
		`{"schemaVersion":1,"protectedKeys":["a",null]}`:                        "/protectedKeys/1",
		`{"schemaVersion":1,"rules":null}`:                                      "/rules",
		`{"schemaVersion":1,"rules":[null]}`:                                    "/rules/0",
		`{"schemaVersion":1,"rules":[{"name":"a","match":null,"pattern":"x"}]}`: "/rules/0/match",
		`{"schemaVersion":null}`:                                                "/schemaVersion",
	}
	for doc, ptr := range cases {
		got := check(doc)
		if len(got) != 1 || got[0] != (FieldError{ptr, "redaction.schema.invalid"}) {
			t.Errorf("%s: %v, want [%s redaction.schema.invalid]", doc, got, ptr)
		}
		if _, err := compileDoc([]byte(doc)); err == nil {
			t.Errorf("%s: the loader would compile it", doc)
		}
	}
}

// TestCanonicalSize (review r1 #6): a compact request under the limit whose canonical (stored)
// form is over it is refused as too large.
func TestCanonicalSize(t *testing.T) {
	doc := func(keyLen, fill int) string {
		var keys, rules []string
		for i := range maxKeys {
			keys = append(keys, fmt.Sprintf("%q", fmt.Sprintf("k%03d_%s", i, strings.Repeat("x", keyLen))))
		}
		for i := range 63 {
			rules = append(rules, fmt.Sprintf(`{"name":"r%d","match":"value","pattern":%q}`, i, strings.Repeat("q", 500)))
		}
		rules = append(rules, fmt.Sprintf(`{"name":"fill","match":"value","pattern":%q}`, strings.Repeat("z", fill)))
		return `{"schemaVersion":1,"protectedKeys":[` + strings.Join(keys, ",") + `],"rules":[` + strings.Join(rules, ",") + `]}`
	}
	// Shorten the keys until the last rule's pattern can bring the request to 20 bytes under
	// the limit.
	keyLen, fill := 115, 0
	for ; keyLen > 0; keyLen-- {
		if fill = 1 + MaxDocBytes - 20 - len(doc(keyLen, 1)); fill >= 1 && fill <= maxPatternBytes {
			break
		}
	}
	raw := doc(keyLen, fill)
	if len(raw) > MaxDocBytes || fill < 1 || fill > maxPatternBytes {
		t.Fatalf("fixture: %d bytes, fill %d", len(raw), fill)
	}
	d, err := Parse([]byte(raw))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	err = d.Validate()
	ve, ok := err.(*ValidationError)
	if !ok || !ve.TooLarge() || len(d.Canonical()) <= MaxDocBytes {
		t.Errorf("Validate = %v (canonical %d bytes); want redaction.size.exceeded", err, len(d.Canonical()))
	}
}
