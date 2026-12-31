package notify

import (
	"testing"
	"time"
)

// TestIsOld (ADR-0086 §10): what of a message is older than what was sent. The message is the third of its group.
func TestIsOld(t *testing.T) {
	t0 := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	alert := func(status, state string, start time.Time) *Alert {
		return &Alert{Key: "A", Status: status, Labels: map[string]string{"pulsus_state": state}, StartsAt: start}
	}
	sent := func(seq int64, runs ...*Alert) said {
		s := said{seq: seq, runs: map[AlertRef]bool{}, keys: map[string]bool{}}
		for _, a := range runs {
			s.runs[refOf(a)], s.keys[a.Key] = true, true
		}
		return s
	}
	waits := func(s said) said { s.waits = true; return s }
	fires, ended := alert("firing", "firing", t0), alert("resolved", "firing", t0)
	noData, again := alert("firing", "nodata", t0.Add(time.Minute)), alert("firing", "firing", t0.Add(time.Hour))
	local := alert("firing", "firing", t0.In(time.FixedZone("", 3600)))
	for _, tc := range []struct {
		name string
		a    *Alert
		sent []said
		want bool
	}{
		{"nothing was sent", fires, nil, false},
		{"it fires; an earlier message didn't have it", fires, []said{sent(2)}, false},
		{"it fires, and is over", fires, []said{sent(4)}, true},
		{"it fires, and does still", fires, []said{sent(4, fires)}, false},
		{"it fires, and does still, by another zone's clock", local, []said{sent(4, fires)}, false},
		{"it fires, and is NoData now", fires, []said{sent(4, noData)}, true},
		{"it fires, and began anew", fires, []said{sent(4, again)}, true},
		{"it fires, was missing, and the latest has it", fires, []said{sent(5, fires), sent(4)}, false},
		{"it fires, and the latest doesn't have it", fires, []said{sent(5), sent(4, fires)}, true},
		{"it fires, and is over by one that waits", fires, []said{waits(sent(4))}, true},
		{"it fires, and is NoData by one that waits", fires, []said{waits(sent(4, noData))}, false},
		{"it fires, and does still by one that waits after its end", fires, []said{sent(4), waits(sent(5, again))}, true},
		{"it ended, and began anew by one that waits", ended, []said{waits(sent(4, again))}, true},
		{"it ended", ended, []said{sent(4)}, false},
		{"it ended, and is NoData now", ended, []said{sent(4, noData)}, true},
		{"it ended, began anew and ended", ended, []said{sent(4, again), sent(5)}, true},
		{"it ended; an earlier message had it", ended, []said{sent(2, fires)}, false},
	} {
		if got := isOld(tc.a, 3, tc.sent); got != tc.want {
			t.Errorf("%s: old %v, want %v", tc.name, got, tc.want)
		}
	}
}
