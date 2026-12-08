package dispatch

import (
	"slices"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// TestTake (T16-015): a log holds count tokens and each token returns interval after it was
// spent; a full log names the time its oldest counted token returns.
func TestTake(t *testing.T) {
	base := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	at := func(s float64) time.Time { return base.Add(time.Duration(s * float64(time.Second))) }
	rl := RateLimit{Count: 3, Interval: time.Minute}
	var log []time.Time
	for _, s := range []float64{0, 1, 2} {
		var ok bool
		log, ok, _ = Take(log, at(s), rl)
		if !ok {
			t.Fatalf("Take at %v s: not ok, want ok", s)
		}
	}
	out, ok, next := Take(log, at(3), rl)
	if ok || !next.Equal(at(60)) {
		t.Fatalf("Take at 3 s = (%v, %v), want (false, 60 s)", ok, next.Sub(base))
	}
	log = out
	steps := []struct {
		s    float64
		ok   bool
		next float64
		log  []float64
	}{
		{60, true, 0, []float64{1, 2, 60}},
		{61, true, 0, []float64{2, 60, 61}},
		{61.5, false, 62, []float64{2, 60, 61}},
	}
	for _, st := range steps {
		out, ok, next := Take(log, at(st.s), rl)
		if ok != st.ok {
			t.Fatalf("Take at %v s ok = %v, want %v", st.s, ok, st.ok)
		}
		if !ok && !next.Equal(at(st.next)) {
			t.Errorf("Take at %v s next = %v, want %v s", st.s, next.Sub(base), st.next)
		}
		want := make([]time.Time, 0, len(st.log))
		for _, s := range st.log {
			want = append(want, at(s))
		}
		if !slices.EqualFunc(out, want, time.Time.Equal) {
			t.Errorf("Take at %v s log = %v, want %v", st.s, out, want)
		}
		log = out
	}
}

// TestScheduleMatch (ALR-060): an email digest of [SEV4] takes a notification only when it has an
// alert and every alert's severity is listed.
func TestScheduleMatch(t *testing.T) {
	sev := []string{"SEV4"}
	n := func(sevs ...string) *notify.Notification {
		out := &notify.Notification{}
		for _, s := range sevs {
			l := map[string]string{"alertname": "A"}
			if s != "" {
				l["severity"] = s
			}
			out.Alerts = append(out.Alerts, notify.Alert{Status: "firing", Labels: l})
		}
		return out
	}
	cases := []struct {
		name string
		n    *notify.Notification
		want bool
	}{
		{"all SEV4", n("SEV4", "SEV4"), true},
		{"one SEV3", n("SEV4", "SEV3"), false},
		{"a missing severity", n("SEV4", ""), false},
		{"no alerts", n(), false},
	}
	for _, c := range cases {
		if got := scheduleMatch(c.n, sev); got != c.want {
			t.Errorf("%s: scheduleMatch = %v, want %v", c.name, got, c.want)
		}
	}
}
