package notify

import (
	"testing"
	"time"
)

// TestFinaliseDeadline (#716): the finalise after a send runs to the claim's local deadline minus
// finaliseMargin, and never ends sooner than the old flat finaliseLimit. Only a budget that runs
// to the claim's deadline is inClaim: a finalise on the old floor can end after the claim, so its
// commit is never counted as a resend saved (review r1 #2).
func TestFinaliseDeadline(t *testing.T) {
	t0 := time.Now()
	for _, c := range []struct {
		name    string
		T       time.Duration
		after   time.Duration // the finalise's start, after t0
		want    time.Duration // the deadline, after t0
		inClaim bool
	}{
		// The default 10 s timeout: a 40 s claim, its local deadline at 39 s.
		{"default timeout, early", 10 * time.Second, 12 * time.Second, 39*time.Second - finaliseMargin, true},
		{"1 s timeout, early", time.Second, time.Second, 12*time.Second - finaliseMargin, true},
		// Near or past the local deadline: the old flat budget, as before (a late finalise still
		// records its own attempt row; the token fences the job row).
		{"near the deadline", time.Second, 9 * time.Second, 9*time.Second + finaliseLimit, false},
		{"past the claim", time.Second, 14 * time.Second, 14*time.Second + finaliseLimit, false},
	} {
		r := &job{t0: t0, T: c.T}
		d, in := r.finaliseDeadline(t0.Add(c.after))
		if got := d.Sub(t0); got != c.want || in != c.inClaim {
			t.Errorf("%s: deadline at %v (in the claim %v), want %v (%v)", c.name, got, in, c.want, c.inClaim)
		}
	}
	if finaliseMargin <= 0 || finaliseMargin >= finaliseLimit {
		t.Errorf("finaliseMargin %v, want within (0, %v)", finaliseMargin, finaliseLimit)
	}
}
