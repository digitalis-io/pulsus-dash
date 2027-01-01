package dispatch

import (
	"maps"
	"math/rand/v2"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// TestUnmutedDecision: an alert that was told and then muted is told again as unmuted once nothing mutes it, before a partial end or a
// repeat, after a new alert; not while its rule is paused, nor when it was never told.
func TestUnmutedDecision(t *testing.T) {
	a, b := key(ruleR, 1), key(ruleS, 2)
	on := RuleState{Notify: true}
	muted := func(e Episode) Episode { e.MutedBy = "silence:x"; return e }
	ea, eb := ep(a, "firing", 0, nil, 1), ep(b, "firing", 0, nil, 2)
	ebEnd := ep(b, "firing", 0, tp(50), 3)
	last := func(firing []Member, carried ...Member) Last {
		revs := map[[33]byte]int64{}
		for _, m := range append(append([]Member(nil), firing...), carried...) {
			revs[m.Bytes()] = 0
		}
		return Last{Found: true, SentAt: at(10), Firing: firing, Carried: carried, Revs: revs}
	}
	for _, c := range []struct {
		name    string
		eps     []Episode
		last    Last
		rule    RuleState
		sup     func(Episode) bool
		unmuted int
		want    Decision
	}{
		{"told, no mute any more", []Episode{muted(ea)}, last([]Member{ea.Member}), on, nil, 1, Decision{true, "unmuted", "firing"}},
		{"carried, no mute any more", []Episode{muted(ea), eb}, last([]Member{eb.Member}, ea.Member), on, nil, 1, Decision{true, "unmuted", "firing"}},
		{"never muted", []Episode{ea}, last([]Member{ea.Member}), on, nil, 0, Decision{}},
		{"still muted", []Episode{muted(ea)}, last([]Member{ea.Member}), on, func(e Episode) bool { return e.Key == a }, 0, Decision{}},
		{"never told", []Episode{muted(ea), eb}, last([]Member{eb.Member}), on, nil, 0, Decision{true, "new_alerts", "firing"}},
		{"beside a new alert", []Episode{muted(ea), eb}, last([]Member{ea.Member}), on, nil, 1, Decision{true, "new_alerts", "firing"}},
		{"beside an end", []Episode{muted(ea), ebEnd}, last([]Member{ea.Member, eb.Member}), on, nil, 1, Decision{true, "unmuted", "firing"}},
		{"paused", []Episode{muted(ea), eb}, last([]Member{eb.Member}, ea.Member), RuleState{Notify: true, Held: true}, nil, 0, Decision{}},
		{"set not to notify", []Episode{muted(ea), eb}, last([]Member{eb.Member}, ea.Member), RuleState{}, nil, 0, Decision{}},
	} {
		win := WindowRouted(c.eps, c.last, at(100), map[uuid.UUID]RuleState{ruleR: c.rule, ruleS: on}, 0, c.sup, nil)
		if d := DecideRouted(c.last, win, at(100), 4*time.Hour, true); len(win.Unmuted) != c.unmuted || d != c.want {
			t.Errorf("%s: %d told again, %+v; want %d, %+v", c.name, len(win.Unmuted), d, c.unmuted, c.want)
		}
	}
}

// TestInterimDecidesAsBefore: with no mute the interim route's window, with the alerts' ends, and its decision are those of WindowAt and
// Decide, on random episodes and rows.
func TestInterimDecidesAsBefore(t *testing.T) {
	states := []string{"firing", "nodata", "error"}
	for seed := range uint64(20000) {
		r := rand.New(rand.NewPCG(seed, 601)) //nolint:gosec // reproducible scenarios, not a secret
		var eps []Episode
		var last Last
		if last.Found = r.IntN(5) > 0; last.Found {
			last.SentAt = at(r.IntN(100))
		}
		for lh := range byte(3) {
			s := 0
			for range r.IntN(3) {
				s += r.IntN(30)
				var end *time.Time
				if d := r.IntN(40); d > 0 && r.IntN(3) > 0 {
					end = tp(s + d)
				}
				e := ep(key(ruleR, lh), states[r.IntN(3)], s, end, int64(s))
				eps = append(eps, e)
				if last.Found && r.IntN(2) == 0 {
					last.Firing = append(last.Firing, e.Member)
				}
				if end == nil {
					break
				}
				s = int(end.Sub(t0) / time.Second)
			}
		}
		if last.Found && len(last.Firing) == 0 {
			continue // a row without a firing alert closes its lineage
		}
		w := at(60 + r.IntN(60))
		sr := r.IntN(2) == 0
		tm := Timing{RepeatInterval: time.Duration(r.IntN(200)) * time.Second}
		old := WindowAt(eps, last, w)
		win := interimWindow(eps, last, w, RuleState{Revision: 4, Notify: true}, 4, &quietness{})
		if !reflect.DeepEqual(old.Active, win.Active) || len(win.Held)+len(win.Carried)+len(win.Unmuted) != 0 || win.Fresh {
			t.Fatalf("seed %d: active %v, was %v", seed, win.Active, old.Active)
		}
		if !reflect.DeepEqual(old.Resolved, win.Resolved) {
			t.Fatalf("seed %d: resolved %v, was %v", seed, win.Resolved, old.Resolved)
		}
		if a, b := DecideRouted(last, win, w, tm.RepeatInterval, sr), Decide(last, old, w, tm, sr); a != b {
			t.Fatalf("seed %d: %+v, was %+v", seed, a, b)
		}
		if len(win.Resolved) > 0 {
			// One that is gone ended without a message: nothing says that it was resolved.
			gone := win.Resolved[0].Bytes()
			rest := slices.DeleteFunc(slices.Clone(eps), func(e Episode) bool { return e.Bytes() == gone })
			got := interimWindow(rest, last, w, RuleState{Revision: 4, Notify: true}, 4, &quietness{})
			if len(got.Resolved) != len(win.Resolved)-1 || len(got.Active) != len(win.Active) {
				t.Fatalf("seed %d: resolved %v without %v", seed, got.Resolved, win.Resolved[0])
			}
		}
	}
}

// TestLookTime: a look comes a second after the end of the mute, or after 5 minutes if that is sooner, and never at once.
func TestLookTime(t *testing.T) {
	for _, c := range []struct{ end, now, want int }{
		{1000, 0, 300}, {100, 0, 101}, {299, 0, 300}, {300, 0, 300}, {0, 0, 1}, {5, 60, 61},
	} {
		if got := lookTime(at(c.end), at(c.now)); !got.Equal(at(c.want)) {
			t.Errorf("a mute until %d, asked at %d: look at %v, want %v", c.end, c.now, got, at(c.want))
		}
	}
}

// TestInherit: a copy that opened where the alert's last one ended takes over what that has, over several changes, once.
func TestInherit(t *testing.T) {
	a, b := key(ruleR, 1), key(ruleR, 2)
	told := at(5)
	first := ep(a, "firing", 0, tp(10), 1)
	first.MutedBy, first.UnmutedAt = "silence:x", &told
	again := ep(a, "firing", 30, nil, 4)
	cleared := ep(b, "nodata", 10, nil, 5)
	cleared.UnmutedAt = &told
	other := ep(b, "firing", 0, tp(10), 5)
	other.MutedBy = "silence:x"
	eps := []Episode{ep(a, "error", 20, tp(25), 3), first, ep(a, "nodata", 10, tp(20), 2), again, other, cleared}
	inherit(eps)
	for i, want := range []string{"silence:x", "silence:x", "silence:x", "", "silence:x", ""} {
		if eps[i].MutedBy != want {
			t.Errorf("episode %d is marked %q, want %q", i, eps[i].MutedBy, want)
		}
	}
	if eps[0].UnmutedAt == nil || !eps[0].UnmutedAt.Equal(told) {
		t.Errorf("told after a mute at %v, want %v", eps[0].UnmutedAt, told)
	}
}

// TestHeldCopies: which marks the new copies of an alert that changes its state start with.
func TestHeldCopies(t *testing.T) {
	at := func(s int) time.Time { return time.Unix(int64(1_800_000_000+s), 0).UTC() }
	a, b, d := Copy{Group: [32]byte{1}}, Copy{Group: [32]byte{2}}, Copy{Group: [32]byte{3}}
	ep := func(from, until int, cs ...Copy) Placed {
		p := Placed{Episode: Episode{Member: Member{State: stateFiring, Start: at(from)}}, Copies: cs}
		if until > 0 {
			end := at(until)
			p.End = &end
		}
		return p
	}
	ref := func(c Copy, from int) store.CopyRef { return store.CopyRef{Group: c.Group, Start: at(from)} }
	for _, k := range []struct {
		name  string
		list  []Placed
		marks map[store.CopyRef]string
		want  map[store.CopyRef]string
	}{
		{"to another group", []Placed{ep(0, 10, a), ep(10, 0, b)}, map[store.CopyRef]string{ref(a, 0): "silence:x"}, map[store.CopyRef]string{ref(b, 10): movedMark}},
		{"in its group", []Placed{ep(0, 10, a), ep(10, 0, a)}, map[store.CopyRef]string{ref(a, 0): "silence:x"}, map[store.CopyRef]string{ref(a, 10): "silence:x"}},
		{"to both", []Placed{ep(0, 10, a), ep(10, 0, a, b)}, map[store.CopyRef]string{ref(a, 0): "silence:x"},
			map[store.CopyRef]string{ref(a, 10): "silence:x", ref(b, 10): movedMark}},
		{"twice at once", []Placed{ep(0, 10, a), ep(10, 20, b), ep(20, 0, a)}, map[store.CopyRef]string{ref(a, 0): "silence:x"},
			map[store.CopyRef]string{ref(b, 10): movedMark, ref(a, 20): movedMark}},
		{"twice in its group", []Placed{ep(0, 10, a), ep(10, 20, a), ep(20, 0, a)}, map[store.CopyRef]string{ref(a, 0): "silence:x"},
			map[store.CopyRef]string{ref(a, 10): "silence:x", ref(a, 20): "silence:x"}},
		{"not held back", []Placed{ep(0, 10, a), ep(10, 0, b)}, map[store.CopyRef]string{ref(a, 0): ""}, map[store.CopyRef]string{}},
		{"told since", []Placed{ep(0, 10, a), ep(10, 20, b), ep(20, 0, a)}, map[store.CopyRef]string{ref(a, 0): "silence:x", ref(b, 10): ""}, map[store.CopyRef]string{}},
		{"over in between", []Placed{ep(0, 10, a), ep(15, 0, b)}, map[store.CopyRef]string{ref(a, 0): "silence:x"}, map[store.CopyRef]string{}},
		{"asked for, to another group", []Placed{ep(0, 10, a), ep(10, 0, b)}, map[store.CopyRef]string{ref(a, 0): askedMark}, map[store.CopyRef]string{ref(b, 10): askedMark}},
		{"asked for, in its group", []Placed{ep(0, 10, a), ep(10, 0, a)}, map[store.CopyRef]string{ref(a, 0): askedMark}, map[store.CopyRef]string{ref(a, 10): askedMark}},
		{"asked for in one group, held back in another", []Placed{ep(0, 10, a, b), ep(10, 0, d)}, map[store.CopyRef]string{ref(a, 0): askedMark, ref(b, 0): "silence:x"},
			map[store.CopyRef]string{ref(d, 10): movedMark}},
		{"nothing new", []Placed{ep(0, 0, a, b)}, map[store.CopyRef]string{ref(a, 0): "silence:x", ref(b, 0): ""}, map[store.CopyRef]string{}},
	} {
		if got := heldCopies(k.list, k.marks); !maps.Equal(got, k.want) {
			t.Errorf("%s: %v, want %v", k.name, got, k.want)
		}
	}
}

// TestTellsAfterMute: a message is marked when all that it tells comes out of a mute, for the first time or again, and each end in it is of an
// alert that goes on in another state with it.
func TestTellsAfterMute(t *testing.T) {
	a, b, c := key(ruleR, 1), key(ruleR, 2), key(ruleS, 3)
	muted := func(e Episode) Episode { e.MutedBy = "silence:x"; return e }
	ea, eb, ec := ep(a, "firing", 0, nil, 1), ep(b, "firing", 0, nil, 2), ep(c, "firing", 0, nil, 3)
	aEnd, aNow, bEnd := ep(a, "firing", 0, tp(50), 4), ep(a, "nodata", 50, nil, 5), ep(b, "firing", 0, tp(50), 6)
	told := Last{Found: true, Firing: []Member{ea.Member}, Carried: []Member{eb.Member}}
	for _, k := range []struct {
		name string
		last Last
		win  RoutedWindow
		want bool
	}{
		{"told again", told, RoutedWindow{Active: []Episode{muted(ea), eb}, Unmuted: []Episode{muted(ea)}}, true},
		{"never told before", Last{}, RoutedWindow{Active: []Episode{muted(ec)}}, true},
		{"another group waits for it", Last{}, RoutedWindow{Active: []Episode{func(e Episode) Episode { e.MutedBy = askedMark; return e }(ec)}}, false},
		{"a new alert too", told, RoutedWindow{Active: []Episode{muted(ea), ec}}, false},
		{"a new alert alone", told, RoutedWindow{Active: []Episode{ea, ec}}, false},
		{"a repeat", told, RoutedWindow{Active: []Episode{ea, eb}}, false},
		{"NoData now", told, RoutedWindow{Active: []Episode{muted(aNow), eb}, Resolved: []Episode{aEnd}}, true},
		{"another's end", told, RoutedWindow{Active: []Episode{muted(aNow)}, Resolved: []Episode{aEnd, bEnd}}, false},
		{"NoData now, but no mute", told, RoutedWindow{Active: []Episode{aNow, muted(eb)}, Resolved: []Episode{aEnd}}, false},
		{"an end alone", told, RoutedWindow{Resolved: []Episode{aEnd, bEnd}}, false},
		{"the rule notifies anew", told, RoutedWindow{Active: []Episode{muted(ea), eb}, Fresh: true}, false},
	} {
		if got := tellsAfterMute(k.last, k.win); got != k.want {
			t.Errorf("%s: %v, want %v", k.name, got, k.want)
		}
	}
}
