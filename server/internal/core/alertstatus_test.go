package core

import (
	"testing"
	"time"
)

// TestDeliveryHealth (#580 code review r1 #2, T16-016, T16-019): health from the window's attempt
// rows: an earlier success followed by ongoing retries is failing; expiry and a refreshed
// redaction_unavailable retry count as failures; decisions and tests do not count.
func TestDeliveryHealth(t *testing.T) {
	t0 := time.UnixMilli(1_800_000_000_000)
	at := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	for _, c := range []struct {
		name  string
		o     DeliveryOutcomes
		want  ContactPointHealthState
		ratio float64 // -1: nil
	}{
		{"none", nil, HealthUnknown, -1},
		{"only decisions and tests", DeliveryOutcomes{"muted": {2, at(1)}, "coalesced": {1, at(2)}, "test": {1, at(3)}}, HealthUnknown, -1},
		{"delivered", DeliveryOutcomes{"delivered": {5, at(10)}}, HealthHealthy, 1},
		{"success then ongoing retries", DeliveryOutcomes{"delivered": {1, at(5)}, "retrying": {2, at(40)}}, HealthFailing, 1.0 / 3},
		{"success then one redaction_unavailable retry", DeliveryOutcomes{"delivered": {3, at(5)}, "retrying": {1, at(50)}}, HealthFailing, 0.75},
		{"recovered after a failure", DeliveryOutcomes{"delivered": {3, at(50)}, "failed": {1, at(5)}}, HealthDegraded, 0.75},
		{"mostly expired, then one success", DeliveryOutcomes{"delivered": {1, at(50)}, "expired": {3, at(5)}}, HealthFailing, 0.25},
		{"unknown and rate limited count", DeliveryOutcomes{"delivered": {2, at(50)}, "unknown": {1, at(1)}, "rate_limited": {1, at(2)}}, HealthDegraded, 0.5},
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
	_, _, d, f, ld, lf := DeliveryHealth(DeliveryOutcomes{"delivered": {2, at(3)}, "failed": {1, at(1)}, "expired": {2, at(4)}})
	if d != 2 || f != 3 || !ld.Equal(at(3)) || !lf.Equal(at(4)) {
		t.Errorf("counts %d %d, last %v %v; want 2, 3, %v, %v", d, f, ld, lf, at(3), at(4))
	}
}
