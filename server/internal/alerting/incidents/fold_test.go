package incidents

import (
	"fmt"
	"maps"
	"math"
	"math/rand/v2"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// T0 is the tests' reference time.
var T0 = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

func at(m float64) time.Time { return T0.Add(time.Duration(m * float64(time.Minute))) }

// rule is the i-th rule id.
func rule(i int) uuid.UUID { return uuid.UUID{0x10, byte(i)} } //nolint:gosec // i < 256

func mem(r int, h byte) Member { return Member{Rule: rule(r), Hash: [8]byte{7: h}} }

var nextID int64

func ev(k Kind, m Member, entity string, t time.Time) Event {
	nextID++
	return Event{ID: nextID, Kind: k, Member: m, Severity: "SEV2", Entity: entity, At: t, Title: "rule"}
}

func enter(m Member, entity string, t time.Time) Event { return ev(Enter, m, entity, t) }
func leave(m Member, t time.Time) Event                { return ev(Leave, m, "", t) }

func late(e Event) Event {
	e.Late = true
	return e
}

// ids is a deterministic id counter.
func ids() func() uuid.UUID {
	n := 0
	return func() uuid.UUID {
		n++
		return uuid.UUID{0xee, 15: byte(n), 14: byte(n >> 8)} //nolint:gosec // the low 16 bits
	}
}

func sorted(evs ...Event) []Event {
	out := slices.Clone(evs)
	sort.SliceStable(out, func(i, j int) bool { return Less(out[i], out[j]) })
	return out
}

// of is the incident m was last active in (the one with m, latest by state order).
func of(t *testing.T, s *State, m Member) *Incident {
	t.Helper()
	var got *Incident
	for _, c := range s.Incidents {
		if _, ok := c.Members[m]; ok {
			got = c
		}
	}
	if got == nil {
		t.Fatalf("no incident holds %v", m)
	}
	return got
}

func TestScore(t *testing.T) {
	for _, c := range []struct {
		origin bool
		hops   int
		within bool
		want   float64
	}{{false, 0, true, 0.5}, {false, 0, false, 0.3}, {false, 1, true, 0.3*math.Exp(-1) + 0.2}, {false, -1, true, 0.2}, {true, -1, false, 0.5}} {
		if got := Score(c.origin, c.hops, c.within); math.Abs(got-c.want) > 1e-9 {
			t.Errorf("Score(%v, %d, %v) = %v, want %v", c.origin, c.hops, c.within, got, c.want)
		}
	}
	if got := Score(false, 1, true); math.Abs(got-0.3104) > 1e-4 {
		t.Errorf("one hop within = %v, want ≈ 0.3104", got)
	}
}

func TestClassify(t *testing.T) {
	for _, c := range []struct {
		to, sev string
		kind    Kind
		ok      bool
	}{
		{"firing", "SEV4", Enter, true}, {"pending", "SEV1", Enter, true}, {"pending", "SEV2", Enter, true},
		{"pending", "SEV3", 0, false}, {"pending", "SEV4", 0, false}, {"nodata", "SEV1", 0, false}, {"error", "SEV2", 0, false},
		{"normal", "SEV2", Leave, true}, {"resolved", "SEV3", Leave, true}, {"paused", "SEV1", Leave, true},
	} {
		k, ok := Classify(c.to, c.sev)
		if ok != c.ok || (ok && k != c.kind) {
			t.Errorf("Classify(%s, %s) = %v %v, want %v %v", c.to, c.sev, k, ok, c.kind, c.ok)
		}
	}
}

// AI-039: onsets on one entity chain within 10 min; other entities, and no entity, open their own.
func TestFoldOpensAndJoins(t *testing.T) {
	a, b, c, g, d, e, f := mem(1, 1), mem(2, 1), mem(3, 1), mem(4, 1), mem(5, 1), mem(6, 1), mem(6, 2)
	s := &State{}
	Fold(s, sorted(enter(a, "e1", at(0)), enter(b, "e1", at(8)), enter(c, "e1", at(17)), enter(g, "e1", at(30)),
		enter(d, "e2", at(1)), enter(e, "", at(2)), enter(f, "", at(2))), SameEntity, ids())
	if len(s.Incidents) != 5 {
		t.Fatalf("%d incidents, want 5", len(s.Incidents))
	}
	i1 := of(t, s, a)
	if of(t, s, b) != i1 || of(t, s, c) != i1 {
		t.Error("A, B and C are not in one incident")
	}
	if !i1.OpenedAt.Equal(at(0)) || !i1.LastOnsetAt.Equal(at(17)) || i1.Status != Open || len(i1.Members) != 3 {
		t.Errorf("incident 1: opened %v, last onset %v, status %v, %d members", i1.OpenedAt, i1.LastOnsetAt, i1.Status, len(i1.Members))
	}
	seen := map[*Incident]bool{i1: true}
	for _, m := range []Member{g, d, e, f} {
		x := of(t, s, m)
		if seen[x] {
			t.Errorf("%v shares an incident", m)
		}
		seen[x] = true
	}
}

// T16 §4.6: the last leave resolves; a re-entry within 15 min reopens the same incident; later, a new one.
func TestFoldLeaveResolveReopen(t *testing.T) {
	a, b := mem(1, 1), mem(2, 1)
	s := &State{}
	id := ids()
	Fold(s, sorted(enter(a, "e1", at(0)), enter(b, "e1", at(1)), leave(a, at(5))), SameEntity, id)
	if len(s.Incidents) != 1 || s.Incidents[0].Status != Open {
		t.Fatalf("after A leaves: %d incidents, want one open", len(s.Incidents))
	}
	inc := s.Incidents[0]
	Fold(s, []Event{leave(b, at(6))}, SameEntity, id)
	if inc.Status != Resolved || inc.ResolvedAt == nil || !inc.ResolvedAt.Equal(at(6)) {
		t.Fatalf("after B leaves: status %v, resolved %v; want resolved at T0+6m", inc.Status, inc.ResolvedAt)
	}
	Fold(s, []Event{enter(a, "e1", at(12))}, SameEntity, id)
	if len(s.Incidents) != 1 || inc.Status != Open || inc.ResolvedAt != nil || !inc.Members[a].Active {
		t.Fatalf("A at T0+12m: %d incidents, status %v; want the same incident reopened", len(s.Incidents), inc.Status)
	}
	Fold(s, []Event{leave(a, at(20))}, SameEntity, id)
	if inc.Status != Resolved || inc.ResolvedAt == nil || !inc.ResolvedAt.Equal(at(20)) {
		t.Fatalf("A leaves at T0+20m: status %v, resolved %v", inc.Status, inc.ResolvedAt)
	}
	Fold(s, []Event{enter(a, "e1", at(36))}, SameEntity, id)
	if len(s.Incidents) != 2 || s.Incidents[1].Status != Open || inc.Status != Resolved {
		t.Fatalf("A at T0+36m: %d incidents; want a new open one", len(s.Incidents))
	}
}

// Plan r2 #1: a late Leave before the newest Enter closes nothing.
func TestFoldLateLeave(t *testing.T) {
	a := mem(1, 1)
	s := &State{}
	id := ids()
	Fold(s, sorted(enter(a, "e1", at(0)), enter(a, "e1", at(20))), SameEntity, id)
	if len(s.Incidents) != 1 {
		t.Fatalf("%d incidents, want 1", len(s.Incidents))
	}
	inc := s.Incidents[0]
	Fold(s, []Event{late(leave(a, at(5)))}, SameEntity, id)
	if ms := inc.Members[a]; !ms.Active || !ms.LastEnterAt.Equal(at(20)) || inc.Status != Open {
		t.Fatalf("the late Leave at 10:05 changed A: active %v, last enter %v", ms.Active, ms.LastEnterAt)
	}
	Fold(s, []Event{leave(a, at(30))}, SameEntity, id)
	if inc.Status != Resolved || !inc.ResolvedAt.Equal(at(30)) || !inc.OpenedAt.Equal(at(0)) {
		t.Fatalf("after 10:30: status %v resolved %v opened %v", inc.Status, inc.ResolvedAt, inc.OpenedAt)
	}
	Fold(s, []Event{late(leave(a, at(25)))}, SameEntity, id)
	if !inc.ResolvedAt.Equal(at(30)) || len(s.Incidents) != 1 {
		t.Fatalf("the late Leave at 10:25 changed the incident: resolved %v", inc.ResolvedAt)
	}
}

// Plan r1 #2: events of one batch fold in event-time order, whatever their arrival.
func TestFoldOutOfOrderStart(t *testing.T) {
	a, b := mem(1, 1), mem(2, 1)
	bEv, aEv := enter(b, "e1", at(10)), enter(a, "e1", at(3))
	lateEvs, due, keep, _, _ := Settle(time.Time{}, time.Time{}, nil, []Event{bEv, aEv}, false, at(20), time.Time{})
	if len(lateEvs) != 0 || len(keep) != 0 || len(due) != 2 {
		t.Fatalf("settle: %d late, %d due, %d kept; want 0, 2, 0", len(lateEvs), len(due), len(keep))
	}
	s := &State{}
	Fold(s, due, SameEntity, ids())
	if len(s.Incidents) != 1 || !s.Incidents[0].OpenedAt.Equal(at(3)) {
		t.Fatalf("%d incidents; want one opened at T0+3m", len(s.Incidents))
	}
}

// Plan r1 #2: a late Enter may join an open incident (moving its start) but never touches a
// resolved one.
func TestFoldLateEvent(t *testing.T) {
	p, q, x, y := mem(1, 1), mem(2, 1), mem(3, 1), mem(4, 1)
	s := &State{}
	id := ids()
	Fold(s, sorted(enter(p, "e1", at(0)), leave(p, at(5)), enter(q, "e1", at(20))), SameEntity, id)
	if len(s.Incidents) != 2 {
		t.Fatalf("setup: %d incidents, want 2", len(s.Incidents))
	}
	res, open := s.Incidents[0], s.Incidents[1]
	Fold(s, []Event{late(enter(x, "e1", at(12))), late(enter(y, "e2", at(1)))}, SameEntity, id)
	if of(t, s, x) != open || !open.OpenedAt.Equal(at(12)) {
		t.Errorf("X: in %v, open incident opened %v; want X in the open one from T0+12m", of(t, s, x).ID, open.OpenedAt)
	}
	if res.Status != Resolved || !res.OpenedAt.Equal(at(0)) || !res.ResolvedAt.Equal(at(5)) || len(res.Members) != 1 {
		t.Errorf("the resolved incident changed: %+v", res)
	}
	if yi := of(t, s, y); yi == res || yi == open || len(s.Incidents) != 3 {
		t.Errorf("Y is not in its own incident (%d incidents)", len(s.Incidents))
	}
}

// prop:incident-fold-batching (plan r1 #2, #694 r1 #1): any arrival order within L and any batch
// split through Settle, each split with a random frontier at or before the earliest event still to
// arrive (equality included), with the state reloaded by the LoadIncidents filter between passes,
// fold to the same incidents and the same stamps as one Fold of every event in Less order, and no
// event is late.
func TestFoldBatching(t *testing.T) {
	r := rand.New(rand.NewPCG(678, 0)) //nolint:gosec // a seeded property test, not a secret
	opened, framed := 0, 0
	for seq := range 300 {
		evs, dels := genSequence(r)
		want, wantStamps := foldOnce(evs, dels)
		opened += strings.Count(want, "#")
		got, gotStamps, lateSeen, early := foldBatched(r, evs, dels)
		framed += early
		if lateSeen {
			t.Fatalf("sequence %d: an event was late", seq)
		}
		if got != want {
			t.Fatalf("sequence %d: batched fold differs\n got:\n%s\nwant:\n%s", seq, got, want)
		}
		if gotStamps != wantStamps {
			t.Fatalf("sequence %d: batched stamps differ\n got:\n%s\nwant:\n%s", seq, gotStamps, wantStamps)
		}
	}
	if opened < 300 {
		t.Errorf("%d incidents over 300 sequences: the property is vacuous", opened)
	}
	if framed < 300 {
		t.Errorf("%d events folded before the watermark passed them: the frontier is vacuous", framed)
	}
}

// stampText is a deterministic text of stamps, sorted.
func stampText(st []Stamp) string {
	lines := make([]string, 0, len(st))
	for _, s := range st {
		lines = append(lines, fmt.Sprintf("%v %s %s", s.Member, s.At.Format("15:04:05.000"), s.Incident))
	}
	sort.Strings(lines)
	return strings.Join(lines, "\n")
}

type arrival struct {
	e  Event
	at time.Time
}

// genSequence is one random history: 6 rules × 3 hashes, each alert with a fixed entity of
// {e1, e2, e3, ""}, random kinds and severities 0 to 6 min apart, and some rule deletions.
func genSequence(r *rand.Rand) ([]arrival, map[uuid.UUID]time.Time) {
	ents := []string{"e1", "e2", "e3", ""}
	entity := map[Member]string{}
	for i := range 6 {
		for h := range 3 {
			entity[mem(i, byte(h))] = ents[r.IntN(len(ents))]
		}
	}
	sevs := []string{"SEV1", "SEV2", "SEV3", "SEV4"}
	n := 20 + r.IntN(60)
	t := T0
	var out []arrival
	for range n {
		t = t.Add(time.Duration(r.IntN(361)) * time.Second)
		m := mem(r.IntN(6), byte(r.IntN(3))) //nolint:gosec // < 3
		k := Leave
		if r.IntN(3) > 0 {
			k = Enter
		}
		e := Event{Kind: k, Member: m, Severity: sevs[r.IntN(4)], Entity: entity[m], At: t, Title: fmt.Sprintf("rule %d", m.Rule[1])}
		jitter := time.Duration(r.Int64N(int64(Lateness)))
		out = append(out, arrival{e: e, at: t.Add(jitter)})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].at.Before(out[j].at) })
	for i := range out {
		out[i].e.ID = int64(i + 1)
	}
	dels := map[uuid.UUID]time.Time{}
	for i := range 6 {
		if r.IntN(4) == 0 {
			dels[rule(i)] = T0.Add(time.Duration(r.Int64N(int64(t.Sub(T0) + time.Minute))))
		}
	}
	return out, dels
}

// foldOnce is the reference: every event, deletions applied, one Fold in Less order, numbered in
// state order.
func foldOnce(arr []arrival, dels map[uuid.UUID]time.Time) (string, string) {
	evs := make([]Event, 0, len(arr))
	for _, a := range arr {
		evs = append(evs, a.e)
	}
	evs = ApplyDeletions(evs, dels, T0.Add(1000*time.Hour), time.Time{})
	s := &State{}
	st := Fold(s, sorted(evs...), SameEntity, ids())
	for i, c := range s.Incidents {
		c.Number = int64(i + 1)
	}
	return dump(s.Incidents), stampText(st)
}

// foldBatched runs the arrivals through Settle in random splits, each with a random frontier at
// or before the earliest event still to arrive, loading the state as the grouper does between
// passes. It reports whether any event was late, and how many were due before the watermark
// passed them (by the frontier).
func foldBatched(r *rand.Rand, arr []arrival, dels map[uuid.UUID]time.Time) (string, string, bool, int) {
	store := map[uuid.UUID]*Incident{}
	var number int64
	var w, f time.Time
	var pending []Event
	var stamps []Stamp
	newID := ids()
	lateSeen, early := false, 0
	pass := func(fresh []Event, full bool, now, fnew time.Time) {
		lt, due, keep, w2, f2 := Settle(w, f, pending, fresh, full, now, fnew)
		lateSeen = lateSeen || len(lt) > 0
		for _, e := range due {
			if e.At.After(w2) {
				early++
			}
		}
		pending, w, f = keep, w2, f2
		// RuleDeletions: the deleted rules of the due events and of the active members.
		d := map[uuid.UUID]time.Time{}
		for _, e := range due {
			if t, ok := dels[e.Member.Rule]; ok {
				d[e.Member.Rule] = t
			}
		}
		for _, c := range store {
			for m, ms := range c.Members {
				if t, ok := dels[m.Rule]; ok && ms.Active {
					d[m.Rule] = t
				}
			}
		}
		evs := sorted(ApplyDeletions(due, d, w2, f2)...)
		if len(evs) == 0 {
			return
		}
		since := evs[0].At.Add(-activityWindow)
		s := &State{}
		for _, c := range store {
			if c.Status == Open || !c.ResolvedAt.Before(since) {
				s.Incidents = append(s.Incidents, clone(c))
			}
		}
		sort.Slice(s.Incidents, func(i, j int) bool { return s.Incidents[i].Number < s.Incidents[j].Number })
		stamps = append(stamps, Fold(s, evs, SameEntity, newID)...)
		for _, c := range s.Incidents {
			if c.Number == 0 {
				number++
				c.Number = number
			}
			store[c.ID] = clone(c)
		}
	}
	for i := 0; i < len(arr); {
		k := min(1+r.IntN(12), len(arr)-i)
		fresh := make([]Event, 0, k)
		for _, a := range arr[i : i+k] {
			fresh = append(fresh, a.e)
		}
		now := arr[i+k-1].at
		i += k
		// The frontier: at or before the earliest event still to arrive (equal one time in three).
		fnew := now
		if i < len(arr) {
			next := arr[i].e.At
			for _, a := range arr[i:] {
				next = earlier(next, a.e.At)
			}
			fnew = next
			if r.IntN(3) > 0 {
				fnew = next.Add(-time.Duration(r.Int64N(int64(3 * time.Minute))))
			}
		}
		pass(fresh, r.IntN(2) == 0, now, fnew)
	}
	pass(nil, false, arr[len(arr)-1].at.Add(time.Hour), time.Time{})
	all := make([]*Incident, 0, len(store))
	for _, c := range store {
		all = append(all, c)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Number < all[j].Number })
	return dump(all), stampText(stamps), lateSeen, early
}

func clone(c *Incident) *Incident {
	out := *c
	out.Dirty = false
	out.Members = make(map[Member]*MemberState, len(c.Members))
	for m, ms := range c.Members {
		x := *ms
		x.Dirty = false
		out.Members[m] = &x
	}
	return &out
}

func ts(t *time.Time) string {
	if t == nil {
		return "-"
	}
	return t.Format("15:04:05.000")
}

// dump is a deterministic text of incidents and their members (without the dirty flags).
func dump(incs []*Incident) string {
	var b strings.Builder
	for _, c := range incs {
		fmt.Fprintf(&b, "#%d %s %s %q %s st=%d open=%s onset=%s act=%s res=%s\n", c.Number, c.ID, c.Severity, c.Title, ownerOf(c.OwnerTeam),
			c.Status, ts(&c.OpenedAt), ts(&c.LastOnsetAt), ts(&c.LastActivityAt), ts(c.ResolvedAt))
		ms := slices.SortedFunc(maps.Keys(c.Members), func(x, y Member) int {
			return strings.Compare(fmt.Sprint(x), fmt.Sprint(y))
		})
		for _, m := range ms {
			x := c.Members[m]
			fmt.Fprintf(&b, "  %v ent=%q joined=%s enter=%s active=%v left=%s\n", m, x.Entity, ts(&x.JoinedAt), ts(&x.LastEnterAt), x.Active, ts(x.LeftAt))
		}
	}
	return b.String()
}

func ownerOf(u *uuid.UUID) string {
	if u == nil {
		return "-"
	}
	return u.String()
}

// Code review r1 #2: a late Enter inside a closed interval of a resolved incident makes a fresh
// decision against the open incidents, whether or not that resolved incident was loaded (which
// depends on the other due events of the batch). A{e1} was in R over [T0, T0+10m]; the watermark
// is T0+20m; a late Enter of A at T0+5m arrives alone, or with an unrelated due Enter B{e2} at
// T0+21m whose time loads R (resolved at or after T0+21m − 15m).
func TestFoldLateEnterLoadIndependent(t *testing.T) {
	a, b := mem(1, 1), mem(2, 1)
	base := &State{}
	Fold(base, sorted(enter(a, "e1", at(0)), leave(a, at(10))), SameEntity, ids())
	if len(base.Incidents) != 1 || base.Incidents[0].Status != Resolved {
		t.Fatal("setup: R is not resolved")
	}
	base.Incidents[0].Number = 1
	lateA := late(enter(a, "e1", at(5)))
	dueB := enter(b, "e2", at(21))
	// Alone: no due event, the grouper loads the open incidents only (R is not loaded).
	alone := &State{}
	Fold(alone, []Event{lateA}, SameEntity, ids())
	// With B: R is loaded and B folds after the late events.
	with := &State{Incidents: []*Incident{clone(base.Incidents[0])}}
	Fold(with, []Event{lateA, dueB}, SameEntity, ids())
	of := func(s *State) string {
		for _, c := range s.Incidents {
			if c.Number == 1 {
				continue
			}
			if _, ok := c.Members[a]; ok {
				return dump([]*Incident{c})
			}
		}
		return "none"
	}
	if got, want := of(with), of(alone); got != want || want == "none" {
		t.Errorf("A's incident with B in the batch:\n%s\nalone:\n%s", got, want)
	}
	if r := with.Incidents[0]; r.Status != Resolved || !r.OpenedAt.Equal(at(0)) || !r.ResolvedAt.Equal(at(10)) || r.Members[a].Active {
		t.Errorf("the late Enter touched the resolved incident: %s", dump([]*Incident{r}))
	}
}

// TestFoldStamps (#694 §4.2): every folded Enter is stamped with the incident it touched (a join,
// a new incident, a re-entry), every Leave that ends a member with the incident it left; an ignored
// (stale) Leave is not stamped.
func TestFoldStamps(t *testing.T) {
	a, b, c := mem(1, 1), mem(2, 1), mem(3, 1)
	s := &State{}
	id := ids()
	evs := sorted(enter(a, "e1", at(0)), enter(b, "e1", at(1)), enter(c, "", at(2)), leave(a, at(5)), enter(a, "e1", at(8)))
	st := Fold(s, evs, SameEntity, id)
	st = append(st, Fold(s, []Event{leave(a, at(6))}, SameEntity, id)...) // stale: A re-entered at T0+8m
	if len(s.Incidents) != 2 {
		t.Fatalf("%d incidents, want 2", len(s.Incidents))
	}
	i1, i2 := s.Incidents[0].ID, s.Incidents[1].ID
	want := stampText([]Stamp{{a, at(0), i1}, {b, at(1), i1}, {a, at(5), i1}, {a, at(8), i1}, {c, at(2), i2}})
	if got := stampText(st); got != want {
		t.Errorf("stamps:\n%s\nwant:\n%s", got, want)
	}
	// A recovery's Fresh Enter is not stamped (no transition at the episode start is rewritten).
	fresh := enter(mem(4, 1), "e9", at(30))
	fresh.Fresh = true
	if st := Fold(s, []Event{{Kind: Cut, At: at(29)}, fresh}, SameEntity, id); len(st) != 0 {
		t.Errorf("recovery stamps %v, want none", st)
	}
}

// TestFoldHumanResolvedNoReentry (#695 §4.4): a member of an incident a human resolved never
// re-enters it; its next Enter opens (or joins) another. The control, resolved by the grouper,
// reopens as before.
func TestFoldHumanResolvedNoReentry(t *testing.T) {
	for _, human := range []bool{true, false} {
		a := mem(1, 1)
		left, resolved := at(5), at(5)
		i1 := &Incident{ID: uuid.UUID{0xaa, 1}, Number: 1, Title: "rule", Severity: "SEV2", Status: Resolved, OpenedAt: at(0), LastOnsetAt: at(0),
			LastActivityAt: at(5), ResolvedAt: &resolved, HumanResolved: human,
			Members: map[Member]*MemberState{a: {Entity: "e1", JoinedAt: at(0), LastEnterAt: at(0), Active: false, LeftAt: &left}}}
		s := &State{Incidents: []*Incident{i1}}
		Fold(s, sorted(leave(a, at(6)), enter(a, "e1", at(8))), SameEntity, ids())
		if human {
			if len(s.Incidents) != 2 {
				t.Fatalf("human-resolved: %d incidents, want I1 and a new I2", len(s.Incidents))
			}
			i2 := s.Incidents[1]
			if ms := i2.Members[a]; i2.Status != Open || ms == nil || !ms.Active {
				t.Errorf("human-resolved: I2 status %v, A %+v; want A active in an open I2", i2.Status, ms)
			}
			if ms := i1.Members[a]; i1.Status != Resolved || i1.Dirty || ms.Active || ms.Dirty || !ms.LeftAt.Equal(at(5)) {
				t.Errorf("human-resolved: I1 changed (status %v, dirty %v, A %+v)", i1.Status, i1.Dirty, ms)
			}
			continue
		}
		if len(s.Incidents) != 1 || i1.Status != Open || !i1.Members[a].Active || i1.ResolvedAt != nil {
			t.Errorf("grouper-resolved: %d incidents, I1 status %v; want I1 reopened with A active", len(s.Incidents), i1.Status)
		}
	}
}
