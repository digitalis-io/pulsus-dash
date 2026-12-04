package policy

import (
	"encoding/json"
	"slices"
	"testing"
	"time"
)

// TestDurationsLossless (ADR-0077, R1-11, R4-3): durations parse exactly, are kept as written
// (the tree marshals back byte-equal), and the floors and the 365-day bound refuse the rest.
func TestDurationsLossless(t *testing.T) {
	day := 24 * time.Hour
	for _, c := range []struct {
		in   string
		want time.Duration
	}{
		{"1h30m", 90 * time.Minute}, {"500ms", 500 * time.Millisecond}, {"2w", 14 * day}, {"1y", 365 * day},
		{"1d2h3m4s5ms", day + 2*time.Hour + 3*time.Minute + 4*time.Second + 5*time.Millisecond}, {"0s", 0},
	} {
		got, err := ParseDuration(c.in)
		if err != nil || got != c.want {
			t.Errorf("ParseDuration(%q) = %v, %v; want %v", c.in, got, err, c.want)
		}
	}
	for _, bad := range []string{"", "1.5h", "5 minutes", "m", "1m1h", "1h1h", "-1s", "1H"} {
		if _, err := ParseDuration(bad); err == nil {
			t.Errorf("ParseDuration(%q) accepted", bad)
		}
	}
	raw := `{"groupBy":["alertname"],"groupWait":"500ms","groupInterval":"1h30m","repeatInterval":"2w","routes":[{"matchers":[],"continue":false,"repeatInterval":"1y","routes":[]}]}`
	tr, fe := ParseTree([]byte(raw))
	if fe != nil {
		t.Fatalf("parse: %v", fe)
	}
	if fe := Validate(tr, nil); fe != nil {
		t.Fatalf("validate: %v", fe)
	}
	out, err := json.Marshal(tr)
	if err != nil || string(out) != raw {
		t.Errorf("marshal = %s, %v; want byte-equal %s", out, err, raw)
	}
	for _, c := range []struct {
		raw  string
		want []FieldError
	}{
		{`{"repeatInterval":"400d"}`, []FieldError{{"/repeatInterval", CodeDurationRange}}},
		{`{"groupInterval":"500ms"}`, []FieldError{{"/groupInterval", CodeDurationRange}}},
		{`{"groupInterval":"10m","repeatInterval":"5m"}`, []FieldError{{"/repeatInterval", CodeDurationRange}}},
		{`{"repeatInterval":"1h","routes":[{"groupInterval":"2h"}]}`, []FieldError{{"/routes/0/groupInterval", CodeDurationRange}}},
	} {
		if got := check(c.raw); !slices.Equal(got, c.want) {
			t.Errorf("%s: got %v, want %v", c.raw, got, c.want)
		}
	}
}
