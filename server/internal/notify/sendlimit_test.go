package notify

import (
	"maps"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestAfterMuteLimits (ADR-0098): a message that only tells alerts after a mute also needs a token of logs of its own with half the count, at least one.
func TestAfterMuteLimits(t *testing.T) {
	cp := uuid.MustParse("00000000-0000-4000-8000-000000000001")
	lim := Limits("s", cp, "hook", &core.ContactPointRateLimit{Count: 30, IntervalSeconds: 60}, "h", map[string]RateLimit{"h": {Count: 1, Interval: time.Hour}})
	shared := maps.Clone(lim)
	want := map[string]RateLimit{"s:i:" + cp.String() + ":hook": {30, time.Minute}, "s:h:h": {1, time.Hour},
		"s:m:i:" + cp.String() + ":hook": {15, time.Minute}, "s:m:h:h": {1, time.Hour}}
	if got := AfterMuteLimits(lim); !maps.Equal(got, want) {
		t.Errorf("limits %v, want %v", got, want)
	}
	if !maps.Equal(lim, shared) {
		t.Error("the limits of the others were changed")
	}
	if got := AfterMuteLimits(nil); len(got) != 0 {
		t.Errorf("limits %v without a limit", got)
	}
}
