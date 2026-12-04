package pulsusdb

import (
	"io"
	"net/http"
	"testing"
	"time"
)

// unit:prom-step-seconds (#528 §3.6 step 7): RangeQuery.StepMs goes out as decimal seconds, the
// integer part, then "." and the milliseconds as three digits with trailing zeros cut; whole
// seconds are unchanged.
func TestPromStepSeconds(t *testing.T) {
	cases := []struct {
		ms   int64
		want string
	}{
		{1, "0.001"}, {999, "0.999"}, {1_000, "1"}, {1_500, "1.5"}, {45_000, "45"}, {60_000, "60"},
		{604_800_000, "604800"}, {1_010, "1.01"}, {100, "0.1"},
	}
	for _, c := range cases {
		if got := stepSeconds(c.ms); got != c.want {
			t.Errorf("stepSeconds(%d) = %q, want %q", c.ms, got, c.want)
		}
	}
	u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"matrix","result":[]}}`)
	})
	c := New(Options{})
	for _, cs := range cases[:7] {
		start := time.UnixMilli(1767225600000)
		q := RangeQuery{Query: "up", Start: start, End: start.Add(10 * time.Duration(cs.ms) * time.Millisecond), StepMs: cs.ms,
			Timeout: 5 * time.Second}
		rs, err := c.QueryRange(ctxWithin(t, 5*time.Second), rcFor(testBinding(u.URL)), q)
		if err != nil {
			t.Fatalf("step %d: %v", cs.ms, err)
		}
		_ = rs.Close()
		reqs := u.requests()
		if got := reqs[len(reqs)-1].Form.Get("step"); got != cs.want {
			t.Errorf("step %d ms: upstream step %q, want %q", cs.ms, got, cs.want)
		}
	}
}
