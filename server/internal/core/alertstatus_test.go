package core

import (
	"testing"
	"time"
)

// TestContactPointHealth (#580): the state of the last finished notification job.
func TestContactPointHealth(t *testing.T) {
	t0 := time.UnixMilli(1_800_000_000_000)
	for _, c := range []struct {
		name string
		h    ContactPointHealth
		want ContactPointHealthState
	}{
		{"none", ContactPointHealth{Pending: 3}, HealthUnknown},
		{"delivered", ContactPointHealth{LastDelivered: t0}, HealthHealthy},
		{"failed", ContactPointHealth{LastFailed: t0}, HealthFailing},
		{"recovered", ContactPointHealth{LastDelivered: t0.Add(time.Second), LastFailed: t0}, HealthHealthy},
		{"broke", ContactPointHealth{LastDelivered: t0, LastFailed: t0.Add(time.Second)}, HealthFailing},
	} {
		if got := c.h.Health(); got != c.want {
			t.Errorf("%s: Health() = %q, want %q", c.name, got, c.want)
		}
	}
}
