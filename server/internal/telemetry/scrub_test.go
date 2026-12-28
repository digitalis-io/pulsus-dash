package telemetry

import (
	"bytes"
	"errors"
	"log/slog"
	"strings"
	"testing"
)

type stringer string

func (s stringer) String() string { return string(s) }

// TestScrubHandler is part of unit:secret-redaction (T18-030): each §4.6 rule in the message, a
// string attribute, an error, a Stringer and a group, in both formats.
func TestScrubHandler(t *testing.T) {
	cases := []struct{ in, secret, want string }{
		{"dial https://user:pw-Kx81@hooks.example.invalid/x failed", "pw-Kx81", "https://[redacted]@hooks.example.invalid/x"},
		{"header Bearer eyJhbGciOi.J9-xyz sent", "eyJhbGciOi", "Bearer [redacted]"},
		{"called with pulsus_sa_4fUqAAAAkQ9z once", "4fUqAAAAkQ9z", "pulsus_sa_[redacted]"},
		{"GET /x?t=pulsus_pat_4fUqAAAAkQ9z", "4fUqAAAAkQ9z", "pulsus_pat_[redacted]"},
		{"password: hunter2-Zq next", "hunter2-Zq", "password: [redacted]"},
		{"api_key: k-881-Qz rest", "k-881-Qz", "api_key: [redacted]"},
		{"Authorization=abc123Def&x=1", "abc123Def", "Authorization=[redacted]&x=1"},
		{"post /services/T0AAAAAAA/B0BBBBBBB/abcdefghijklmnop1234 failed", "abcdefghijklmnop1234", "/services/[redacted]"},
	}
	for _, format := range []string{"json", "text"} {
		for _, c := range cases {
			var buf bytes.Buffer
			l, err := NewLogger("debug", format, &buf)
			if err != nil {
				t.Fatal(err)
			}
			l.Info(c.in, "attr", c.in, "err", errors.New(c.in), "str", stringer(c.in),
				slog.Group("g", slog.String("inner", c.in)))
			l.With("bound", c.in).WithGroup("wg").Info("plain", "x", c.in)
			out := buf.String()
			if strings.Contains(out, c.secret) {
				t.Errorf("%s: %q survives: %s", format, c.secret, out)
			}
			if n := strings.Count(out, c.want); n < 6 {
				t.Errorf("%s: %q appears %d times, want at least 6: %s", format, c.want, n, out)
			}
		}
		var buf bytes.Buffer
		l, _ := NewLogger("info", format, &buf)
		l.Info("nothing to hide here", "k", "the secret store is ready", "n", 3)
		if !strings.Contains(buf.String(), "nothing to hide here") || !strings.Contains(buf.String(), "the secret store is ready") {
			t.Errorf("%s: unrelated text changed: %s", format, buf.String())
		}
	}
	if got := ScrubText("token=abc"); got != "token=[redacted]" {
		t.Errorf("ScrubText = %q", got)
	}
}
