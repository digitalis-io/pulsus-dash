package dispatch

import (
	"math/rand/v2"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestEndedMemberStaysCarried: a told member that ended while its alert runs on, inhibited, is not
// resolved: it stays carried until the alert ends or is no longer inhibited.
func TestEndedMemberStaysCarried(t *testing.T) {
	a, b := key(ruleR, 1), key(ruleS, 2)
	on := RuleState{Notify: true}
	aFire, aNoData, aError := ep(a, "firing", 0, tp(50), 2), ep(a, "nodata", 50, nil, 2), ep(a, "error", 50, nil, 2)
	aNoDataEnd, aErrorAfter := ep(a, "nodata", 50, tp(70), 3), ep(a, "error", 70, nil, 3)
	bFire, bEnd := ep(b, "firing", 0, nil, 1), ep(b, "firing", 0, tp(60), 4)
	inhibA := func(e Episode) bool { return e.Key == a }
	byState := func(e Episode) bool { return e.Key == a && e.State == "nodata" }
	none := func(Episode) bool { return false }
	last := func(firing, carried []Member) Last {
		revs := map[[33]byte]int64{}
		for _, m := range append(append([]Member(nil), firing...), carried...) {
			revs[m.Bytes()] = 0
		}
		return Last{Found: true, SentAt: at(10), Firing: firing, Carried: carried, Revs: revs}
	}
	sentA := last([]Member{aFire.Member}, nil)
	sentAB := last([]Member{aFire.Member, bFire.Member}, nil)
	stale := last([]Member{aFire.Member}, nil)
	stale.Revs[aFire.Bytes()] = 7
	type want struct {
		active, held, resolved, carried []Member
		reason, status                  string
	}
	A := []Member{aFire.Member}
	for _, c := range []struct {
		name  string
		eps   []Episode
		other *Episode // the alert's episode running in another group
		last  Last
		rule  RuleState
		inh   func(Episode) bool
		want  want
	}{
		{"NoData, inhibited", []Episode{aFire, aNoData}, nil, sentA, on, inhibA, want{carried: A}},
		{"Error, inhibited", []Episode{aFire, aError}, nil, sentA, on, inhibA, want{carried: A}},
		{"NoData then Error, inhibited", []Episode{aFire, aNoDataEnd, aErrorAfter}, nil, sentA, on, inhibA, want{carried: A}},
		{"already carried", []Episode{aFire, aNoData}, nil, last(nil, A), on, inhibA, want{carried: A}},
		{"the rule covers NoData only", []Episode{aFire, aNoData}, nil, sentA, on, byState, want{carried: A}},
		{"not inhibited: told", []Episode{aFire, aNoData}, nil, sentA, on, none,
			want{active: []Member{aNoData.Member}, resolved: A, reason: "new_alerts", status: "firing"}},
		{"over", []Episode{aFire, aNoDataEnd}, nil, last(nil, A), on, inhibA, want{resolved: A, reason: "all_resolved", status: "resolved"}},
		{"the other member ends", []Episode{aFire, aNoData, bEnd}, nil, sentAB, on, inhibA,
			want{resolved: []Member{bEnd.Member}, carried: A, reason: "some_resolved", status: "resolved"}},
		{"the other member fires", []Episode{aFire, aNoData, bFire}, nil, sentAB, on, inhibA,
			want{active: []Member{bFire.Member}, carried: A}},
		{"paused rule", []Episode{aFire, aNoData}, nil, sentA, RuleState{Notify: true, Held: true}, inhibA, want{carried: A}},
		{"rule set not to notify", []Episode{aFire, aNoData}, nil, sentA, RuleState{}, inhibA, want{}},
		{"sent at an earlier notify revision", []Episode{aFire, aNoData}, nil, stale, on, inhibA, want{}},
		{"runs in another group, inhibited", []Episode{aFire}, &aNoData, sentA, on, inhibA, want{carried: A}},
		{"runs in another group, told there", []Episode{aFire}, &aNoData, sentA, on, none,
			want{resolved: A, reason: "all_resolved", status: "resolved"}},
		{"moved to another group, inhibited", nil, &aNoData, sentA, on, inhibA, want{carried: A}},
		{"moved to another group, told there", nil, &aNoData, sentA, on, none, want{}},
	} {
		running := func(k [24]byte) (Episode, bool) {
			if c.other != nil && c.other.Key == k {
				return *c.other, true
			}
			return Episode{}, false
		}
		win := WindowRouted(c.eps, c.last, at(100), map[uuid.UUID]RuleState{ruleR: c.rule, ruleS: on}, 0, c.inh, running)
		norm := func(eps []Episode) []Member {
			if len(eps) == 0 {
				return nil
			}
			return membersOf(eps)
		}
		got := want{active: norm(win.Active), held: norm(win.Held), resolved: norm(win.Resolved), carried: norm(win.Carried)}
		if d := DecideRouted(c.last, win, at(100), 4*time.Hour, true); d.Send {
			got.reason, got.status = d.Reason, d.Status
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s:\n got %+v\nwant %+v", c.name, got, c.want)
		}
		if c.name == "over" && !win.Resolved[0].End.Equal(at(70)) {
			t.Errorf("over: ended %v, want the end of the alert's last episode %v", win.Resolved[0].End, at(70))
		}
	}
}

// TestNoFalseAllClearRandom runs random groups of three alerts through the fold and the decision,
// with inhibitions that come and go. The receiver never hears that an alert ended, nor that all of
// them did, while a told one still runs, inhibited; once all are over it has heard so exactly once.
func TestNoFalseAllClearRandom(t *testing.T) {
	keys := [][24]byte{key(ruleR, 1), key(ruleR, 2), key(ruleS, 3)}
	states := []string{"", "firing", "nodata", "error"}
	rules := map[uuid.UUID]RuleState{ruleR: {Notify: true}, ruleS: {Notify: true}}
	for seed := range uint64(3000) {
		r := rand.New(rand.NewPCG(seed, 754)) //nolint:gosec // reproducible scenarios, not a secret
		eps := map[[24]byte][]Episode{}
		inh := map[[24]byte]bool{}
		var last Last
		told := map[[24]byte]bool{} // open at the receiver
		opened, closed := 0, 0
		open := false
		var now int
		flush := func() bool {
			w := at(now)
			var all []Episode
			for _, k := range keys {
				all = append(all, eps[k]...)
			}
			win := WindowRouted(all, last, w, rules, 0, func(e Episode) bool { return inh[e.Key] }, nil)
			d := DecideRouted(last, win, w, time.Hour, true)
			quiet := func(k [24]byte) bool { // told, still bad, and muted
				n := len(eps[k])
				return told[k] && inh[k] && n > 0 && eps[k][n-1].activeAt(w)
			}
			if d.Send {
				for _, e := range win.Resolved {
					if quiet(e.Key) {
						t.Errorf("seed %d, %d s: told that an inhibited alert ended (%s)", seed, now, d.Reason)
						return false
					}
				}
				for _, e := range win.Resolved {
					delete(told, e.Key)
				}
				for _, e := range win.Active {
					told[e.Key] = true
				}
				switch {
				case d.Status == "firing" && !open:
					open, opened = true, opened+1
				case d.Status == "resolved" && len(win.Carried) == 0:
					for _, k := range keys {
						if quiet(k) {
							t.Errorf("seed %d, %d s: %s closes the incident of an inhibited alert", seed, now, d.Reason)
							return false
						}
					}
					if !open {
						t.Errorf("seed %d, %d s: a second end", seed, now)
						return false
					}
					open, closed = false, closed+1
				}
				last = Last{Found: true, SentAt: w, Firing: membersOf(win.Active), Carried: membersOf(win.Carried), Revs: map[[33]byte]int64{}}
			}
			// As cleanup: an ended episode stays only while the latest row holds it.
			keep := map[[33]byte]bool{}
			for _, m := range latestMembers(last) {
				keep[m.Bytes()] = true
			}
			for _, k := range keys {
				var rest []Episode
				for _, e := range eps[k] {
					if e.End == nil || e.End.After(w) || keep[e.Bytes()] {
						rest = append(rest, e)
					}
				}
				eps[k] = rest
			}
			return true
		}
		ok := true
		id := int64(0)
		for range 40 {
			now += 1 + r.IntN(20)
			id++
			k := keys[r.IntN(len(keys))]
			switch r.IntN(4) {
			case 0:
				inh[k] = !inh[k]
			case 1, 2:
				eps[k] = Fold(eps[k], evt(id, k, states[r.IntN(len(states))], now))
			}
			if r.IntN(3) == 0 {
				if ok = flush(); !ok {
					break
				}
			}
		}
		if !ok {
			return
		}
		for _, k := range keys {
			now, id = now+1, id+1
			eps[k] = Fold(eps[k], evt(id, k, "", now))
		}
		now++
		if !flush() {
			return
		}
		if open || opened != closed || len(told) != 0 {
			t.Fatalf("seed %d: all alerts are over, but %d incidents were opened and %d closed (%d alerts open)", seed, opened, closed, len(told))
		}
	}
}
