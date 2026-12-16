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

// prop:incident-fold-batching (plan r1 #2, #694 r1 #1, #693): any arrival order within L and any
// batch split through Settle, each split with a random frontier at or before the earliest event
// still to arrive (equality included), with the state reloaded by the LoadIncidents filter between
// passes, and stage-1 results stamped at their first read (StampAt) and folded once settled, fold
// to the same incidents (members, roles, origins and merges) and the same stamps as one Fold of
// every event, the results at their stamped times, in Less order; no event is late. The hops are
// GraphHops over e1–e2–e3 (a scan), and nil (the indexed candidates, #737).
func TestFoldBatching(t *testing.T) {
	for _, hc := range []struct {
		name string
		hops Hops
	}{{"graph", propGraph}, {"indexed", nil}} {
		t.Run(hc.name, func(t *testing.T) { foldBatching(t, hc.hops) })
	}
}

func foldBatching(t *testing.T, hops Hops) {
	r := rand.New(rand.NewPCG(678, 0)) //nolint:gosec // a seeded property test, not a secret
	opened, framed, merges, clears := 0, 0, 0, 0
	for seq := range 300 {
		evs, dels, res := genSequence(r)
		for _, x := range res {
			if x.Origin.Unit == "" {
				clears++
			}
		}
		got, gotStamps, lateSeen, early, stamped := foldBatched(r, evs, dels, res, hops)
		want, wantStamps := foldOnce(evs, dels, stamped, hops)
		opened += strings.Count(want, "#")
		merges += strings.Count(want, " merged=ee")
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
	if merges < 100 {
		t.Errorf("%d merges over 300 sequences: the merge property is vacuous", merges)
	}
	if clears < 50 {
		t.Errorf("%d clears over 300 sequences: the clear is vacuous", clears)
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

// propGraph is the property's topology: e1–e2–e3.
var propGraph = GraphHops(chain("e1", "e2", "e3"))

// genSequence is one random history: 6 rules × 3 hashes, each alert with a fixed entity of
// {e1, e2, e3, ""}, random kinds and severities 0 to 6 min apart, some rule deletions, and 0 to 4
// stage-1 results (created in the first 30 minutes, while the first incidents are likely open, for
// the k-th incident created, k in 1..6, unit u1 or u2, explaining a subset of {e1, e2, e3}, one in
// five followed by a clear; At is their creation, stamped later).
func genSequence(r *rand.Rand) ([]arrival, map[uuid.UUID]time.Time, []Event) {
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
	var res []Event
	base := T0.Add(time.Duration(r.Int64N(int64(t.Sub(T0)/2 + time.Minute))))
	for i := range max(r.IntN(5), r.IntN(5), r.IntN(5)) {
		var ex []string
		for _, e := range []string{"e1", "e2", "e3"} {
			if r.IntN(2) == 0 {
				ex = append(ex, e)
			}
		}
		k := 1 + r.IntN(6)
		created := base.Add(time.Duration(r.Int64N(int64(3 * time.Minute))))
		res = append(res, Event{ID: int64(1000 + i), Kind: Analysis, Incident: uuid.UUID{0xee, 15: byte(k)}, At: created, //nolint:gosec // k ≤ 6
			Origin: &Origin{Unit: []string{"u1", "u2"}[r.IntN(2)], Entity: ents[r.IntN(len(ents))], Explained: ex}})
		// One result in five is followed by a clear (#706, ADR-0082: no unit, entity or explained
		// entity) for a random incident, up to 3 minutes later.
		if r.IntN(5) == 0 {
			res = append(res, Event{ID: int64(2000 + i), Kind: Analysis, Incident: uuid.UUID{0xee, 15: byte(1 + r.IntN(6))}, //nolint:gosec // ≤ 6
				At: created.Add(time.Duration(r.Int64N(int64(3 * time.Minute)))), Origin: &Origin{}})
		}
	}
	return out, dels, res
}

// foldOnce is the reference: every event, deletions applied, and the stamped results, one Fold in
// Less order, numbered in state order.
func foldOnce(arr []arrival, dels map[uuid.UUID]time.Time, res []Event, hops Hops) (string, string) {
	evs := make([]Event, 0, len(arr)+len(res))
	for _, a := range arr {
		evs = append(evs, a.e)
	}
	evs = ApplyDeletions(evs, dels, T0.Add(1000*time.Hour), time.Time{})
	evs = append(evs, res...)
	s := &State{}
	st := Fold(s, sorted(evs...), hops, ids())
	for i, c := range s.Incidents {
		c.Number = int64(i + 1)
	}
	return dump(s.Incidents), stampText(st)
}

// foldBatched runs the arrivals through Settle in random splits, each with a random frontier at
// or before the earliest event still to arrive, loading the state as the grouper does between
// passes. A result created by a pass's time is stamped at that pass (StampAt over the committed
// bounds) and held with the other events. It reports whether any event was late, how many were
// due before the watermark passed them (by the frontier), and the results as stamped.
func foldBatched(r *rand.Rand, arr []arrival, dels map[uuid.UUID]time.Time, res []Event, hops Hops) (string, string, bool, int, []Event) {
	store := map[uuid.UUID]*Incident{}
	var number int64
	var w, f time.Time
	var pending, stamped []Event
	var stamps []Stamp
	unread := slices.Clone(res)
	newID := ids()
	lateSeen, early := false, 0
	pass := func(fresh []Event, full bool, now, fnew time.Time) {
		var wp, fp *time.Time
		if !w.IsZero() {
			wp = &w
		}
		if !f.IsZero() {
			fp = &f
		}
		kept := unread[:0:0]
		for _, x := range unread {
			if x.At.After(now) {
				kept = append(kept, x)
				continue
			}
			x.At = StampAt(x.At, wp, fp)
			o := *x.Origin
			o.At = x.At
			x.Origin = &o
			stamped = append(stamped, x)
			pending = append(pending, x)
		}
		unread = kept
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
			if t, ok := dels[e.Member.Rule]; ok && e.Kind != Analysis {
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
		stamps = append(stamps, Fold(s, evs, hops, newID)...)
		for _, c := range s.Incidents {
			if c.Number == 0 {
				number++
				c.Number = number
			}
			store[c.ID] = clone(c)
		}
		// RepointMerged: the incidents not loaded follow every merge, in order.
		for _, p := range s.Repoints {
			for _, c := range store {
				if c.MergedInto != nil && *c.MergedInto == p.From {
					into := p.Into
					c.MergedInto = &into
				}
			}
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
	end := arr[len(arr)-1].at.Add(time.Hour)
	pass(nil, false, end, time.Time{})
	pass(nil, false, end.Add(time.Hour), time.Time{})
	all := make([]*Incident, 0, len(store))
	for _, c := range store {
		all = append(all, c)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Number < all[j].Number })
	return dump(all), stampText(stamps), lateSeen, early, stamped
}

func clone(c *Incident) *Incident {
	out := *c
	out.Dirty, out.fresh, out.reopened, out.merged = false, false, false, false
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
		fmt.Fprintf(&b, "#%d %s %s %q %s st=%d open=%s onset=%s act=%s res=%s merged=%s origin=%s\n", c.Number, c.ID, c.Severity, c.Title,
			ownerOf(c.OwnerTeam), c.Status, ts(&c.OpenedAt), ts(&c.LastOnsetAt), ts(&c.LastActivityAt), ts(c.ResolvedAt), ownerOf(c.MergedInto),
			originText(c.Origin))
		ms := slices.SortedFunc(maps.Keys(c.Members), func(x, y Member) int {
			return strings.Compare(fmt.Sprint(x), fmt.Sprint(y))
		})
		for _, m := range ms {
			x := c.Members[m]
			fmt.Fprintf(&b, "  %v ent=%q joined=%s enter=%s active=%v left=%s role=%d\n", m, x.Entity, ts(&x.JoinedAt), ts(&x.LastEnterAt), x.Active,
				ts(x.LeftAt), x.Role)
		}
	}
	return b.String()
}

func originText(o *Origin) string {
	if o == nil {
		return "-"
	}
	return fmt.Sprintf("%s/%s/%v@%s", o.Unit, o.Entity, o.Explained, ts(&o.At))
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

// analysis is a stage-1 result for incident inc at t (#693).
func analysis(inc uuid.UUID, unit, entity string, explained []string, t time.Time) Event {
	nextID++
	return Event{ID: nextID, Kind: Analysis, Incident: inc, At: t, Origin: &Origin{Unit: unit, Entity: entity, Explained: explained, At: t}}
}

// mk is incident n (id aa n) with its members: open when one is active, else resolved at its
// latest activity.
func mk(n int, ms map[Member]*MemberState) *Incident {
	c := &Incident{ID: uuid.UUID{0xaa, byte(n)}, Number: int64(n), Title: "rule", Severity: "SEV2", Status: Resolved, Members: ms} //nolint:gosec // n < 256
	first := true
	for _, x := range ms {
		if first || x.JoinedAt.Before(c.OpenedAt) {
			c.OpenedAt = x.JoinedAt
		}
		first = false
		c.LastOnsetAt = later(c.LastOnsetAt, x.LastEnterAt)
		a := x.LastEnterAt
		if x.LeftAt != nil {
			a = later(a, *x.LeftAt)
		}
		c.LastActivityAt = later(c.LastActivityAt, a)
		if x.Active {
			c.Status = Open
		}
	}
	if c.Status == Resolved {
		r := c.LastActivityAt
		c.ResolvedAt = &r
	}
	return c
}

// act is an active member on ent, joined at j and last entered at e.
func act(ent string, j, e time.Time) *MemberState {
	return &MemberState{Entity: ent, JoinedAt: j, LastEnterAt: e, Active: true}
}

// gone is an inactive member on ent, joined at j, last entered at e, left at l.
func gone(ent string, j, e, l time.Time) *MemberState {
	return &MemberState{Entity: ent, JoinedAt: j, LastEnterAt: e, LeftAt: &l}
}

func withOrigin(c *Incident, unit, entity string, explained ...string) *Incident {
	c.Origin = &Origin{Unit: unit, Entity: entity, Explained: explained, At: at(0)}
	return c
}

func mergedInto(c *Incident) string {
	if c.MergedInto == nil {
		return "-"
	}
	return c.MergedInto.String()
}

// TestLessAnalysis (§3.2): at equal times Leave < Analysis < Enter, and two results by incident.
func TestLessAnalysis(t *testing.T) {
	a, b := uuid.UUID{0x02}, uuid.UUID{0x01}
	l, an, e := leave(mem(1, 1), T0), analysis(a, "u", "", nil, T0), enter(mem(1, 1), "e1", T0)
	got := sorted(e, an, l)
	if got[0].Kind != Leave || got[1].Kind != Analysis || got[2].Kind != Enter {
		t.Errorf("order %v %v %v, want Leave, Analysis, Enter", got[0].Kind, got[1].Kind, got[2].Kind)
	}
	x, y := analysis(a, "u", "", nil, T0), analysis(b, "u", "", nil, T0) // x has the lower id
	if got := sorted(x, y); got[0].Incident != b {
		t.Errorf("first result names %v, want the lower incident %v", got[0].Incident, b)
	}
}

// Code review r1 #1 (#706): the origin term holds only while the origin episode is at most an hour
// old at the alert's time and still live: an incident kept active past the hour takes no alert by
// its origin, nor does one whose origin episode ended before its clear folded.
func TestFoldOriginJoinAgeAndLiveness(t *testing.T) {
	for _, x := range []struct {
		name  string
		at    float64
		ended bool
		join  bool
	}{{"within the hour", 50, false, true}, {"past the hour", 90, false, false}, {"episode ended", 50, true, false}} {
		a, b, d := mem(1, 1), mem(2, 1), mem(3, 1)
		// I1: A on e1 since T0 (the origin's episode), B on e9 keeping it active.
		i1 := mk(1, map[Member]*MemberState{a: act("e1", at(0), at(0)), b: act("e9", at(x.at-5), at(x.at-5))})
		i1.Origin = &Origin{Unit: "e2:e1@2026-12-01T10:00:00.000Z", Entity: "e1", Explained: []string{"e1", "e2"}, At: at(1), Onset: T0,
			Ended: x.ended}
		s := &State{Incidents: []*Incident{i1}}
		Fold(s, []Event{enter(d, "e2", at(x.at))}, SameEntity, ids())
		if got := of(t, s, d) == i1; got != x.join {
			t.Errorf("%s: D joined I1 %v, want %v", x.name, got, x.join)
		}
	}
	if on, ok := UnitOnset("e2:e1@2026-12-01T10:00:00.000Z"); !ok || !on.Equal(T0) {
		t.Errorf("UnitOnset = %v %v, want T0", on, ok)
	}
	if _, ok := UnitOnset("psp-unit"); ok {
		t.Error("UnitOnset read an onset from a unit without one")
	}
}

// AI-039: an alert on an entity the origin explains joins by the origin term; others do not; an
// incident past its activity window takes no join.
func TestFoldOriginJoins(t *testing.T) {
	a, b, c, d := mem(1, 1), mem(2, 1), mem(3, 1), mem(4, 1)
	s := &State{}
	id := ids()
	Fold(s, []Event{enter(a, "e1", at(0))}, SameEntity, id)
	i1 := s.Incidents[0]
	st := Fold(s, sorted(analysis(i1.ID, "psp", "e1", []string{"e1", "e2"}, at(1)), enter(b, "e2", at(2)), enter(c, "e9", at(3)),
		enter(d, "e2", at(40))), SameEntity, id)
	if of(t, s, b) != i1 {
		t.Fatalf("B is not in I1 (score 0.7)")
	}
	if i2 := of(t, s, c); i2 == i1 || len(s.Incidents) != 3 || of(t, s, d) == i1 || of(t, s, d) == i2 {
		t.Errorf("%d incidents; want C in I2 and D in a new I3", len(s.Incidents))
	}
	if i1.Origin == nil || i1.Origin.Unit != "psp" || !i1.Origin.At.Equal(at(1)) {
		t.Errorf("I1 origin %+v", i1.Origin)
	}
	if ra, rb, rc := i1.Members[a].Role, i1.Members[b].Role, of(t, s, c).Members[c].Role; ra != RoleOrigin || rb != RoleVictim || rc != RoleNone {
		t.Errorf("roles A %v B %v C %v, want origin, victim, none", ra, rb, rc)
	}
	if len(st) != 3 {
		t.Errorf("%d stamps, want 3 (the Enters)", len(st))
	}
}

// Issue #693 Merges: incidents sharing an origin unit merge into the lowest number, compressed
// to one hop; merges add no stamp.
func TestFoldOriginMerge(t *testing.T) {
	a, b, c := mem(1, 1), mem(2, 1), mem(3, 1)
	s := &State{}
	id := ids()
	Fold(s, sorted(enter(a, "e1", at(0)), enter(b, "e2", at(1)), enter(c, "e3", at(2))), SameEntity, id)
	if len(s.Incidents) != 3 {
		t.Fatalf("setup: %d incidents", len(s.Incidents))
	}
	for i, x := range s.Incidents {
		x.Number = int64(i + 1)
	}
	i1, i2, i3 := s.Incidents[0], s.Incidents[1], s.Incidents[2]
	ex := []string{"e1", "e2", "e3"}
	st := Fold(s, []Event{analysis(i3.ID, "u", "e3", ex, at(3)), analysis(i2.ID, "u", "e3", ex, at(4))}, SameEntity, id)
	if i3.MergedInto == nil || *i3.MergedInto != i2.ID || i3.Status != Resolved || i2.Status != Open || i2.MergedInto != nil {
		t.Fatalf("after T0+4m: I3 merged into %s (status %v), I2 status %v; want I3 into I2", mergedInto(i3), i3.Status, i2.Status)
	}
	st = append(st, Fold(s, []Event{analysis(i1.ID, "u", "e3", ex, at(5))}, SameEntity, id)...)
	if mergedInto(i2) != i1.ID.String() || mergedInto(i3) != i1.ID.String() || i1.MergedInto != nil {
		t.Fatalf("after T0+5m: I2 into %s, I3 into %s; want both into I1", mergedInto(i2), mergedInto(i3))
	}
	if i1.Status != Open || len(i1.Members) != 3 || !i1.OpenedAt.Equal(at(0)) {
		t.Errorf("I1: status %v, %d members, opened %v", i1.Status, len(i1.Members), i1.OpenedAt)
	}
	for _, m := range []Member{a, b, c} {
		if ms := i1.Members[m]; ms == nil || !ms.Active {
			t.Errorf("%v is not active in I1", m)
		}
	}
	if i2.Status != Resolved || !i2.ResolvedAt.Equal(at(5)) || i3.Status != Resolved || !i3.ResolvedAt.Equal(at(4)) {
		t.Errorf("I2 %v at %s, I3 %v at %s; want resolved at the merges", i2.Status, ts(i2.ResolvedAt), i3.Status, ts(i3.ResolvedAt))
	}
	for _, x := range []struct {
		c *Incident
		m Member
		t time.Time
	}{{i3, c, at(4)}, {i2, b, at(5)}, {i2, c, at(5)}} {
		if ms := x.c.Members[x.m]; ms.Active || ms.LeftAt == nil || !ms.LeftAt.Equal(x.t) {
			t.Errorf("%v in a loser: active %v left %s, want left at %v", x.m, ms.Active, ts(ms.LeftAt), x.t)
		}
	}
	if i1.Members[c].Role != RoleOrigin || i1.Members[a].Role != RoleVictim || i1.Members[b].Role != RoleVictim {
		t.Errorf("roles A %v B %v C %v, want victim, victim, origin", i1.Members[a].Role, i1.Members[b].Role, i1.Members[c].Role)
	}
	if len(st) != 0 {
		t.Errorf("merges stamped %v", st)
	}
	if want := []Repoint{{i3.ID, i2.ID}, {i2.ID, i1.ID}}; !slices.Equal(s.Repoints, want) {
		t.Errorf("repoints %v, want %v", s.Repoints, want)
	}
}

// ADR-0082: a clear (no unit) removes the origin and the roles and never merges; a later result
// with the unit the cleared incident had merges nothing into it.
func TestFoldOriginClear(t *testing.T) {
	if ex, err := ValidateOrigin("", "", nil); err != nil || len(ex) != 0 {
		t.Fatalf("ValidateOrigin of a clear: %v %v, want accepted", ex, err)
	}
	if _, err := ValidateOrigin("", "e1", nil); err == nil {
		t.Error("ValidateOrigin accepted a clear naming an entity")
	}
	if _, err := ValidateOrigin("", "", []string{"e1"}); err == nil {
		t.Error("ValidateOrigin accepted a clear explaining an entity")
	}
	a, b := mem(1, 1), mem(2, 1)
	i1 := withOrigin(mk(1, map[Member]*MemberState{a: act("e1", at(0), at(0))}), "u", "e1", "e1")
	i1.Members[a].Role = RoleOrigin
	i2 := mk(2, map[Member]*MemberState{b: act("e1", at(1), at(1))})
	s := &State{Incidents: []*Incident{i1, i2}}
	Fold(s, []Event{{ID: 1, Kind: Analysis, Incident: i1.ID, At: at(5), Origin: &Origin{}}, analysis(i2.ID, "u", "e1", []string{"e1"}, at(6))},
		SameEntity, ids())
	if i1.Origin != nil || !i1.Dirty || i1.Members[a].Role != RoleNone || !i1.Members[a].Dirty {
		t.Errorf("I1 after the clear: origin %+v, dirty %v, A %+v; want no origin, A none", i1.Origin, i1.Dirty, i1.Members[a])
	}
	if i1.MergedInto != nil || i2.MergedInto != nil || i1.Status != Open || i2.Status != Open || len(s.Repoints) != 0 {
		t.Errorf("a merge: I1 into %s, I2 into %s", mergedInto(i1), mergedInto(i2))
	}
	if i2.Origin == nil || i2.Origin.Unit != "u" || i2.Members[b].Role != RoleOrigin {
		t.Errorf("I2 origin %+v, B %v; want u, origin", i2.Origin, i2.Members[b].Role)
	}
	// A clear on a merged incident is ignored.
	i3 := withOrigin(mk(3, map[Member]*MemberState{mem(3, 1): gone("e3", at(0), at(0), at(1))}), "v", "e3")
	i3.MergedInto = &i2.ID
	s.Incidents = append(s.Incidents, i3)
	Fold(s, []Event{{ID: 2, Kind: Analysis, Incident: i3.ID, At: at(7), Origin: &Origin{}}}, SameEntity, ids())
	if i3.Origin == nil || i3.Origin.Unit != "v" {
		t.Errorf("the clear of merged I3 applied: %+v", i3.Origin)
	}
}

// T16-012, #695: a sticky member, a resolve and a human resolve keep an incident out of a merge; a
// result for a merged incident is ignored.
func TestFoldMergeSkips(t *testing.T) {
	a, b, c, d, e := mem(1, 1), mem(2, 1), mem(3, 1), mem(4, 1), mem(5, 1)
	i1 := withOrigin(mk(1, map[Member]*MemberState{a: act("e1", at(0), at(0))}), "u", "e1")
	sb := act("e2", at(0), at(0))
	sb.Sticky = true
	i2 := withOrigin(mk(2, map[Member]*MemberState{b: sb}), "u", "e2")
	i3 := withOrigin(mk(3, map[Member]*MemberState{c: gone("e3", at(0), at(0), at(1))}), "u", "e3")
	i4 := withOrigin(mk(4, map[Member]*MemberState{d: gone("e4", at(0), at(0), at(1))}), "u", "e4")
	i4.HumanResolved = true
	i5 := withOrigin(mk(5, map[Member]*MemberState{e: gone("e5", at(0), at(0), at(1))}), "u", "e5")
	i5.MergedInto = &i1.ID
	s := &State{Incidents: []*Incident{i1, i2, i3, i4, i5}}
	before := dump(s.Incidents[1:4])
	Fold(s, []Event{analysis(i1.ID, "u", "e1x", nil, at(10)), analysis(i5.ID, "u", "e9", nil, at(11))}, SameEntity, ids())
	if i1.Origin == nil || i1.Origin.Entity != "e1x" {
		t.Errorf("I1's origin %+v, want e1x", i1.Origin)
	}
	if after := dump(s.Incidents[1:4]); after != before || i1.MergedInto != nil || i1.Status != Open || len(i1.Members) != 1 {
		t.Errorf("a merge happened:\nbefore %s\nafter  %s", before, after)
	}
	if i5.Origin.Entity != "e5" || mergedInto(i5) != i1.ID.String() || len(s.Repoints) != 0 {
		t.Errorf("the result for merged I5 applied: origin %+v, merged into %s, repoints %v", i5.Origin, mergedInto(i5), s.Repoints)
	}
}

// Plan r1 #1: the incidents with a sticky member are removed from the merge set before the
// survivor is chosen.
func TestFoldMergeStickyLowest(t *testing.T) {
	a, b, c, d := mem(1, 1), mem(2, 1), mem(3, 1), mem(4, 1)
	sa := act("e1", at(0), at(0))
	sa.Sticky = true
	i1 := withOrigin(mk(1, map[Member]*MemberState{a: sa}), "u", "e1")
	i2 := withOrigin(mk(2, map[Member]*MemberState{b: act("e2", at(1), at(1))}), "u", "e2")
	i3 := mk(3, map[Member]*MemberState{c: act("e3", at(2), at(2))})
	i4 := withOrigin(mk(4, map[Member]*MemberState{d: act("e4", at(3), at(3))}), "u", "e4")
	s := &State{Incidents: []*Incident{i1, i2, i3, i4}}
	before := dump([]*Incident{i1})
	Fold(s, []Event{analysis(i3.ID, "u", "e3", nil, at(5))}, SameEntity, ids())
	if after := dump([]*Incident{i1}); after != before || i1.MergedInto != nil {
		t.Errorf("I1 changed:\nbefore %s\nafter  %s", before, after)
	}
	if i2.MergedInto != nil || i2.Status != Open || mergedInto(i3) != i2.ID.String() || mergedInto(i4) != i2.ID.String() {
		t.Fatalf("I2 merged into %s (%v), I3 into %s, I4 into %s; want I3 and I4 into I2", mergedInto(i2), i2.Status, mergedInto(i3), mergedInto(i4))
	}
	for _, m := range []Member{b, c, d} {
		if ms := i2.Members[m]; ms == nil || !ms.Active {
			t.Errorf("%v is not active in I2", m)
		}
	}
	Fold(s, []Event{analysis(i1.ID, "u", "e1", nil, at(6))}, SameEntity, ids())
	if i1.MergedInto != nil || i2.MergedInto != nil || len(s.Repoints) != 2 {
		t.Errorf("I1's result merged: I1 into %s, I2 into %s, repoints %v", mergedInto(i1), mergedInto(i2), s.Repoints)
	}
}

// mergeCase is I1 {m: in1, X active} with origin u and I2 {m: in2, Y active}; I2's result at
// T0+6m merges it into I1.
func mergeCase(in1, in2 *MemberState) (*State, *Incident, *Incident, Member) {
	m, x, y := mem(1, 1), mem(2, 1), mem(3, 1)
	i1 := withOrigin(mk(1, map[Member]*MemberState{m: in1, x: act("e2", at(0), at(0))}), "u", "e9")
	i2 := mk(2, map[Member]*MemberState{m: in2, y: act("e3", at(1), at(1))})
	s := &State{Incidents: []*Incident{i1, i2}}
	Fold(s, []Event{analysis(i2.ID, "u", "e9", nil, at(6))}, SameEntity, ids())
	return s, i1, i2, m
}

// Plan r1 #2: a member in both incidents is active in the survivor when either copy is; both
// inactive, its interval spans both.
func TestFoldMergeIntervals(t *testing.T) {
	// (a) left I1 at T0+2m, active in I2 since T0+3m.
	_, i1, i2, m := mergeCase(gone("e1", at(0), at(0), at(2)), act("e1", at(3), at(3)))
	if ms := i1.Members[m]; !ms.Active || ms.LeftAt != nil || !ms.JoinedAt.Equal(at(0)) || !ms.LastEnterAt.Equal(at(3)) {
		t.Errorf("(a) I1's m: %+v, want active, joined T0, last enter T0+3m", ms)
	}
	if ms := i2.Members[m]; ms.Active || ms.LeftAt == nil || !ms.LeftAt.Equal(at(6)) || mergedInto(i2) != i1.ID.String() {
		t.Errorf("(a) I2's m: active %v left %s; want left at T0+6m", ms.Active, ts(ms.LeftAt))
	}
	// (b) re-entered I1 at T0+4m, left I2 at T0+3m; then leaves at T0+8m.
	s, i1, _, m := mergeCase(act("e1", at(0), at(4)), gone("e1", at(2.5), at(2.5), at(3)))
	if ms := i1.Members[m]; !ms.Active || ms.LeftAt != nil || !ms.LastEnterAt.Equal(at(4)) || !ms.JoinedAt.Equal(at(0)) {
		t.Errorf("(b) I1's m: %+v, want active since T0+4m", ms)
	}
	Fold(s, []Event{leave(m, at(8))}, SameEntity, ids())
	if ms := i1.Members[m]; ms.Active || ms.LeftAt == nil || !ms.LeftAt.Equal(at(8)) || i1.Status != Open || i1.Members[mem(3, 1)] == nil || !i1.Members[mem(3, 1)].Active {
		t.Errorf("(b) after the Leave: m active %v left %s, I1 %v; want m left at T0+8m and I1 open with Y", ms.Active, ts(ms.LeftAt), i1.Status)
	}
	// (c) both inactive: [T0, T0+2m] in I1, [T0+3m, T0+4m] in I2.
	_, i1, _, m = mergeCase(gone("e1", at(0), at(0), at(2)), gone("e1", at(3), at(3), at(4)))
	if ms := i1.Members[m]; ms.Active || !ms.JoinedAt.Equal(at(0)) || !ms.LastEnterAt.Equal(at(3)) || ms.LeftAt == nil || !ms.LeftAt.Equal(at(4)) {
		t.Errorf("(c) I1's m: active %v joined %v enter %v left %s; want inactive over T0 to T0+4m", ms.Active, ms.JoinedAt, ms.LastEnterAt, ts(ms.LeftAt))
	}
}

// §4.2: a moved member re-enters its copy in the survivor; the merged incident never changes.
func TestFoldMergedNoReentry(t *testing.T) {
	s, i1, i2, m := mergeCase(gone("e1", at(0), at(0), at(2)), act("e1", at(3), at(3)))
	before := dump([]*Incident{i2})
	Fold(s, sorted(leave(m, at(7)), enter(m, "e1", at(9))), SameEntity, ids())
	if ms := i1.Members[m]; !ms.Active || !ms.LastEnterAt.Equal(at(9)) || len(s.Incidents) != 2 {
		t.Errorf("m in I1: %+v (%d incidents); want re-entered at T0+9m", ms, len(s.Incidents))
	}
	if after := dump([]*Incident{i2}); after != before || i2.Status != Resolved || mergedInto(i2) != i1.ID.String() {
		t.Errorf("I2 changed:\nbefore %s\nafter  %s", before, after)
	}
}

// §4.2: a later result changes the roles; nobody leaves.
func TestFoldOriginChange(t *testing.T) {
	a, b := mem(1, 1), mem(2, 1)
	i1 := withOrigin(mk(1, map[Member]*MemberState{a: act("e1", at(0), at(0)), b: act("e2", at(1), at(1))}), "u1", "e1", "e1", "e2")
	i1.Members[a].Role, i1.Members[b].Role = RoleOrigin, RoleVictim
	s := &State{Incidents: []*Incident{i1}}
	Fold(s, []Event{analysis(i1.ID, "u2", "e2", []string{"e2"}, at(5))}, SameEntity, ids())
	if ma, mb := i1.Members[a], i1.Members[b]; ma.Role != RoleNone || mb.Role != RoleOrigin || !ma.Active || !mb.Active || !ma.Dirty || !mb.Dirty {
		t.Errorf("A %+v, B %+v; want A none, B origin, both active and written", ma, mb)
	}
}
