package core

import (
	"testing"
	"time"
)

// TestIntegrationRatio (T16-017, ALR-069, plan #577 review r2 #6): the 15-minute ratio's cutoff
// is exact (at > now − 15 min), there is no floor on the number of outcomes, and 0.5 is not below
// 0.5; three consecutive failures fail whatever the ratio.
func TestIntegrationRatio(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 15, 30, 0, time.UTC)
	at := func(h, m, s int) time.Time { return time.Date(2026, 12, 4, h, m, s, 0, time.UTC) }
	failed := func(t time.Time) IntegrationOutcome { return IntegrationOutcome{At: t} }
	ok := func(t time.Time) IntegrationOutcome { return IntegrationOutcome{At: t, Delivered: true} }
	cases := []struct {
		name        string
		consecutive int64
		outcomes    []IntegrationOutcome
		failing     bool
		why         string
	}{
		{"one failure inside the window", 1, []IntegrationOutcome{failed(at(12, 0, 31))}, true, "ratio"},
		{"one failure outside the cutoff", 1, []IntegrationOutcome{failed(at(12, 0, 29))}, false, ""},
		{"exactly at the cutoff", 1, []IntegrationOutcome{failed(at(12, 0, 30))}, false, ""},
		{"half delivered", 1, []IntegrationOutcome{ok(at(12, 10, 0)), failed(at(12, 11, 0))}, false, ""},
		{"two delivered, one failed", 1, []IntegrationOutcome{ok(at(12, 10, 0)), ok(at(12, 10, 30)), failed(at(12, 11, 0))}, false, ""},
		{"no outcome", 0, nil, false, ""},
		{"three consecutive", 3, []IntegrationOutcome{ok(at(12, 1, 0)), ok(at(12, 2, 0)), ok(at(12, 3, 0)), ok(at(12, 4, 0)),
			failed(at(12, 5, 0)), failed(at(12, 6, 0)), failed(at(12, 7, 0))}, true, "consecutive"},
		{"two consecutive, ratio fine", 2, []IntegrationOutcome{ok(at(12, 1, 0)), ok(at(12, 2, 0)), ok(at(12, 3, 0)),
			failed(at(12, 5, 0)), failed(at(12, 6, 0))}, false, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			failing, why := IntegrationVerdict(c.consecutive, c.outcomes, now)
			if failing != c.failing || why != c.why {
				t.Errorf("IntegrationVerdict = %v %q, want %v %q", failing, why, c.failing, c.why)
			}
		})
	}
}
