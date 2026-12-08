package email

import (
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// TestEmailDigestSettings (ALR-055, #633 §3.3): digest mode's severities and interval are checked
// at their pointers, and DigestOf reads them back.
func TestEmailDigestSettings(t *testing.T) {
	nt := newNotifier(t)
	sevs := func(n int) []any {
		out := make([]any, n)
		for i := range out {
			out[i] = "SEV" + strings.Repeat("x", i+1)
		}
		return out
	}
	dg := func(sev any, interval any) map[string]any {
		return map[string]any{"severities": sev, "intervalSeconds": interval}
	}
	cases := []struct {
		name    string
		digest  any
		pointer string
		key     string
	}{
		{"no severities", dg([]any{}, 3600), "/digest/severities", "contact.digest.severities.invalid"},
		{"17 severities", dg(sevs(17), 3600), "/digest/severities", "contact.digest.severities.invalid"},
		{"duplicate", dg([]any{"SEV4", "SEV4"}, 3600), "/digest/severities", "contact.digest.severities.invalid"},
		{"empty severity", dg([]any{"SEV4", ""}, 3600), "/digest/severities/1", "contact.digest.severities.invalid"},
		{"65-byte severity", dg([]any{strings.Repeat("s", 65)}, 3600), "/digest/severities/0", "contact.digest.severities.invalid"},
		{"interval 59", dg([]any{"SEV4"}, 59), "/digest/intervalSeconds", "contact.digest.intervalSeconds.invalid"},
		{"interval 86401", dg([]any{"SEV4"}, 86401), "/digest/intervalSeconds", "contact.digest.intervalSeconds.invalid"},
		{"unknown member", map[string]any{"severities": []any{"SEV4"}, "intervalSeconds": 60, "x": 1}, "/digest/x", "contact.settings.unknown"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := problems(t, nt, with("digest", tc.digest))
			if len(f) != 1 || f[0] != (notify.FieldError{Pointer: tc.pointer, MessageKey: tc.key}) {
				t.Errorf("%+v, want [{%s %s}]", f, tc.pointer, tc.key)
			}
		})
	}
	for _, ok := range []any{dg([]any{"SEV4"}, 60), dg(sevs(16), 86400)} {
		if f := problems(t, nt, with("digest", ok)); f != nil {
			t.Errorf("%v: %+v, want valid", ok, f)
		}
	}
	d := DigestOf(raw(t, with("digest", dg([]any{"SEV4", "SEV5"}, 3600))))
	if d == nil || d.IntervalSeconds != 3600 || strings.Join(d.Severities, ",") != "SEV4,SEV5" {
		t.Errorf("DigestOf = %+v, want SEV4,SEV5 every 3600 s", d)
	}
	if DigestOf(raw(t, baseSettings())) != nil {
		t.Error("DigestOf without digest is not nil")
	}
}

// TestHostOf (#633 §4.6): the relay host, lowercase.
func TestHostOf(t *testing.T) {
	if got := newNotifier(t).HostOf(raw(t, with("host", "SMTP.example.com")), nil); got != "smtp.example.com" {
		t.Errorf("HostOf = %q, want smtp.example.com", got)
	}
}
