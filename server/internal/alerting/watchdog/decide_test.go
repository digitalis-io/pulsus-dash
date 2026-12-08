package watchdog

import (
	"bytes"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var testOrg = core.OrgID(uuid.MustParse("6f1c1f0e-5b0a-4f1e-9a8e-1d2c3b4a5f60"))

// sim is one lane over time: the organisation's rows, what the receiver holds, and the lane.
type sim struct {
	t    *testing.T
	lane Lane
	rows []Row
	sent []Sent
	jobs int
}

func newSim(t *testing.T) *sim {
	return &sim{t: t, lane: Lane{FallbackUID: "fb", IntegrationUID: "hook"}}
}

func ruleKey(n int) Key { return Key{core.PipelineRuleNotEvaluating, fmt.Sprintf("rule-%03d", n)} }

func (s *sim) fire(k Key, at time.Time) {
	for i := range s.rows {
		if s.rows[i].Key == k {
			s.rows[i] = Row{Key: k, State: StateFiring, Since: at}
			return
		}
	}
	s.rows = append(s.rows, Row{Key: k, State: StateFiring, Since: at})
}

func (s *sim) resolve(k Key, at time.Time) {
	for i := range s.rows {
		if s.rows[i].Key == k {
			s.rows[i].State, s.rows[i].ResolvedAt = StateResolved, &at
		}
	}
}

// decide runs DecideLane at now.
func (s *sim) decide(now time.Time) LanePlan { return DecideLane(s.lane, s.rows, s.sent, now) }

// enqueue records p's job on the lane (Prepare) and returns its key.
func (s *sim) enqueue(p LanePlan) [32]byte {
	s.t.Helper()
	s.jobs++
	l, key := Prepare(s.lane, p, testOrg, uuid.New(), uuid.New())
	s.lane = l
	return key
}

// finish settles the outstanding job with outcome at at.
func (s *sim) finish(outcome string, at time.Time) {
	s.t.Helper()
	s.lane.JobOutcome, s.lane.JobDoneAt = outcome, at
	l, ups := Settle(s.lane, s.sent)
	s.lane = l
	for _, u := range ups {
		i := slices.IndexFunc(s.sent, func(x Sent) bool { return x.Key == u.Key })
		if i >= 0 {
			s.sent[i] = u
		} else {
			s.sent = append(s.sent, u)
		}
	}
}

// send decides at now, fails unless the plan sends with reason, enqueues and delivers it at now.
func (s *sim) send(now time.Time, reason string) LanePlan {
	s.t.Helper()
	p := s.decide(now)
	if !p.Send || p.Reason != reason {
		s.t.Fatalf("at %v: plan %+v, want a %s notification", now.Sub(t0), p, reason)
	}
	s.enqueue(p)
	s.finish("delivered", now)
	return p
}

func memberOf(p LanePlan, k Key) (Member, bool) {
	i := slices.IndexFunc(p.Members, func(m Member) bool { return m.Key == k })
	if i < 0 {
		return Member{}, false
	}
	return p.Members[i], true
}

// TestDecideLane (plan #577 review r1 #10): first, new_alerts after the window, some_resolved
// with the resolved member and its end, repeat after 4 h, all_resolved that closes the lineage.
func TestDecideLane(t *testing.T) {
	s := newSim(t)
	a, b := ruleKey(1), ruleKey(2)
	s.fire(a, t0)
	p := s.send(t0, ReasonFirst)
	if p.Status != StateFiring || len(p.Members) != 1 || p.Members[0].Key != a {
		t.Errorf("first: %+v, want A firing", p)
	}
	lineage := *s.lane.Lineage
	s.fire(b, t0.Add(2*time.Minute))
	if p := s.decide(t0.Add(2 * time.Minute)); p.Send {
		t.Errorf("B inside the window: %+v, want no send", p)
	}
	if p := s.decide(t0.Add(5*time.Minute - time.Second)); p.Send {
		t.Errorf("1 s before the window ends: %+v, want no send", p)
	}
	p = s.send(t0.Add(5*time.Minute), ReasonNewAlerts)
	if len(p.Members) != 2 || p.Members[0].Key != b {
		t.Errorf("new_alerts members %+v, want B (never delivered) first, then A", p.Members)
	}
	end := t0.Add(6 * time.Minute)
	s.resolve(a, end)
	p = s.send(t0.Add(10*time.Minute), ReasonSomeResolved)
	if m, ok := memberOf(p, a); !ok || m.Status != StateResolved || m.ResolvedAt == nil || !m.ResolvedAt.Equal(end) {
		t.Errorf("some_resolved A = %+v, want resolved with its end", m)
	}
	if p.Status != StateFiring {
		t.Errorf("some_resolved status %s, want firing (B still fires)", p.Status)
	}
	s.rows = slices.DeleteFunc(s.rows, func(r Row) bool { return r.Key == a }) // the cleanup
	if p := s.decide(t0.Add(4*time.Hour + 9*time.Minute)); p.Send {
		t.Errorf("unchanged before 4 h: %+v, want no send", p)
	}
	p = s.send(t0.Add(4*time.Hour+10*time.Minute), ReasonRepeat)
	if len(p.Members) != 1 || p.Members[0].Key != b || p.Status != StateFiring {
		t.Errorf("repeat %+v, want B firing", p)
	}
	s.resolve(b, t0.Add(4*time.Hour+11*time.Minute))
	p = s.send(t0.Add(4*time.Hour+15*time.Minute), ReasonAllResolved)
	if p.Status != StateResolved {
		t.Errorf("all_resolved status %s, want resolved", p.Status)
	}
	if s.lane.Lineage != nil || s.lane.Seq != 0 || s.lane.FirstKey != nil || s.lane.LastSentAt != nil {
		t.Errorf("after all_resolved the lane is %+v, want the lineage %s closed (seq 0)", s.lane, lineage)
	}
}

// TestDecideLaneOutstanding (plan #577 review r4 #4, r3 #6): nothing is enqueued while a job is
// outstanding; a failed or expired job leaves the members pending and the next job carries them;
// a lane with no state sends first.
func TestDecideLaneOutstanding(t *testing.T) {
	s := newSim(t)
	a, b := ruleKey(1), ruleKey(2)
	s.fire(a, t0)
	s.enqueue(s.decide(t0))
	s.fire(b, t0.Add(time.Minute))
	if p := s.decide(t0.Add(time.Hour)); p.Send {
		t.Fatalf("a job is outstanding: %+v, want no send", p)
	}
	for i, outcome := range []string{"failed", "expired"} {
		s.finish(outcome, t0.Add(time.Duration(i+1)*time.Hour))
		if len(s.sent) != 0 || s.lane.LastSentAt != nil {
			t.Errorf("after a %s job: sent %v, last %v; want nothing held", outcome, s.sent, s.lane.LastSentAt)
		}
		p := s.decide(t0.Add(time.Duration(i+1)*time.Hour + time.Second))
		if !p.Send || p.Reason != ReasonFirst || len(p.Members) != 2 {
			t.Fatalf("after a %s job: %+v, want first with A and B at once", outcome, p)
		}
		s.enqueue(p)
	}
	// A fresh lane (as after a fallback change) has no sent rows: first, with every active finding.
	fresh := DecideLane(Lane{FallbackUID: "other", IntegrationUID: "hook"}, s.rows, nil, t0.Add(3*time.Hour))
	if !fresh.Send || fresh.Reason != ReasonFirst || len(fresh.Members) != 2 {
		t.Errorf("a fresh lane: %+v, want first with A and B", fresh)
	}
}

// TestDecideTruncation (plan #577 review r1 #7): 60 firing members go 50 then the rest with the
// oldest delivered, the undelivered first; a resolution outside the first 50 goes next.
func TestDecideTruncation(t *testing.T) {
	s := newSim(t)
	for i := range 60 {
		s.fire(ruleKey(i), t0)
	}
	p := s.send(t0, ReasonFirst)
	if len(p.Members) != MaxAlerts || p.Left != 10 {
		t.Fatalf("window 1: %d members, %d left; want 50 and 10", len(p.Members), p.Left)
	}
	first := s.lane.FirstKey
	w1 := map[Key]bool{}
	for _, m := range p.Members {
		w1[m.Key] = true
	}
	p = s.send(t0.Add(Window), ReasonNewAlerts)
	if len(p.Members) != MaxAlerts || p.Left != 10 {
		t.Fatalf("window 2: %d members, %d left; want 50 and 10", len(p.Members), p.Left)
	}
	for i, m := range p.Members {
		if (i < 10) == w1[m.Key] {
			t.Fatalf("window 2 member %d %v: want the 10 undelivered first, then delivered ones", i, m.Key)
		}
	}
	w2 := map[Key]bool{}
	for _, m := range p.Members {
		w2[m.Key] = true
	}
	var outside Key
	for k := range w1 {
		if !w2[k] {
			outside = k
			break
		}
	}
	s.resolve(outside, t0.Add(Window+time.Minute))
	p = s.send(t0.Add(2*Window), ReasonSomeResolved)
	if m, ok := memberOf(p, outside); !ok || m.Status != StateResolved {
		t.Errorf("window 3 does not carry the resolution of %v: %+v", outside, p.Members)
	}
	if s.jobs != 3 || len(first) != 32 || !bytes.Equal(s.lane.FirstKey, first) || s.lane.Seq != 3 {
		t.Errorf("%d jobs, seq %d, first key %x then %x; want 3 jobs on one lineage and thread", s.jobs, s.lane.Seq, first, s.lane.FirstKey)
	}
}

// fireEpisode adds or replaces an episode of k firing since at.
func (s *sim) fireEpisode(k Key, ep int64, at time.Time) {
	s.rows = append(s.rows, Row{Key: k, Episode: ep, State: StateFiring, Since: at})
}

// TestDecideRefire (#577 review r1 #2): a delivered firing resolves and fires again inside one
// window; the earlier episode's resolution goes first, then the new episode (a fresh lineage,
// since the resolution left nothing held).
func TestDecideRefire(t *testing.T) {
	s := newSim(t)
	a := ruleKey(1)
	s.fire(a, t0)
	s.send(t0, ReasonFirst)
	s.resolve(a, t0.Add(time.Minute))
	s.fireEpisode(a, 1, t0.Add(2*time.Minute))
	p := s.send(t0.Add(Window), ReasonSomeResolved)
	if len(p.Members) != 1 || p.Members[0].Episode != 0 || p.Members[0].Status != StateResolved || p.Status != StateFiring {
		t.Fatalf("first after the refire: %+v, want only the earlier episode's resolution, status firing", p)
	}
	// The resolution closed the lineage (nothing held): the new episode opens a fresh one, at once.
	p = s.send(t0.Add(Window+time.Second), ReasonFirst)
	if len(p.Members) != 1 || p.Members[0].Episode != 1 || p.Members[0].Status != StateFiring {
		t.Fatalf("then: %+v, want the new episode firing", p)
	}
}

// TestDecideMaxMembers (#577 review r1 #1): a lane capped at one alert sends two findings and
// their resolutions one per window; settlement records exactly what was sent.
func TestDecideMaxMembers(t *testing.T) {
	s := newSim(t)
	s.lane.MaxMembers = 1
	a, b := ruleKey(1), ruleKey(2)
	s.fire(a, t0)
	s.fire(b, t0)
	got := map[string]int{}
	at := t0
	for i := range 6 {
		p := s.decide(at)
		if !p.Send {
			break
		}
		if len(p.Members) != 1 {
			t.Fatalf("notification %d carries %d members, want 1", i, len(p.Members))
		}
		got[p.Members[0].Subject+" "+p.Members[0].Status]++
		s.enqueue(p)
		s.finish("delivered", at)
		if i == 1 {
			s.resolve(a, at.Add(time.Second))
			s.resolve(b, at.Add(time.Second))
		}
		at = at.Add(Window)
	}
	for _, want := range []string{"rule-001 firing", "rule-002 firing", "rule-001 resolved", "rule-002 resolved"} {
		if got[want] != 1 {
			t.Errorf("%s sent %d times, want once (all: %v)", want, got[want], got)
		}
	}
}

// TestSettleUnknown (#577 review r1 #4): a job whose outcome is unknown leaves its firing members
// maybe_firing; once the finding clears, the resolution is owed and sent.
func TestSettleUnknown(t *testing.T) {
	s := newSim(t)
	a := ruleKey(1)
	s.fire(a, t0)
	s.enqueue(s.decide(t0))
	s.lane.JobUnknown = true
	s.finish("expired", t0.Add(10*time.Minute))
	if len(s.sent) != 1 || s.sent[0].State != StateMaybeFiring {
		t.Fatalf("after an unknown outcome the receiver holds %+v, want maybe_firing", s.sent)
	}
	s.resolve(a, t0.Add(11*time.Minute))
	p := s.decide(t0.Add(11 * time.Minute))
	if !p.Send || len(p.Members) != 1 || p.Members[0].Status != StateResolved || p.Status != StateResolved {
		t.Fatalf("after the clear: %+v, want the resolution sent", p)
	}
}

// TestSettleShortBody (#577 review r1 #1): a delivered job whose body carried fewer alerts than
// its members (an older worker truncated it to a maxAlerts lowered after the enqueue) records no
// member as delivered: its firings become maybe_firing and are sent again, and a held firing it
// carried resolved stays owed.
func TestSettleShortBody(t *testing.T) {
	s := newSim(t)
	a, b := ruleKey(1), ruleKey(2)
	s.fire(a, t0)
	s.send(t0, ReasonFirst)
	s.resolve(a, t0.Add(time.Minute))
	s.fire(b, t0.Add(time.Minute))
	s.enqueue(s.decide(t0.Add(Window)))
	s.lane.JobUnknown = true
	s.finish("delivered", t0.Add(Window))
	for _, x := range s.sent {
		if x.Key == a && x.State != StateFiring {
			t.Errorf("after a short body the receiver holds %s for the resolved alert, want firing (resolution owed)", x.State)
		}
		if x.Key == b && x.State != StateMaybeFiring {
			t.Errorf("after a short body the receiver holds %s for the new firing, want maybe_firing", x.State)
		}
	}
	p := s.decide(t0.Add(Window + time.Second))
	if _, ok := memberOf(p, a); !p.Send || !ok {
		t.Fatalf("after a short body: %+v, want both members sent again", p)
	}
	if _, ok := memberOf(p, b); !ok {
		t.Fatalf("after a short body: %+v, want both members sent again", p)
	}
}
