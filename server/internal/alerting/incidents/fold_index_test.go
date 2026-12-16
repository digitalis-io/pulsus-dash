package incidents

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// The fold's indexed candidates (#737, AI-039): with hops nil the join scores only the incidents
// an Enter's entity can reach, and the merge set reads only the incidents with the result's unit;
// the result is the scan's.

// persisted is a deterministic text of every field of s's incidents and members, in state order:
// the flags the grouper writes from (Dirty, fresh, reopened, merged) and the origins' Onset and
// Ended included.
func persisted(s *State) string {
	var b strings.Builder
	for _, c := range s.Incidents {
		fmt.Fprintf(&b, "#%d %s %s %q %s st=%d open=%s onset=%s act=%s res=%s human=%v merged=%s origin=%s",
			c.Number, c.ID, c.Severity, c.Title, ownerOf(c.OwnerTeam), c.Status, ts(&c.OpenedAt), ts(&c.LastOnsetAt), ts(&c.LastActivityAt),
			ts(c.ResolvedAt), c.HumanResolved, ownerOf(c.MergedInto), originText(c.Origin))
		if o := c.Origin; o != nil {
			fmt.Fprintf(&b, " o.onset=%s o.ended=%v", ts(&o.Onset), o.Ended)
		}
		fmt.Fprintf(&b, " dirty=%v fresh=%v reopened=%v merged=%v\n", c.Dirty, c.fresh, c.reopened, c.merged)
		ms := slices.SortedFunc(maps.Keys(c.Members), func(x, y Member) int {
			return strings.Compare(fmt.Sprint(x), fmt.Sprint(y))
		})
		for _, m := range ms {
			x := c.Members[m]
			fmt.Fprintf(&b, "  %v ent=%q joined=%s enter=%s active=%v left=%s sticky=%v role=%d dirty=%v\n", m, x.Entity, ts(&x.JoinedAt),
				ts(&x.LastEnterAt), x.Active, ts(x.LeftAt), x.Sticky, x.Role, x.Dirty)
		}
	}
	return b.String()
}

// TestFoldIndexedEqualsScan (AI-039, code review r1 #2): over 300 random histories, folded in two
// parts with the state reloaded between them, the indexed fold (hops nil) leaves every persisted
// field, the repoints and the stamps (in order) as a brute-force scan does (FoldScan: every join,
// the result's incident and every merge set read the whole state), origin changes and merges
// within one fold included.
func TestFoldIndexedEqualsScan(t *testing.T) {
	r := rand.New(rand.NewPCG(737, 0)) //nolint:gosec // a seeded property test, not a secret
	opened, joins, merges, mergeFolds, originChanges := 0, 0, 0, 0, 0
	for seq := range 300 {
		arr, dels, res := genSequence(r)
		evs := make([]Event, 0, len(arr)+len(res))
		for _, a := range arr {
			evs = append(evs, a.e)
		}
		evs = ApplyDeletions(evs, dels, T0.Add(1000*time.Hour), time.Time{})
		evs = sorted(append(evs, res...)...)
		split := r.IntN(len(evs)/3 + 1)
		base := &State{}
		newID := ids()
		Fold(base, evs[:split], nil, newID)
		for i, c := range base.Incidents {
			c.Number = int64(i + 1)
		}
		var text [2][2]string
		var reps [2][]Repoint
		for k := range 2 {
			s := &State{}
			for _, c := range base.Incidents {
				s.Incidents = append(s.Incidents, clone(c))
			}
			next := ids()
			for range len(base.Incidents) {
				next()
			}
			var st []Stamp
			if k == 0 {
				st = Fold(s, evs[split:], nil, next)
			} else {
				st = FoldScan(s, evs[split:], next)
				opened += len(s.Incidents)
				merges += len(s.Repoints)
				if len(s.Repoints) > 0 {
					mergeFolds++
				}
				for _, c := range s.Incidents {
					joins += len(c.Members) - 1
				}
			}
			text[k], reps[k] = [2]string{persisted(s), fmt.Sprint(st)}, s.Repoints
		}
		// An origin change: a result for an incident that already had one, in the compared fold.
		had := map[uuid.UUID]bool{}
		for _, c := range base.Incidents {
			had[c.ID] = c.Origin != nil
		}
		for _, e := range evs[split:] {
			if e.Kind == Analysis {
				if had[e.Incident] {
					originChanges++
				}
				had[e.Incident] = true
			}
		}
		if text[0][0] != text[1][0] {
			t.Fatalf("sequence %d: indexed state differs\n got:\n%s\nwant:\n%s", seq, text[0][0], text[1][0])
		}
		if text[0][1] != text[1][1] {
			t.Fatalf("sequence %d: indexed stamps differ\n got: %s\nwant: %s", seq, text[0][1], text[1][1])
		}
		if !slices.Equal(reps[0], reps[1]) {
			t.Fatalf("sequence %d: repoints %v, want %v", seq, reps[0], reps[1])
		}
	}
	if opened < 300 || joins < 100 || merges < 50 || mergeFolds < 30 || originChanges < 30 {
		t.Errorf("%d incidents, %d joins, %d merges (%d folds with one), %d origin changes over 300 sequences: the property is vacuous",
			opened, joins, merges, mergeFolds, originChanges)
	}
}

// bulkIncident is an open incident with one active member (rule n, entity ent) entered at t.
func bulkIncident(n int, ent string, t time.Time) *Incident {
	id := uuid.UUID{0xbb, byte(n >> 16), byte(n >> 8), byte(n)} //nolint:gosec // the low 24 bits
	m := Member{Rule: id, Hash: [8]byte{7: 1}}
	return &Incident{ID: id, Number: int64(n + 1), Title: "rule", Severity: "SEV2", Status: Open, OpenedAt: t, LastOnsetAt: t,
		LastActivityAt: t, Members: map[Member]*MemberState{m: act(ent, t, t)}}
}

// bulkMember is a member of rule n not in any incident.
func bulkMember(n int) Member {
	return Member{Rule: uuid.UUID{0xcc, byte(n >> 16), byte(n >> 8), byte(n)}, Hash: [8]byte{7: 1}} //nolint:gosec // the low 24 bits
}

// TestFoldScoresOnlyCandidates (AI-039, T16 §7): an Enter without an entity scores no incident
// and opens its own; an Enter on eX scores only the incidents with a member on eX, and joins the
// first in state order.
func TestFoldScoresOnlyCandidates(t *testing.T) {
	s := &State{}
	for i := range 5000 {
		s.Incidents = append(s.Incidents, bulkIncident(i, "", T0))
	}
	for i := range 10 {
		s.Incidents = append(s.Incidents, bulkIncident(5000+i, "eX", T0))
	}
	first := s.Incidents[5000]
	var evs []Event
	for i := range 500 {
		evs = append(evs, enter(bulkMember(i), "", at(1)), enter(bulkMember(1000+i), "eX", at(1)))
	}
	_, scored, _ := FoldCounted(s, sorted(evs...), nil, ids())
	if scored != 5000 {
		t.Errorf("%d candidates scored, want 5,000 (10 per eX Enter)", scored)
	}
	if n := len(s.Incidents) - 5010; n != 500 {
		t.Errorf("%d incidents opened, want 500", n)
	}
	for i := range 500 {
		if _, ok := first.Members[bulkMember(1000+i)]; !ok {
			t.Fatalf("eX Enter %d did not join the first eX incident", i)
		}
	}
}

// TestFoldMergeSetIndexed (AI-039, T16-042): a result on unit uM examines only the incidents with
// that unit, and the three merge into the first in state order.
func TestFoldMergeSetIndexed(t *testing.T) {
	s := &State{}
	for i := range 5000 {
		c := bulkIncident(i, "", T0)
		c.Origin = &Origin{Unit: fmt.Sprintf("u-%d", i), At: T0}
		s.Incidents = append(s.Incidents, c)
	}
	var m []*Incident
	for i := range 3 {
		c := bulkIncident(5000+i, "", T0)
		c.Origin = &Origin{Unit: "uM", At: T0}
		s.Incidents = append(s.Incidents, c)
		m = append(m, c)
	}
	_, _, unitSeen := FoldCounted(s, []Event{analysis(m[1].ID, "uM", "", nil, at(1))}, nil, ids())
	if unitSeen != 3 {
		t.Errorf("%d merge-set candidates examined, want 3", unitSeen)
	}
	for _, c := range m[1:] {
		if c.MergedInto == nil || *c.MergedInto != m[0].ID {
			t.Errorf("incident %d merged into %s, want the first uM incident", c.Number, mergedInto(c))
		}
	}
	if m[0].MergedInto != nil || m[0].Status != Open {
		t.Errorf("the first uM incident: merged into %s, status %v; want the open survivor", mergedInto(m[0]), m[0].Status)
	}
}

// TestFoldCtxDeadline: a fold over a large state stops promptly once its context ends, with the
// context's error.
func TestFoldCtxDeadline(t *testing.T) {
	s := &State{}
	for i := range 200000 {
		s.Incidents = append(s.Incidents, bulkIncident(i, fmt.Sprintf("x%d", i%50), T0))
	}
	evs := make([]Event, 0, 1000)
	for i := range 1000 {
		evs = append(evs, enter(bulkMember(i), "e1", at(1)))
	}
	evs = sorted(evs...)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := FoldCtx(ctx, s, evs, GraphHops(chain("e1", "e2", "e3")), ids())
	took := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("FoldCtx returned %v, want context.DeadlineExceeded", err)
	}
	if took > 150*time.Millisecond {
		t.Errorf("FoldCtx returned after %v, want within 150 ms", took)
	}
}
