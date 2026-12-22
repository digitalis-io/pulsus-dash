package core

import (
	"testing"
	"time"
)

// TestDeliveryHealth (#580 code review r1 #2, T16-016, T16-019): health from the window's attempt
// rows: an earlier success followed by ongoing retries is failing; expiry and a refreshed
// redaction_unavailable retry count as failures; decisions and every test-job outcome (an
// unsent test that expired included) do not count (code review r2 #1).
func TestDeliveryHealth(t *testing.T) {
	t0 := time.UnixMilli(1_800_000_000_000)
	at := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	for _, c := range []struct {
		name  string
		o     DeliveryOutcomes
		want  ContactPointHealthState
		ratio float64 // -1: nil
	}{
		{"none", DeliveryOutcomes{}, HealthUnknown, -1},
		{"only decisions and tests", DeliveryOutcomes{Sends: map[string]OutcomeCount{"muted": {2, at(1)}, "coalesced": {1, at(2)}},
			Tests: map[string]OutcomeCount{"test": {1, at(3)}, "expired": {1, at(4)}}}, HealthUnknown, -1},
		{"a notification delivered, a test expired unsent", DeliveryOutcomes{Sends: map[string]OutcomeCount{"delivered": {1, at(5)}},
			Tests: map[string]OutcomeCount{"expired": {1, at(30)}}}, HealthHealthy, 1},
		{"a notification delivered, another expired", DeliveryOutcomes{Sends: map[string]OutcomeCount{"delivered": {1, at(5)}, "expired": {1, at(30)}}}, HealthFailing, 0.5},
		{"delivered", DeliveryOutcomes{Sends: map[string]OutcomeCount{"delivered": {5, at(10)}}}, HealthHealthy, 1},
		{"success then ongoing retries", DeliveryOutcomes{Sends: map[string]OutcomeCount{"delivered": {1, at(5)}, "retrying": {2, at(40)}}}, HealthFailing, 1.0 / 3},
		{"success then one redaction_unavailable retry", DeliveryOutcomes{Sends: map[string]OutcomeCount{"delivered": {3, at(5)}, "retrying": {1, at(50)}}}, HealthFailing, 0.75},
		{"recovered after a failure", DeliveryOutcomes{Sends: map[string]OutcomeCount{"delivered": {3, at(50)}, "failed": {1, at(5)}}}, HealthDegraded, 0.75},
		{"mostly expired, then one success", DeliveryOutcomes{Sends: map[string]OutcomeCount{"delivered": {1, at(50)}, "expired": {3, at(5)}}}, HealthFailing, 0.25},
		{"unknown and rate limited count", DeliveryOutcomes{Sends: map[string]OutcomeCount{"delivered": {2, at(50)}, "unknown": {1, at(1)}, "rate_limited": {1, at(2)}}}, HealthDegraded, 0.5},
	} {
		st, r, _, _, _, _ := DeliveryHealth(c.o)
		if st != c.want {
			t.Errorf("%s: state %q, want %q", c.name, st, c.want)
		}
		switch {
		case c.ratio < 0 && r != nil:
			t.Errorf("%s: ratio %v, want nil", c.name, *r)
		case c.ratio >= 0 && (r == nil || *r != c.ratio):
			t.Errorf("%s: ratio %v, want %v", c.name, r, c.ratio)
		}
	}
	_, _, d, f, ld, lf := DeliveryHealth(DeliveryOutcomes{Sends: map[string]OutcomeCount{"delivered": {2, at(3)}, "failed": {1, at(1)}, "expired": {2, at(4)}}})
	if d != 2 || f != 3 || !ld.Equal(at(3)) || !lf.Equal(at(4)) {
		t.Errorf("counts %d %d, last %v %v; want 2, 3, %v, %v", d, f, ld, lf, at(3), at(4))
	}
}

// TestUnsent (#765): of the failures, only the messages that expired without a try are unsent.
func TestUnsent(t *testing.T) {
	if n := Unsent(DeliveryOutcomes{Sends: map[string]OutcomeCount{"expired": {N: 2}, "failed": {N: 3}, "retrying": {N: 1}},
		Tests: map[string]OutcomeCount{"expired": {N: 5}}}); n != 2 {
		t.Errorf("Unsent = %d, want 2", n)
	}
	if n := Unsent(DeliveryOutcomes{}); n != 0 {
		t.Errorf("Unsent without rows = %d, want 0", n)
	}
}
