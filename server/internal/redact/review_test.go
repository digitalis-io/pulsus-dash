package redact

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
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

// TestOverlappingIdentifiers (review r2 R1-1): a valid candidate starting earlier never hides a
// later identifier's start; no identifier suffix survives.
func TestOverlappingIdentifiers(t *testing.T) {
	runCases(t, Default(), []applyCase{
		{"", "AB25 GB82WEST12345698765432", "[redacted-iban]"},
		{"", "4 4111111111111111", "[redacted-card]"},
		{"", "x 4 4111111111111111 y", "x [redacted-card] y"},
	})
	for _, v := range []string{"AB25 GB82WEST12345698765432", "4 4111111111111111"} {
		out, _ := Default().Apply("", v)
		for _, leak := range []string{"698765432", "5432", "1111"} {
			if strings.Contains(out, leak) {
				t.Errorf("%q → %q keeps %q", v, out, leak)
			}
		}
	}
}

// TestIPLeadingColon (review r2 R1-4): a single leading colon is a delimiter; a leading "::" is
// part of the address.
func TestIPLeadingColon(t *testing.T) {
	d := DefaultDoc()
	d.Detectors.IP = true
	runCases(t, mustCompile(t, d), []applyCase{
		{"", "host:2001:db8::1", "host:[redacted-ip]"},
		{"", "loopback ::1 up", "loopback [redacted-ip] up"},
		{"", "mapped ::ffff:10.0.0.1", "mapped [redacted-ip]"},
	})
}

// TestParseExactKeys (review r2 R1-5): property names must match exactly and appear once, at
// every level; a stored case variant fails closed.
func TestParseExactKeys(t *testing.T) {
	rule := `{"name":"a","match":"value","pattern":"x"}`
	cases := map[string]string{
		`{"schemaVersion":1,"rules":[` + rule + `],"RULES":null}`:                             "/RULES",
		`{"schemaVersion":1,"Rules":null}`:                                                    "/Rules",
		`{"schemaVersion":1,"rules":[],"rules":[]}`:                                           "/rules",
		`{"SchemaVersion":1}`:                                                                 "/SchemaVersion",
		`{"schemaVersion":1,"rules":[{"name":"a","Name":"b","match":"value","pattern":"x"}]}`: "/rules/0/Name",
		`{"schemaVersion":1,"rules":[{"name":"a","name":"b","match":"value","pattern":"x"}]}`: "/rules/0/name",
		`{"schemaVersion":1,"detectors":{"phone":true,"phone":false}}`:                        "/detectors/phone",
	}
	for doc, ptr := range cases {
		if got := check(doc); len(got) != 1 || got[0] != (FieldError{ptr, "redaction.schema.invalid"}) {
			t.Errorf("%s: %v, want [%s redaction.schema.invalid]", doc, got, ptr)
		}
	}
	l := newTestLoader(t, 0)
	_, err := l.PolicyFor(context.Background(), core.OrgID{9}, &fakeSource{answers: []answer{{2, `{"schemaVersion":1,"Rules":null}`, nil}}})
	if !errors.Is(err, ErrPolicy) {
		t.Errorf("stored case variant: %v, want ErrPolicy", err)
	}
}

// TestPatternNUL (review r2 New 2): a pattern with a NUL is refused at its pointer (Postgres
// jsonb could not store it).
func TestPatternNUL(t *testing.T) {
	got := check(`{"schemaVersion":1,"rules":[{"name":"a","match":"value","pattern":"x\u0000y"}]}`)
	if len(got) != 1 || got[0] != (FieldError{"/rules/0/pattern", "redaction.pattern.invalid"}) {
		t.Errorf("fields %v, want [/rules/0/pattern redaction.pattern.invalid]", got)
	}
}

// TestParseStoredBound (review r2 R1-6): a stored document's text may exceed the request limit
// (jsonb's spaces); its canonical size is what Validate checks.
func TestParseStoredBound(t *testing.T) {
	d := DefaultDoc()
	d.ProtectedKeys = []string{"k"}
	spaced := strings.Replace(string(d.Canonical()), ",", ","+strings.Repeat(" ", MaxDocBytes), 1)
	if _, err := Parse([]byte(spaced)); err == nil {
		t.Error("Parse accepted a request over the limit")
	}
	got, err := ParseStored([]byte(spaced))
	if err != nil || got.Validate() != nil {
		t.Errorf("ParseStored: %v", err)
	}
}

// TestIPFieldPrefix (review r3 New 1): a field name ending in hex letters before a colon does not
// hide the address after it.
func TestIPFieldPrefix(t *testing.T) {
	d := DefaultDoc()
	d.Detectors.IP = true
	runCases(t, mustCompile(t, d), []applyCase{
		{"", "node:2001:db8:0:0:0:0:0:1", "node:[redacted-ip]"},
		{"", "cafe:2001:db8:0:0:0:0:0:1 up", "cafe:[redacted-ip] up"},
		{"", "bad:beef:2001:db8:0:0:0:0:0:1", "bad:beef:[redacted-ip]"},
	})
}

// TestLenientDocExactNames (review r3 New 2): the repair view reads exact names only and keeps
// the stricter result of a repeated one.
func TestLenientDocExactNames(t *testing.T) {
	d := lenientDoc([]byte(`{"schemaVersion":1,"protectedKeys":["customer_id"],"protectedkeys":[],"PROTECTEDKEYS":["x"],` +
		`"protectedKeys":["tenant_ref"],"detectors":{"Phone":false,"ip":true},"rules":[{"name":"a","Name":"b","match":"value","pattern":"q"}]}`))
	if !reflect.DeepEqual(d.ProtectedKeys, []string{"customer_id", "tenant_ref"}) || !d.Detectors.Phone || !d.Detectors.IP ||
		len(d.Rules) != 1 || d.Rules[0] != (Rule{Name: "a", Match: "value", Pattern: "q"}) || d.SchemaVersion != 1 {
		t.Errorf("lenient view %+v", d)
	}
	if d := lenientDoc([]byte(`{"schemaVersion":1,"detectors":{"phone":false},"x":1}`)); d.Detectors.Phone {
		t.Error("an explicit phone:false became true")
	}
}

// TestExactKeysDeepNesting (review r3 New 3): deep nesting where the schema wants a scalar is
// refused at once, reading one token, with few allocations.
func TestExactKeysDeepNesting(t *testing.T) {
	deep := func(prefix, suffix string, n int) []byte {
		return []byte(prefix + strings.Repeat("[", n) + strings.Repeat("]", n) + suffix)
	}
	for _, c := range []struct {
		raw  []byte
		want string
	}{
		{deep(`{"schemaVersion":`, `}`, 30000), "/schemaVersion"},
		{deep(`{"schemaVersion":1,"protectedKeys":[`, `]}`, 30000), "/protectedKeys/0"},
		{deep(`{"schemaVersion":1,"rules":[{"name":`, `}]}`, 30000), "/rules/0/name"},
		{deep(`{"schemaVersion":1,"detectors":{"phone":`, `}}`, 30000), "/detectors/phone"},
	} {
		if fe := ExactKeys(c.raw, docShape); fe == nil || fe.Pointer != c.want {
			t.Errorf("%.40s…: %v, want %s", c.raw, fe, c.want)
		}
		if a := testing.AllocsPerRun(5, func() { ExactKeys(c.raw, docShape) }); a > 60 {
			t.Errorf("%.40s…: %.0f allocations, want few", c.raw, a)
		}
	}
	envelope := &Shape{Keys: map[string]*Shape{"policy": docShape, "values": {Array: true, Elem: &Shape{Keys: map[string]*Shape{"key": nil, "value": nil}}}}}
	if fe := ExactKeys(deep(`{"policy":{"rules":[{"pattern":`, `}]}}`, 300000), envelope); fe == nil || fe.Pointer != "/policy/rules/0/pattern" {
		t.Errorf("envelope: %v", fe)
	}
}

// TestIPColonRuns (review r4 New 1): a delimiter colon directly before a "::" address does not
// hide it.
func TestIPColonRuns(t *testing.T) {
	d := DefaultDoc()
	d.Detectors.IP = true
	runCases(t, mustCompile(t, d), []applyCase{
		{"", "host:::1", "host:[redacted-ip]"},
		{"", "::1", "[redacted-ip]"},
		{"", "a:::ffff:10.0.0.1", "a:[redacted-ip]"},
		{"", "up ::1, down :::2", "up [redacted-ip], down :[redacted-ip]"},
	})
}

// TestLenientDocNulls (review r4 New 2): a null in the stored document is no setting, so the
// default stands; an explicit false is kept.
func TestLenientDocNulls(t *testing.T) {
	d := lenientDoc([]byte(`{"schemaVersion":null,"detectors":{"phone":null,"ip":null},"protectedKeys":[null,"customer_id"],` +
		`"rules":[{"name":"a","match":null,"pattern":"q"}],"x":1}`))
	if !d.Detectors.Phone || d.Detectors.IP || d.SchemaVersion != 1 || !reflect.DeepEqual(d.ProtectedKeys, []string{"customer_id"}) ||
		len(d.Rules) != 1 || d.Rules[0] != (Rule{Name: "a", Pattern: "q"}) {
		t.Errorf("lenient view %+v", d)
	}
	if d := lenientDoc([]byte(`{"schemaVersion":1,"detectors":{"phone":false},"x":1}`)); d.Detectors.Phone {
		t.Error("an explicit phone:false became true")
	}
	if d := lenientDoc([]byte(`{"schemaVersion":1,"detectors":{"phone":null,"phone":false},"x":1}`)); d.Detectors.Phone {
		t.Error("phone:null then false became true")
	}
}

// TestIPPorts (review r5): a port after the address, dotted or with a colon, does not hide it.
func TestIPPorts(t *testing.T) {
	d := DefaultDoc()
	d.Detectors.IP = true
	runCases(t, mustCompile(t, d), []applyCase{
		{"", "192.0.2.1.443", "[redacted-ip].443"},
		{"", "2001:db8::1.443", "[redacted-ip].443"},
		{"", "10.0.0.1:8080", "[redacted-ip]:8080"},
		{"", "to 192.168.100.200.8443 now", "to [redacted-ip].8443 now"},
		{"", "via ::ffff:10.0.0.1.", "via [redacted-ip]."},
		{"", "mapped ::ffff:10.0.0.1:53", "mapped [redacted-ip]:53"},
		{"", "a:::ffff:10.0.0.1", "a:[redacted-ip]"},
		{"", "at 12:30:45", "at 12:30:45"},
		{"", "version 1.2.3", "version 1.2.3"},
	})
}

// TestIPLongRuns (review r5): long address-like runs stay near linear (each position is tried as
// an end once, with at most maxAddrText starts).
func TestIPLongRuns(t *testing.T) {
	d := DefaultDoc()
	d.Detectors.IP = true
	p := mustCompile(t, d)
	for _, v := range []string{strings.Repeat(":", MaxValueBytes), strings.Repeat("1:", MaxValueBytes/2), strings.Repeat("a.", MaxValueBytes/2),
		strings.Repeat("::1.", MaxValueBytes/4)} {
		start := time.Now()
		if _, err := p.Apply("", v); err != nil {
			t.Fatal(err)
		}
		if d := time.Since(start); d > 5*time.Second {
			t.Errorf("%.8q…: %v", v, d)
		}
	}
}
