package alertcore

import (
	"math"
	"math/rand/v2"
	"reflect"
	"slices"
	"testing"
)

const t1200 = int64(1_767_225_600_000 + 12*3_600_000)

func minuteAt(m int64) int64 { return t1200 + m*60_000 }

func randomFlags(rng *rand.Rand) Flags {
	var f Flags
	for i := range 4 {
		if rng.IntN(2) == 0 {
			f |= Flags(1) << i
		}
	}
	return f
}

func randomState(rng *rand.Rand) InstanceState {
	states := []State{"", Normal, Pending, Firing, Resolved, NoData, Error, Paused}
	data := []DataStatus{"", DataOK, DataNoData, DataError}
	at := func() int64 {
		if rng.IntN(3) == 0 {
			return 0
		}
		return minuteAt(rng.Int64N(60))
	}
	var flaps []int64
	for i := range rng.IntN(17) {
		flaps = append(flaps, minuteAt(int64(i*3)))
	}
	return InstanceState{
		State: states[rng.IntN(len(states))], Since: at(), LastEval: minuteAt(rng.Int64N(60)),
		ActiveAt: at(), FiredAt: at(), ResolvedAt: at(), KeepFiringSince: at(), AbsentSince: at(),
		Errors: rng.IntN(3), Flags: randomFlags(rng), Data: data[rng.IntN(len(data))], Flaps: flaps,
		Notified: states[rng.IntN(len(states))], NotifiedFlags: randomFlags(rng),
		NotifiedData: data[rng.IntN(len(data))],
	}
}

var specialValues = []float64{math.NaN(), math.Inf(1), math.Inf(-1), 0, 0.02, 1, -3.5, 1e300}

func randomInput(rng *rand.Rand) TickInput {
	kinds := []ResultKind{ResultValue, ResultValue, ResultNoSeries, ResultError, ResultPaused}
	r := Result{Kind: kinds[rng.IntN(len(kinds))]}
	if r.Kind == ResultValue {
		r.Value = specialValues[rng.IntN(len(specialValues))]
		if rng.IntN(2) == 0 {
			p := specialValues[rng.IntN(len(specialValues))]
			r.Past = &p
		}
	}
	return TickInput{T: minuteAt(rng.Int64N(90)), Result: r, Silenced: rng.IntN(2) == 0, Maintenance: rng.IntN(4) == 0}
}

func randomRule(rng *rand.Rand) CoreRule {
	pol := []Policy{PolicyAlert, PolicyIgnore, PolicyKeepLast, PolicyOK}
	conds := []Condition{
		{Type: CondThreshold, Op: OpAbove, Value: 0.02}, {Type: CondThreshold, Op: OpBelow, Value: 1},
		{Type: CondRange, Op: OpInside, Low: 1, High: 5}, {Type: CondRange, Op: OpOutside, Low: 1, High: 5},
		{Type: CondChange, Op: OpIncrease, By: 1}, {Type: CondChange, Op: OpDecrease, By: 10, Percent: true},
	}
	r := CoreRule{Kind: KindThreshold, Cond: conds[rng.IntN(len(conds))], IntervalMs: 60_000,
		ForMs: rng.Int64N(4) * 60_000, KeepFiringMs: rng.Int64N(3) * 60_000, Severity: SEV1,
		NoDataAlert: rng.IntN(2) == 0, Error: pol[rng.IntN(4)], Damping: rng.IntN(2) == 0}
	if rng.IntN(4) == 0 {
		r.Kind, r.Cond = KindAbsence, Condition{Type: CondNoData, OverMs: 300_000}
	}
	return r
}

func cloneState(s InstanceState) InstanceState {
	s.Flaps = slices.Clone(s.Flaps)
	return s
}

// TestStepPure: Step never mutates its input and is deterministic; NaN is false for every
// operator and the infinities compare (T16-001, T16-002).
func TestStepPure(t *testing.T) {
	rng := rand.New(rand.NewPCG(567, 4)) //nolint:gosec // seeded, reproducible test series
	for i := range 20_000 {
		prev, in, rule := randomState(rng), randomInput(rng), randomRule(rng)
		keep := cloneState(prev)
		n1, r1 := Step(prev, in, rule)
		if !reflect.DeepEqual(prev, keep) {
			t.Fatalf("case %d: Step mutated prev", i)
		}
		n2, r2 := Step(prev, in, rule)
		if !reflect.DeepEqual(n1, n2) || !reflect.DeepEqual(r1, r2) {
			t.Fatalf("case %d: Step is not deterministic", i)
		}
		if len(n1.Flaps) > 16 {
			t.Fatalf("case %d: %d flaps kept", i, len(n1.Flaps))
		}
		if in.T > prev.LastEval && len(n1.Flaps) > len(prev.Flaps) && len(prev.Flaps) > 0 && &n1.Flaps[0] == &prev.Flaps[0] {
			t.Fatalf("case %d: a new flap was written into prev's array", i)
		}
	}

	nan, inf := math.NaN(), math.Inf(1)
	fires := func(c Condition, v float64, past *float64) bool {
		rule := CoreRule{Kind: KindThreshold, Cond: c, Severity: SEV1, NoDataAlert: true, Error: PolicyAlert}
		next, _ := Step(NewInstance(), TickInput{T: t1200, Result: Result{Kind: ResultValue, Value: v, Past: past}}, rule)
		return next.State == Firing
	}
	one, zero, nanP, minus10 := 1.0, 0.0, nan, -10.0
	nanConds := []Condition{
		{Type: CondThreshold, Op: OpAbove, Value: 0.02}, {Type: CondThreshold, Op: OpBelow, Value: 0.02},
		{Type: CondRange, Op: OpInside, Low: 1, High: 5}, {Type: CondRange, Op: OpOutside, Low: 1, High: 5},
		{Type: CondChange, Op: OpIncrease, By: 1}, {Type: CondChange, Op: OpDecrease, By: 1},
		{Type: CondChange, Op: OpIncrease, By: 1, Percent: true}, {Type: CondChange, Op: OpDecrease, By: 1, Percent: true},
	}
	for _, c := range nanConds {
		if fires(c, nan, &one) || (c.Type == CondChange && fires(c, 3, &nanP)) {
			t.Errorf("%+v: NaN fired", c)
		}
	}
	for _, c := range []struct {
		cond Condition
		v    float64
		past *float64
		want bool
	}{
		{Condition{Type: CondThreshold, Op: OpAbove, Value: 0.02}, inf, nil, true},
		{Condition{Type: CondThreshold, Op: OpBelow, Value: 0.02}, -inf, nil, true},
		{Condition{Type: CondThreshold, Op: OpAbove, Value: 0.02}, -inf, nil, false},
		{Condition{Type: CondRange, Op: OpInside, Low: 1, High: 5}, inf, nil, false},
		{Condition{Type: CondRange, Op: OpOutside, Low: 1, High: 5}, -inf, nil, true},
		{Condition{Type: CondRange, Op: OpInside, Low: 1, High: 5}, 1, nil, true},
		{Condition{Type: CondRange, Op: OpInside, Low: 1, High: 5}, 5, nil, true},
		{Condition{Type: CondChange, Op: OpIncrease, By: 1}, inf, &zero, true},
		{Condition{Type: CondChange, Op: OpIncrease, By: 1}, 3, nil, false},
		{Condition{Type: CondChange, Op: OpIncrease, By: 1}, 2, &one, false},
		{Condition{Type: CondChange, Op: OpIncrease, By: 1}, 2.5, &one, true},
		{Condition{Type: CondChange, Op: OpDecrease, By: 1}, -1, &one, true},
		{Condition{Type: CondChange, Op: OpIncrease, By: 50, Percent: true}, 5, &zero, false},
		{Condition{Type: CondChange, Op: OpDecrease, By: 50, Percent: true}, 0.4, &one, true},
		{Condition{Type: CondChange, Op: OpDecrease, By: 50, Percent: true}, -16, &minus10, true},
		{Condition{Type: CondChange, Op: OpIncrease, By: 50, Percent: true}, -4, &minus10, true},
	} {
		if got := fires(c.cond, c.v, c.past); got != c.want {
			t.Errorf("%+v v=%v: fired %t, want %t", c.cond, c.v, got, c.want)
		}
	}
}

// TestForLengthened: a new rule version that lengthens for turns Firing back to Pending, as the
// reference does.
func TestForLengthened(t *testing.T) {
	prev := InstanceState{State: Firing, Since: minuteAt(0), LastEval: minuteAt(4), ActiveAt: minuteAt(0),
		FiredAt: minuteAt(0), Flags: 0, Data: DataOK, Flaps: []int64{minuteAt(0)}, Notified: Firing, NotifiedData: DataOK}
	rule := CoreRule{Kind: KindThreshold, Cond: Condition{Type: CondThreshold, Op: OpAbove, Value: 0.02},
		IntervalMs: 60_000, ForMs: 600_000, Severity: SEV1, NoDataAlert: true, Error: PolicyAlert}
	next, recs := Step(prev, TickInput{T: minuteAt(5), Result: Result{Kind: ResultValue, Value: 1}}, rule)
	want := []Transition{{T: minuteAt(5), From: Firing, To: Pending, Data: DataOK, History: true, Outbox: true, Unseen: Firing}}
	if next.State != Pending || next.FiredAt != 0 || next.ActiveAt != minuteAt(0) || !slices.Equal(recs, want) {
		t.Errorf("state %+v, records %v", next, fmtTransitions(recs))
	}
}
