package notify

import (
	"testing"
	"time"
)

// TestFinaliseDeadline (#716): the finalise after a send runs to the claim's local deadline minus
// finaliseMargin, and never ends sooner than the old flat finaliseLimit.
func TestFinaliseDeadline(t *testing.T) {
	t0 := time.Now()
	for _, c := range []struct {
		name  string
		T     time.Duration
		after time.Duration // the finalise's start, after t0
		want  time.Duration // the deadline, after t0
	}{
		// The default 10 s timeout: a 40 s claim, its local deadline at 39 s.
		{"default timeout, early", 10 * time.Second, 12 * time.Second, 39*time.Second - finaliseMargin},
		{"1 s timeout, early", time.Second, time.Second, 12*time.Second - finaliseMargin},
		// Near or past the local deadline: the old flat budget, as before (a late finalise still
		// records its own attempt row; the token fences the job row).
		{"near the deadline", time.Second, 9 * time.Second, 9*time.Second + finaliseLimit},
		{"past the claim", time.Second, 14 * time.Second, 14*time.Second + finaliseLimit},
	} {
		r := &job{t0: t0, T: c.T}
		if got := r.finaliseDeadline(t0.Add(c.after)).Sub(t0); got != c.want {
			t.Errorf("%s: deadline at %v, want %v", c.name, got, c.want)
		}
	}
	if finaliseMargin <= 0 || finaliseMargin >= finaliseLimit {
		t.Errorf("finaliseMargin %v, want within (0, %v)", finaliseMargin, finaliseLimit)
	}
}
