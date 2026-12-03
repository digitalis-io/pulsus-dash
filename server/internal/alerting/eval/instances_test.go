package eval_test

import (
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
			failing, failing, answer(), answer(series(jobA, 1)), answer(series(jobA, 1), series(jobB, 1)), answer(series(jobB, 1)),
		}}
		id := db.addRule(t, uuid.UUID{}, defaultSpec())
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
		step(2)
		if got := state(nil, true); got != "nodata" {
			t.Errorf("tick 3 (no series): placeholder %s, want nodata", got)
		}
		step(3)
		if got, a := state(nil, true), state(jobA, false); got != "normal" || a != "firing" {
			t.Errorf("tick 4 {a}: placeholder %s, a %s; want normal and firing", got, a)
		}
		if r, _, _ := db.instance(id, nil, true); !r.Placeholder || r.IdleSince == nil {
			t.Errorf("tick 4: placeholder row %+v: want is_placeholder and idle", r)
		}
		step(4)
		if a, b := state(jobA, false), state(jobB, false); a != "firing" || b != "firing" {
			t.Errorf("tick 5 {a,b}: a %s, b %s; want firing", a, b)
		}
		step(5)
		if a, b := state(jobA, false), state(jobB, false); a != "nodata" || b != "firing" {
			t.Errorf("tick 6 {b}: a %s, b %s; want nodata (kept) and firing", a, b)
		}
		if _, _, ok := db.instance(id, nil, true); !ok {
			t.Error("tick 6: the placeholder was dropped")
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
		spec.Interval, spec.NoData = "1m", ptr("ok")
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
