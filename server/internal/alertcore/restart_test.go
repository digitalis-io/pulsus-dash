package alertcore

import (
	"reflect"
	"testing"
)

// Restart: whatever an instance was, the next result starts from Normal, and what the readers hear leads to its end.
func TestRestart(t *testing.T) {
	const at, minute = 10 * 60_000, 60_000
	firing := InstanceState{State: Firing, Since: 1, FiredAt: 1, ActiveAt: 1, LastEval: minute, Notified: Firing, Data: DataOK, NotifiedData: DataOK}
	damped := firing // it resolved, but flapping held that back
	damped.State, damped.Flags, damped.Flaps = Normal, FlagFlapping, []int64{1, 2, 3, 4, 5, 6, 7}
	paused := InstanceState{State: Paused, Since: 5, LastEval: minute, Notified: Paused, Data: DataOK, NotifiedData: DataOK}
	held := paused // paused while flapping: the dispatcher still has it firing
	held.Notified = Firing
	pending := InstanceState{State: Pending, Since: 1, ActiveAt: 1, LastEval: minute, Notified: Pending, Data: DataOK, NotifiedData: DataOK}
	rec := func(from State, history, outbox bool) []Transition {
		return []Transition{{T: at, From: from, To: Paused, Data: DataOK, History: history, Outbox: outbox}}
	}
	rule := CoreRule{Kind: KindThreshold, Cond: Condition{Type: CondThreshold, Op: OpAbove, Value: 0}, ForMs: 5 * minute, Damping: true}
	for _, c := range []struct {
		name string
		prev InstanceState
		want State
		recs []Transition
	}{
		{"new", InstanceState{}, Normal, nil},
		{"normal", InstanceState{State: Normal, Since: 7, LastEval: minute}, Normal, nil},
		{"firing", firing, Paused, rec(Firing, true, true)},
		{"pending", pending, Paused, rec(Pending, true, true)},
		{"damped", damped, Paused, rec(Normal, true, true)},
		{"paused", paused, Paused, nil},
		{"paused, not told", held, Paused, rec(Firing, false, true)},
	} {
		t.Run(c.name, func(t *testing.T) {
			s, recs := Restart(c.prev, at)
			if s.State != c.want || s.Notified != c.want || s.ActiveAt != 0 || s.FiredAt != 0 || s.Flags != 0 || len(s.Flaps) != 0 || s.LastEval != at {
				t.Errorf("state %+v", s)
			}
			if !reflect.DeepEqual(recs, c.recs) {
				t.Errorf("records %+v, want %+v", recs, c.recs)
			}
			// The condition holds: for counts from here, and each step is told at once, damping or not.
			next, told := Step(s, TickInput{T: at + 1, Result: Result{Kind: ResultValue, Value: 1}}, rule)
			if next.State != Pending || next.ActiveAt != at+1 || len(told) != 1 || !told[0].Outbox {
				t.Errorf("the next result: %+v, %+v; want pending from now", next, told)
			}
		})
	}
}
