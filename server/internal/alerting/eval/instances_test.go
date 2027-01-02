package eval_test

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
)

var jobB = []keyhash.Label{{Name: "job", Value: "b"}}

// scripted answers tick i (0-based from the first committed tick) with script[i].
type scripted struct {
	first atomic.Int64 // unix ms of tick 0
	iv    time.Duration
	steps []func() (eval.Answer, error)
}

func (s *scripted) fn(_ *eval.Rule, at time.Time) (eval.Answer, error) {
	s.first.CompareAndSwap(0, at.UnixMilli())
	i := int((at.UnixMilli() - s.first.Load()) / s.iv.Milliseconds())
	if i >= len(s.steps) {
		i = len(s.steps) - 1
	}
	return s.steps[i]()
}

func answer(ss ...eval.Series) func() (eval.Answer, error) {
	return func() (eval.Answer, error) { return eval.Answer{Series: ss}, nil }
}

func failing() (eval.Answer, error) { return eval.Answer{}, errors.New("query failed") }

// TestResultMapping is the result-to-instance table of plan #569 §4.4.
func TestResultMapping(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		sc := &scripted{iv: 30 * time.Second, steps: []func() (eval.Answer, error){
			failing, failing, answer(), answer(), answer(), answer(series(jobA, 1)), answer(series(jobA, 1), series(jobB, 1)),
			answer(series(jobB, 1)), answer(series(jobB, 1)), answer(series(jobB, 1)),
		}}
		spec := defaultSpec()
		spec.NoData = ptr("alert")
		id := db.addRule(t, uuid.UUID{}, spec)
		db.setMark(id, before(id, 30*time.Second, time.Now()))
		h := newHarness(t, db, &evaltest.FakeSource{Fn: sc.fn}, eval.Options{Workers: 2})
		tick0 := grid(id, 30*time.Second, time.Now().Add(time.Millisecond))
		step := func(i int) {
			t.Helper()
			at := tick0.Add(time.Duration(i) * 30 * time.Second)
			h.until(time.Minute, "tick", func() bool { return h.committed(id, at) })
		}
		state := func(labels []keyhash.Label, placeholder bool) string {
			_, st, ok := db.instance(id, labels, placeholder)
			if !ok {
				return "absent"
			}
			return string(st.State)
		}
		step(0)
		if got := state(nil, true); got != "normal" {
			t.Errorf("tick 1 (error): placeholder %s, want normal (the first error is not evaluated)", got)
		}
		step(1)
		if got := state(nil, true); got != "error" {
			t.Errorf("tick 2 (error): placeholder %s, want error", got)
		}
		step(3)
		if got := state(nil, true); got != "normal" {
			t.Errorf("tick 4 (no series for the second time): placeholder %s, want normal", got)
		}
		step(4)
		if got := state(nil, true); got != "nodata" {
			t.Errorf("tick 5 (no series for the third time): placeholder %s, want nodata", got)
		}
		step(5)
		if got, a := state(nil, true), state(jobA, false); got != "normal" || a != "firing" {
			t.Errorf("tick 6 {a}: placeholder %s, a %s; want normal and firing", got, a)
		}
		if r, _, _ := db.instance(id, nil, true); !r.Placeholder || r.IdleSince == nil {
			t.Errorf("tick 6: placeholder row %+v: want is_placeholder and idle", r)
		}
		step(6)
		if a, b := state(jobA, false), state(jobB, false); a != "firing" || b != "firing" {
			t.Errorf("tick 7 {a,b}: a %s, b %s; want firing", a, b)
		}
		step(8)
		if a, b := state(jobA, false), state(jobB, false); a != "firing" || b != "firing" {
			t.Errorf("tick 9 {b}: a %s, b %s; want firing still", a, b)
		}
		step(9)
		if a, b := state(jobA, false), state(jobB, false); a != "nodata" || b != "firing" {
			t.Errorf("tick 10 {b}: a %s, b %s; want nodata (kept) and firing", a, b)
		}
		if _, _, ok := db.instance(id, nil, true); !ok {
			t.Error("tick 10: the placeholder was dropped")
		}
	})
}

// TestIdleRetention: an absent instance is deleted only after 15 min fully idle; one with a held
// damping change is kept; an acked one is never deleted (plan #569 §4.4 step 6).
func TestIdleRetention(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = time.Minute
		db := newFakeDB()
		spec := defaultSpec()
		spec.Interval, spec.NoData = "1m", ptr("ignore")
		jobC := []keyhash.Label{{Name: "job", Value: "c"}}
		jobX := []keyhash.Label{{Name: "job", Value: "x"}}
		id := db.addRule(t, uuid.UUID{}, spec)
		damped := spec
		damped.Damping = ptr(true)
		d := db.addRule(t, uuid.UUID{}, damped)
		db.setMark(id, before(id, iv, time.Now()))
		db.setMark(d, before(d, iv, time.Now()))
		sc := &scripted{iv: iv}
		sc.steps = append(sc.steps, answer(series(jobA, 0), series(jobC, 0)))
		for range 30 {
			sc.steps = append(sc.steps, answer(series(jobB, 1)))
		}
		// x flaps for 8 ticks (Firing, Resolved, Firing, …), then is absent.
		dsc := &scripted{iv: iv}
		for i := range 8 {
			dsc.steps = append(dsc.steps, answer(series(jobX, float64(i%2))))
		}
		for range 30 {
			dsc.steps = append(dsc.steps, answer(series(jobB, 0)))
		}
		src := &evaltest.FakeSource{Fn: func(r *eval.Rule, at time.Time) (eval.Answer, error) {
			if r.ID == d {
				return dsc.fn(r, at)
			}
			return sc.fn(r, at)
		}}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		tick0 := grid(id, iv, time.Now().Add(time.Millisecond))
		at := func(i int) time.Time { return tick0.Add(time.Duration(i) * iv) }
		h.until(2*iv, "tick 0", func() bool { return h.committed(id, at(0)) })
		db.mu.Lock()
		db.acked[core.InstanceKey{Rule: id, LabelsHash: hash8(keyhash.Labels(jobC))}] = true
		db.mu.Unlock()
		h.until(2*iv, "tick 1", func() bool { return h.committed(id, at(1)) })
		r, st, ok := db.instance(id, jobA, false)
		if !ok || st.State != "normal" || st.Data != "noData" || r.IdleSince == nil || !r.IdleSince.Equal(at(1)) {
			t.Fatalf("a after its first absent tick: %v %+v idle_since %v; want normal, noData, idle since %v", ok, st, r.IdleSince, at(1))
		}
		h.until(16*iv, "tick 15", func() bool { return h.committed(id, at(15)) })
		if _, _, ok := db.instance(id, jobA, false); !ok {
			t.Error("a deleted at tick 15 (14 min idle), want kept")
		}
		h.until(2*iv, "tick 16", func() bool { return h.committed(id, at(16)) })
		if _, _, ok := db.instance(id, jobA, false); ok {
			t.Error("a kept at tick 16 (15 min idle), want deleted")
		}
		h.until(15*iv, "tick 30", func() bool { return h.committed(id, at(30)) })
		if _, _, ok := db.instance(id, jobC, false); !ok {
			t.Error("the acked instance c was deleted")
		}
		if _, st, ok := db.instance(d, jobX, false); !ok {
			t.Error("the flapping instance x of the damping rule was deleted")
		} else if st.Flags == 0 && st.Notified == st.State {
			t.Errorf("x %+v: want flapping or a held change (the reason it is kept)", st)
		}
	})
}

// TestMissingSeries: a series that vanishes beside others is NoData after the rule's for, also when that is longer than an idle
// instance is kept; a rule that doesn't tell of it writes no event, and its firing one goes after the hour (T16-003).
func TestMissingSeries(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv, slow = time.Minute, 10 * time.Minute
		db := newFakeDB()
		tells := defaultSpec()
		tells.Interval, tells.For, tells.NoData = "1m", "20m", ptr("alert")
		quiet := defaultSpec()
		quiet.Interval = "10m"
		a, q := db.addRule(t, uuid.UUID{}, tells), db.addRule(t, uuid.UUID{}, quiet)
		db.setMark(a, before(a, iv, time.Now()))
		db.setMark(q, before(q, slow, time.Now()))
		sa := &scripted{iv: iv, steps: []func() (eval.Answer, error){answer(series(jobA, 0), series(jobB, 0)), answer(series(jobB, 0))}}
		sq := &scripted{iv: slow, steps: []func() (eval.Answer, error){answer(series(jobA, 1), series(jobB, 1)), answer(series(jobB, 1))}}
		h := newHarness(t, db, &evaltest.FakeSource{Fn: func(r *eval.Rule, at time.Time) (eval.Answer, error) {
			if r.ID == a {
				return sa.fn(r, at)
			}
			return sq.fn(r, at)
		}}, eval.Options{Workers: 2})
		start := time.Now().Add(time.Millisecond)
		// To tick i by way of each one before it, with passes only from when a tick is due until it is committed: 7 days of passes
		// twice a second would take minutes.
		at := map[uuid.UUID]int{}
		step := func(id uuid.UUID, i int) {
			t.Helper()
			every := map[uuid.UUID]time.Duration{a: iv, q: slow}[id]
			for ; at[id] <= i; at[id]++ {
				h.tickAt(id, grid(id, every, start).Add(time.Duration(at[id])*every))
			}
		}
		state := func(id uuid.UUID) string {
			_, st, ok := db.instance(id, jobA, false)
			if !ok {
				return "absent"
			}
			return string(st.State)
		}
		events := func(id uuid.UUID) (out []string) {
			db.mu.Lock()
			defer db.mu.Unlock()
			for _, b := range db.batches {
				for _, e := range b.Events {
					var body struct {
						From, To string
						Unseen   string
					}
					if err := json.Unmarshal(e.Body, &body); err != nil {
						t.Fatal(err)
					}
					if e.Rule == id && e.LabelsHash == hash8(keyhash.Labels(jobA)) {
						out = append(out, body.From+">"+body.To+" "+body.Unseen)
					}
				}
			}
			return out
		}
		step(a, 20)
		if got := state(a); got != "normal" {
			t.Errorf("19 min without data: %s, want normal", got)
		}
		step(a, 21)
		if got := state(a); got != "nodata" {
			t.Errorf("20 min without data: %s, want nodata", got)
		}
		step(q, 6)
		if got, ev := state(q), events(q); got != "firing" || !reflect.DeepEqual(ev, []string{"normal>firing "}) {
			t.Errorf("50 min without data: %s, events %v; want firing and only its start", got, ev)
		}
		step(q, 7)
		if got, ev := state(q), events(q); got != "normal" || !reflect.DeepEqual(ev, []string{"normal>firing ", "firing>normal firing"}) {
			t.Errorf("60 min without data: %s, events %v; want normal by an end without a message", got, ev)
		}
		// It is kept for 7 days from then, and not only for the quarter of an hour of a series that is gone, to tell when it is fine.
		step(q, 7+7*24*6-1)
		if got := state(q); got != "normal" {
			t.Errorf("before 7 days are over: %s, want the instance kept", got)
		}
		step(q, 7+7*24*6)
		if got := state(q); got != "absent" {
			t.Errorf("after 7 days: %s, want the instance deleted", got)
		}
	})
}

// TestLabelsFollowVersion: a rule version that adds, changes and removes rule labels relabels the
// known instances (series labels plus the new rule labels), writes them, and they hold across a
// takeover (code review r1 #3).
func TestLabelsFollowVersion(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		db := newFakeDB()
		v1 := defaultSpec()
		v1.Labels = map[string]string{"team": "a", "env": "prod"}
		id := db.addRule(t, uuid.UUID{}, v1)
		db.setMark(id, before(id, iv, time.Now()))
		var mu sync.Mutex
		value := 1.0
		src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
			mu.Lock()
			defer mu.Unlock()
			return eval.Answer{Series: []eval.Series{series(jobA, value)}}, nil
		}}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		t0 := grid(id, iv, time.Now().Add(time.Millisecond))
		h.until(2*iv, "tick 0", func() bool { return h.committed(id, t0) })
		labelsOf := func() map[string]string {
			r, _, ok := db.instance(id, jobA, false)
			if !ok {
				t.Fatal("instance a missing")
			}
			var m map[string]string
			if err := json.Unmarshal(r.Labels, &m); err != nil {
				t.Fatal(err)
			}
			return m
		}
		if got := labelsOf(); !reflect.DeepEqual(got, map[string]string{"job": "a", "team": "a", "env": "prod"}) {
			t.Fatalf("v1 labels %v", got)
		}
		v2 := v1
		v2.Labels = map[string]string{"team": "b", "sev": "page"} // team changed, sev added, env removed
		db.addRule(t, id, v2)
		if err := h.ev.Refresh(h.ctx); err != nil {
			t.Fatal(err)
		}
		want := map[string]string{"job": "a", "team": "b", "sev": "page"}
		h.until(2*iv, "tick 1", func() bool { return h.committed(id, t0.Add(iv)) })
		if got := labelsOf(); !reflect.DeepEqual(got, want) {
			t.Errorf("labels after v2 %v, want %v", got, want)
		}
		if r, _, _ := db.instance(id, jobA, false); string(r.SeriesLabels) != `{"job":"a"}` {
			t.Errorf("series labels %s, want {\"job\":\"a\"}", r.SeriesLabels)
		}
		// Takeover: a new term restores the instance from the store; a transition carries v2's
		// labels.
		mu.Lock()
		value = 0
		mu.Unlock()
		db.setFence(2)
		h.until(2*iv, "tick 2", func() bool { return h.committed(id, t0.Add(2*iv)) })
		db.mu.Lock()
		defer db.mu.Unlock()
		var events int
		for _, ev := range db.events {
			var body struct {
				To     string            `json:"to"`
				Labels map[string]string `json:"labels"`
			}
			if err := json.Unmarshal(ev.Body, &body); err != nil {
				t.Fatal(err)
			}
			if body.To != "resolved" {
				continue
			}
			events++
			if !reflect.DeepEqual(body.Labels, want) {
				t.Errorf("event labels after the takeover %v, want %v", body.Labels, want)
			}
		}
		if events != 1 {
			t.Errorf("%d resolved events, want 1", events)
		}
		for _, tr := range db.trans {
			if tr.To != "resolved" {
				continue
			}
			var m map[string]string
			_ = json.Unmarshal(tr.Labels, &m)
			if !reflect.DeepEqual(m, want) {
				t.Errorf("transition labels %v, want %v", m, want)
			}
		}
	})
}

// tickAt sleeps (virtual time) to rule id's tick at and runs passes until it is committed.
func (h *harness) tickAt(id uuid.UUID, at time.Time) {
	h.t.Helper()
	if d := time.Until(at); d > 0 {
		time.Sleep(d)
	}
	h.until(time.Minute, "tick "+at.Format(time.RFC3339), func() bool { return h.committed(id, at) })
}

// carriesOf returns the carries of a rule's instance, in commit order.
func (f *fakeDB) carriesOf(rule uuid.UUID, lh [8]byte) []core.CarryRow {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []core.CarryRow
	for _, c := range f.carries {
		if c.Rule == rule && c.LabelsHash == lh {
			out = append(out, c)
		}
	}
	return out
}

// TestCarryRows (#666 §4.1): a live instance gets an interval carry at its first checkpoint tick
// at least 24 h after its episode start or last carry (flag rows do not move it), and a rule carry
// at the first tick of a new rule version without a History row; a Normal instance never gets
// one; a carry writes no transition and no event, and the restored instance of a previous-release
// row (history_version NULL) gets a rule carry.
func TestCarryRows(t *testing.T) {
	const iv = 2 * time.Minute
	a := hash8(keyhash.Labels(jobA))
	type tickFn func(i int) (eval.Answer, error)
	value := func(v float64) tickFn {
		return func(int) (eval.Answer, error) { return eval.Answer{Series: []eval.Series{series(jobA, v)}}, nil }
	}
	run := func(t *testing.T, fn tickFn, ticks int, at func(db *fakeDB, h *harness, id uuid.UUID, i int)) (*fakeDB, uuid.UUID, []time.Time) {
		db := newFakeDB()
		spec := defaultSpec()
		spec.Interval = "2m"
		id := db.addRule(t, uuid.UUID{}, spec)
		db.setMark(id, before(id, iv, time.Now()))
		var mu sync.Mutex
		cur := 0
		src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
			mu.Lock()
			i := cur
			mu.Unlock()
			return fn(i)
		}}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		t0 := grid(id, iv, time.Now().Add(time.Millisecond))
		var ticks0 []time.Time
		for i := range ticks {
			mu.Lock()
			cur = i
			mu.Unlock()
			if at != nil {
				at(db, h, id, i)
			}
			tk := t0.Add(time.Duration(i) * iv)
			h.tickAt(id, tk)
			ticks0 = append(ticks0, tk)
		}
		return db, id, ticks0
	}
	noTransitionAt := func(t *testing.T, db *fakeDB, cs []core.CarryRow) {
		t.Helper()
		db.mu.Lock()
		defer db.mu.Unlock()
		for _, c := range cs {
			for _, tr := range db.trans {
				if tr.LabelsHash == c.LabelsHash && tr.At.Equal(c.At) {
					t.Errorf("a transition at the carry's tick %v", c.At)
				}
			}
			for _, b := range db.batches {
				for _, cc := range b.Carries {
					if cc.ID == c.ID && (len(b.Events) > 0 || len(b.Transitions) > 0) {
						t.Errorf("the carry's batch at %v has %d events and %d transitions", c.At, len(b.Events), len(b.Transitions))
					}
				}
			}
		}
	}
	day := int(24 * time.Hour / iv)

	t.Run("firing 25 h", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			db, id, ticks := run(t, value(1), day+day/24+1, nil)
			cs := db.carriesOf(id, a)
			if len(cs) != 1 {
				t.Fatalf("%d carries, want 1", len(cs))
			}
			c := cs[0]
			due := ticks[0].Add(24 * time.Hour)
			if c.Reason != core.CarryInterval || c.At.Before(due) || c.At.Sub(due) >= 3*iv || c.State != "firing" || !c.StateSince.Equal(ticks[0]) ||
				c.FiredAt == nil || !c.FiredAt.Equal(ticks[0]) || c.Binding != testBinding || c.RuleVersion != 1 || c.Severity != "SEV2" {
				t.Errorf("carry %+v: want interval at the first checkpoint ≥ %v, firing since %v", c, due, ticks[0])
			}
			if want := carryID(id, a, c.At); c.ID != want {
				t.Errorf("carry id %v, want %v", c.ID, want)
			}
			noTransitionAt(t, db, cs)
			r, _, _ := db.instance(id, jobA, false)
			if r.CarrySince == nil || !r.CarrySince.Equal(c.At) || r.HistoryVersion != 1 {
				t.Errorf("instance carry_since %v history_version %d, want %v and 1", r.CarrySince, r.HistoryVersion, c.At)
			}
		})
	})
	t.Run("normal 25 h", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			db, id, _ := run(t, value(0), day+day/24+1, nil)
			if cs := db.carriesOf(id, a); len(cs) != 0 {
				t.Errorf("%d carries of a Normal instance, want 0", len(cs))
			}
		})
	})
	edit := func(at int, also func(db *fakeDB)) func(db *fakeDB, h *harness, id uuid.UUID, i int) {
		return func(db *fakeDB, h *harness, id uuid.UUID, i int) {
			if i != at {
				return
			}
			s := defaultSpec()
			s.Interval, s.Severity = "2m", "SEV1"
			db.addRule(h.t, id, s)
			if also != nil {
				also(db)
			}
			if err := h.ev.Refresh(h.ctx); err != nil {
				h.t.Fatal(err)
			}
		}
	}
	t.Run("version change firing", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			db, id, ticks := run(t, value(1), 6, edit(3, nil))
			cs := db.carriesOf(id, a)
			if len(cs) != 1 || cs[0].Reason != core.CarryRule || !cs[0].At.Equal(ticks[3]) || cs[0].RuleVersion != 2 || cs[0].Severity != "SEV1" ||
				!cs[0].StateSince.Equal(ticks[0]) {
				t.Fatalf("carries %+v, want one rule carry of version 2 at %v", cs, ticks[3])
			}
			noTransitionAt(t, db, cs)
		})
	})
	t.Run("version change normal", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			db, id, _ := run(t, value(0), 6, edit(3, nil))
			if cs := db.carriesOf(id, a); len(cs) != 0 {
				t.Errorf("%d carries, want 0", len(cs))
			}
		})
	})
	t.Run("flag row and version change", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// Tick 3 fails once (a data error flag row, still firing) in the new version's tick.
			fn := func(i int) (eval.Answer, error) {
				if i == 3 {
					return failing()
				}
				return value(1)(i)
			}
			db, id, ticks := run(t, fn, 6, edit(3, nil))
			if cs := db.carriesOf(id, a); len(cs) != 0 {
				t.Errorf("carries %+v, want none (the flag row has the new version)", cs)
			}
			db.mu.Lock()
			var flag bool
			for _, tr := range db.trans {
				flag = flag || (tr.At.Equal(ticks[3]) && tr.Kind == "flag" && tr.RuleVersion == 2)
			}
			db.mu.Unlock()
			if !flag {
				t.Error("no flag row of version 2 at tick 3")
			}
		})
	})
	t.Run("firing 50 h with hourly flag rows", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			perHour := int(time.Hour / iv)
			fn := func(i int) (eval.Answer, error) {
				if i > 0 && i%perHour == 0 {
					return failing()
				}
				return value(1)(i)
			}
			db, id, ticks := run(t, fn, 2*day+2*perHour, nil)
			cs := db.carriesOf(id, a)
			if len(cs) != 2 {
				t.Fatalf("%d carries, want 2", len(cs))
			}
			if d := cs[0].At.Sub(ticks[0]); cs[0].Reason != core.CarryInterval || d < 24*time.Hour || d >= 24*time.Hour+3*iv {
				t.Errorf("first carry %v after the start, want the first checkpoint ≥ 24 h", d)
			}
			if d := cs[1].At.Sub(cs[0].At); cs[1].Reason != core.CarryInterval || d < 24*time.Hour || d >= 24*time.Hour+3*iv {
				t.Errorf("second carry %v after the first, want the first checkpoint ≥ 24 h", d)
			}
			noTransitionAt(t, db, cs)
		})
	})
	t.Run("restored NULL row", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// The instance row as the previous release left it: history_version and carry_since
			// NULL; a new term restores it.
			db, id, ticks := run(t, value(1), 6, func(db *fakeDB, h *harness, id uuid.UUID, i int) {
				if i != 3 {
					return
				}
				db.mu.Lock()
				k := core.InstanceKey{Rule: id, LabelsHash: a}
				r := db.insts[k]
				r.HistoryVersion, r.CarrySince = 0, nil
				db.insts[k] = r
				db.mu.Unlock()
				db.setFence(2)
			})
			cs := db.carriesOf(id, a)
			if len(cs) != 1 || cs[0].Reason != core.CarryRule || !cs[0].At.Equal(ticks[3]) {
				t.Fatalf("carries %+v, want one rule carry at %v", cs, ticks[3])
			}
			if r, _, _ := db.instance(id, jobA, false); r.HistoryVersion != 1 || r.CarrySince == nil || !r.CarrySince.Equal(ticks[3]) {
				t.Errorf("instance history_version %d carry_since %v, want 1 and %v", r.HistoryVersion, r.CarrySince, ticks[3])
			}
		})
	})
}

// carryID is the carry id of §4.1: SHA-256 of "c1" ‖ org ‖ rule ‖ labels_hash ‖ tick (unix ms,
// big-endian), the first 16 bytes as a UUIDv8.
func carryID(rule uuid.UUID, lh [8]byte, tick time.Time) uuid.UUID {
	return eval.CarryID(testOrg, rule, lh, tick.UnixMilli())
}

// TestRowTimers (#666 §4.1): every transition row carries the instance's state_since, fired_at and
// resolved_at as the same tick upserts them (Pending, Firing, Resolved).
func TestRowTimers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		db := newFakeDB()
		spec := defaultSpec()
		spec.For = "1m"
		id := db.addRule(t, uuid.UUID{}, spec)
		db.setMark(id, before(id, iv, time.Now()))
		sc := &scripted{iv: iv, steps: []func() (eval.Answer, error){
			answer(series(jobA, 1)), answer(series(jobA, 1)), answer(series(jobA, 1)), answer(series(jobA, 0)), answer(series(jobA, 0)),
		}}
		h := newHarness(t, db, &evaltest.FakeSource{Fn: sc.fn}, eval.Options{Workers: 2})
		t0 := grid(id, iv, time.Now().Add(time.Millisecond))
		for i := range 5 {
			h.tickAt(id, t0.Add(time.Duration(i)*iv))
		}
		db.mu.Lock()
		defer db.mu.Unlock()
		seen := map[string]bool{}
		for _, b := range db.batches {
			for _, tr := range b.Transitions {
				var up *core.InstanceRow
				for i := range b.Upserts {
					if b.Upserts[i].LabelsHash == tr.LabelsHash {
						up = &b.Upserts[i]
					}
				}
				if up == nil {
					t.Fatalf("transition %s at %v without its upsert", tr.To, tr.At)
				}
				seen[tr.To] = true
				if tr.StateSince == nil || !tr.StateSince.Equal(up.StateSince) || !eqTime(tr.FiredAt, up.FiredAt) || !eqTime(tr.ResolvedAt, up.ResolvedAt) ||
					!eqTime(tr.ActiveAt, up.ActiveAt) {
					t.Errorf("%s row timers since %v fired %v resolved %v, upserted %v %v %v", tr.To, tr.StateSince, tr.FiredAt, tr.ResolvedAt,
						up.StateSince, up.FiredAt, up.ResolvedAt)
				}
			}
		}
		for _, s := range []string{"pending", "firing", "resolved"} {
			if !seen[s] {
				t.Errorf("no %s row", s)
			}
		}
	})
}

func eqTime(a, b *time.Time) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return a.Equal(*b)
}

// TestCarryOverdueSkippedCheckpoints (#666 review r1 #2): when every checkpoint tick of a live
// instance is missed after its carry falls due, while its other ticks (and so every hour) are
// evaluated, the carry is still written within one checkpoint spread of falling due.
func TestCarryOverdueSkippedCheckpoints(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = time.Minute
		const k = 5 // ⌈5 min / 1 min⌉ ticks per checkpoint cycle
		a := hash8(keyhash.Labels(jobA))
		db := newFakeDB()
		spec := defaultSpec()
		spec.Interval = "1m"
		id := db.addRule(t, uuid.UUID{}, spec)
		db.setMark(id, before(id, iv, time.Now()))
		h := newHarness(t, db, &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
			return eval.Answer{Series: []eval.Series{series(jobA, 1)}}, nil
		}}, eval.Options{Workers: 2})
		t0 := grid(id, iv, time.Now().Add(time.Millisecond))
		off := eval.OffsetOf(id, iv)
		isCheckpoint := func(tick time.Time) bool {
			idx := (tick.UnixMilli() - off.Milliseconds()) / iv.Milliseconds()
			return (uint64(idx)+binary.BigEndian.Uint64(a[:])%k)%k == 0 //nolint:gosec // idx > 0
		}
		skipped := 0
		for i := 0; i <= 24*60+3*k; i++ {
			tk := t0.Add(time.Duration(i) * iv)
			if tk.Sub(t0) >= 23*time.Hour && isCheckpoint(tk) {
				skipped++ // missed: the next tick runs instead
				continue
			}
			h.tickAt(id, tk)
		}
		cs := db.carriesOf(id, a)
		if skipped < 6 || len(cs) != 1 || cs[0].Reason != core.CarryInterval || isCheckpoint(cs[0].At) {
			t.Fatalf("%d checkpoint ticks skipped, carries %+v; want one interval carry on a tick that is not a checkpoint", skipped, cs)
		}
		if d := cs[0].At.Sub(t0); d < 24*time.Hour || d > 24*time.Hour+5*time.Minute+iv {
			t.Errorf("carry %v after the start, want within one checkpoint spread of 24 h", d)
		}
		db.mu.Lock()
		defer db.mu.Unlock()
		hours := map[time.Time]bool{}
		for _, hr := range db.hours {
			hours[hr] = true
		}
		for hr := t0.Truncate(time.Hour); hr.Before(cs[0].At); hr = hr.Add(time.Hour) {
			if !hours[hr] {
				t.Errorf("hour %v not recorded: coverage must stay continuous", hr)
			}
		}
	})
}
