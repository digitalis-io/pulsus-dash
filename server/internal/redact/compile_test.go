package redact

import (
	"errors"
	"strings"
	"testing"
)

// s36 is a synthetic GitHub-style token: ghp_ and 36 × a.
var s36 = "ghp_" + strings.Repeat("a", 36)

type applyCase struct{ key, value, want string }

func runCases(t *testing.T, p Policy, cases []applyCase) {
	t.Helper()
	for _, c := range cases {
		got, err := p.Apply(c.key, c.value)
		if err != nil {
			t.Errorf("Apply(%q, %q): %v", c.key, c.value, err)
			continue
		}
		if got != c.want {
			t.Errorf("Apply(%q, %q) = %q, want %q", c.key, c.value, got, c.want)
		}
	}
}

// TestDefaultFloor (T18-024): the built-in floor masks secret-named keys, e-mail addresses, cards,
// IBANs, secrets and phone numbers, and leaves look-alikes alone.
func TestDefaultFloor(t *testing.T) {
	runCases(t, Default(), []applyCase{
		{"owner", "ops@example.test", "[redacted-email]"},
		{"Token", "x", "[redacted]"},
		{"", "card 4111 1111 1111 1111", "card [redacted-card]"},
		{"", "GB82WEST12345698765432", "[redacted-iban]"},
		{"", "id AKIAZZZZZZZZZZZZZZZZ", "id [redacted-secret]"},
		{"", "with pulsus_sa_" + strings.Repeat("a", 49) + ", pulsus_pat_" + strings.Repeat("a", 49), "with [redacted-secret], [redacted-secret]"},
		{"", "pulsus_sa_production", "pulsus_sa_production"},
		{"", s36, "[redacted-secret]"},
		{"", "password=Zq8vT2mL9xR4kP7w", "password=[redacted-secret]"},
		{"", "call +44 20 7946 0958", "call [redacted-phone]"},
		{"", "host 10.0.0.1", "host 10.0.0.1"},
		{"", "ts=1733212345678123", "ts=1733212345678123"},
		{"", "4111111111111112", "4111111111111112"},
		{"", "token=aaaaaaaaaaaaaaaa", "token=aaaaaaaaaaaaaaaa"},
	})
}

// sampleDoc is the §3.4 example document with ip on.
func sampleDoc(t *testing.T) Doc {
	t.Helper()
	d, err := Parse([]byte(`{"schemaVersion":1,"detectors":{"phone":true,"ip":true},"protectedKeys":["customer_id","user.email"],
		"rules":[{"name":"customer-ref","match":"value","pattern":"CUST-[0-9]{6}"},{"name":"internal-hdr","match":"key","pattern":"^x-internal-"}]}`))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	return d
}

func mustCompile(t *testing.T, d Doc) Policy {
	t.Helper()
	p, err := Compile(d)
	if err != nil {
		t.Fatalf("Compile: %v", err)
	}
	return p
}

// TestCompileTenantRules (T16-019, T18-024): protected keys (any case), value and key rules and
// the ip detector apply on top of the floor.
func TestCompileTenantRules(t *testing.T) {
	runCases(t, mustCompile(t, sampleDoc(t)), []applyCase{
		{"Customer_ID", "C-1", "[redacted]"},
		{"note", "see CUST-123456", "see [redacted-customer-ref]"},
		{"x-internal-db", "a", "[redacted]"},
		{"", "10.0.0.1", "[redacted-ip]"},
		{"password", "x", "[redacted]"},
		{"", "a@b.io", "[redacted-email]"},
	})
}

// TestApplyOversize (T16-019): a value over 64 KiB is masked whole.
func TestApplyOversize(t *testing.T) {
	runCases(t, Default(), []applyCase{{"", strings.Repeat("x", MaxValueBytes+1), MaskOversize}})
}

func rulesDoc(rules ...Rule) Doc {
	d := DefaultDoc()
	d.Rules = rules
	return d
}

// TestApplyOverlappingRules (T18-024): spans found on the original value are merged, so an
// earlier rule cannot hide part of a later one's match.
func TestApplyOverlappingRules(t *testing.T) {
	p := mustCompile(t, rulesDoc(Rule{Name: "first", Match: "value", Pattern: "CUST"},
		Rule{Name: "cust-id", Match: "value", Pattern: "CUST-[0-9]{6}"}))
	runCases(t, p, []applyCase{
		{"", "id CUST-123456 x", "id [redacted-first] x"},
		{"", "a@b.ioCUST-000001", "[redacted-email]"},
	})
}

// TestApplyOutputBudget (T16-019): the output never grows past 64 KiB; past it the value is
// masked whole.
func TestApplyOutputBudget(t *testing.T) {
	peak := 0
	peakHook = func(n int) { peak = max(peak, n) }
	t.Cleanup(func() { peakHook = nil })
	p := mustCompile(t, rulesDoc(Rule{Name: "x0", Match: "value", Pattern: "[a-z]"}))
	if got, _ := p.Apply("", strings.Repeat("a ", 10000)); got != MaskOversize {
		t.Errorf("(a) = %.40q…, want %s", got, MaskOversize)
	}
	if got, _ := Default().Apply("", strings.Repeat("x", 65520)+" a@b.io"); got != MaskOversize {
		t.Errorf("(b) = %.40q…, want %s", got, MaskOversize)
	}
	if peak == 0 || peak > MaxValueBytes {
		t.Errorf("writer peak %d, want 1…%d", peak, MaxValueBytes)
	}
	got, _ := Default().Apply("", strings.Repeat("x", 65510)+" a@b.io")
	if !strings.HasSuffix(got, MaskEmail) || len(got) != 65527 {
		t.Errorf("(c) %d bytes ending %q, want 65527 ending %s", len(got), got[max(0, len(got)-20):], MaskEmail)
	}
	nines := strings.Repeat("9", MaxValueBytes)
	if got, _ := Default().Apply("", nines); got != nines {
		t.Errorf("(d) changed (%d bytes)", len(got))
	}
}

// TestApplyRecoversPanic (T16-019): a panic inside Apply is ErrPolicy with no output.
func TestApplyRecoversPanic(t *testing.T) {
	applyHook = func(string, string) { panic("boom") }
	t.Cleanup(func() { applyHook = nil })
	out, err := Default().Apply("k", "secret value")
	if !errors.Is(err, ErrPolicy) || out != "" {
		t.Errorf("Apply = %q, %v; want \"\" and ErrPolicy", out, err)
	}
}
