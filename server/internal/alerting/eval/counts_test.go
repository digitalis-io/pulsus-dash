package eval_test

import (
	"cmp"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
)

// TestLinesStop (T16-003): what an alert that fired on a count of log lines is, is decided by the value 0 when there are none any more, whether the
// answer is empty or has other series; that is the value of the record, too. By a change, the value of then counts. A failed query is no 0.
func TestLinesStop(t *testing.T) {
	change := defaultSpec()
	op, by, mode, over := "decrease", 5.0, "absolute", "1h"
	change.Condition.Type, change.Condition.Value = "change", nil
	change.Condition.Op, change.Condition.By, change.Condition.ByMode, change.Condition.Over = &op, &by, &mode, &over
	nine := 9.0
	then := []eval.Series{{Labels: jobA, Past: &nine}}
	for name, c := range map[string]struct {
		change bool
		first  eval.Series
		then   eval.Answer
		fails  bool
		want   string
		status string // of the check, ok when empty
	}{
		"no lines":                     {first: series(jobA, 3), then: eval.Answer{Counts: true}, want: "resolved", status: "noLines"},
		"no lines of this series":      {first: series(jobA, 3), then: eval.Answer{Counts: true, Series: []eval.Series{series(jobB, 1)}}, want: "resolved"},
		"no count of lines":            {first: series(jobA, 3), then: eval.Answer{}, want: "firing", status: "noData"},
		"the query fails":              {first: series(jobA, 3), then: eval.Answer{Counts: true}, fails: true, want: "firing", status: "error"},
		"fewer, and now none":          {change: true, first: eval.Series{Labels: jobA, Value: 1, Past: &nine}, then: eval.Answer{Counts: true, PastOnly: then}, want: "firing", status: "noLines"},
		"fewer, and none then and now": {change: true, first: eval.Series{Labels: jobA, Value: 1, Past: &nine}, then: eval.Answer{Counts: true}, want: "resolved", status: "noLines"},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const iv = 30 * time.Second
				db := newFakeDB()
				last := func() (eval.Answer, error) { return c.then, nil }
				if c.fails {
					last = failing
				}
				sc := &scripted{iv: iv, steps: []func() (eval.Answer, error){answer(c.first), last}}
				spec := defaultSpec()
				if c.change {
					spec = change
				}
				id := db.addRule(t, uuid.UUID{}, spec)
				db.setMark(id, before(id, iv, time.Now()))
				h := newHarness(t, db, &evaltest.FakeSource{Fn: sc.fn}, eval.Options{Workers: 1})
				at := grid(id, iv, time.Now().Add(time.Millisecond)).Add(iv)
				h.until(2*time.Minute, "two ticks", func() bool { return h.committed(id, at) })
				_, st, ok := db.instance(id, jobA, false)
				if !ok || string(st.State) != c.want {
					t.Fatalf("%v, %s; want %s", ok, st.State, c.want)
				}
				marks := db.marksOf(id)
				if got := marks[len(marks)-1].Status; got != cmp.Or(c.status, "ok") {
					t.Errorf("the check found %s, want %s", got, cmp.Or(c.status, "ok"))
				}
				db.mu.Lock()
				defer db.mu.Unlock()
				for _, b := range db.batches {
					for _, tr := range b.Transitions {
						if tr.To == "resolved" && (tr.Value == nil || *tr.Value != 0) {
							t.Errorf("resolved by %v, want 0", tr.Value)
						}
					}
				}
			})
		})
	}
}
