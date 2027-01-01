package alertcore

import (
	"math"
	"math/rand/v2"
	"reflect"
	"testing"
)

// unseenStep is a result, n times: b bad, f fine, q NaN, n no data, e a failed query, p paused; m is the minutes to the next.
type unseenStep struct {
	what byte
	n, m int
}

// toldOver is whether the record tells people that the alert is over: one that nobody saw end says so.
func toldOver(r Transition) bool {
	return r.Outbox && r.Unseen == "" && (r.To == Normal || r.To == Pending || r.To == Resolved)
}

// An alert that fired is not told as over before a value is seen that is fine, whatever comes between: failed queries, missing data,
// a pause; one check without data never ends it, and it lasts while the condition still holds.
func TestUnseenEnd(t *testing.T) {
	const hour = 60
	for name, c := range map[string]struct {
		rule  CoreRule
		steps []unseenStep
		want  State // at the end
	}{
		"failed, then one check without data":        {CoreRule{}, []unseenStep{{'b', 1, 1}, {'e', 2, 1}, {'n', 1, 1}}, Error},
		"the same, alert":                            {CoreRule{NoDataAlert: true}, []unseenStep{{'b', 1, 1}, {'e', 2, 1}, {'n', 1, 1}}, Error},
		"failed, then without data for its for":      {CoreRule{NoDataAlert: true, ForMs: 5 * 60_000}, []unseenStep{{'b', 6, 1}, {'e', 2, 1}, {'n', 6, 1}}, NoData},
		"failed, without data, and bad again":        {CoreRule{}, []unseenStep{{'b', 1, 1}, {'e', 2, 1}, {'n', 2, 1}, {'b', 1, 1}}, Firing},
		"with a for: failed, and bad again":          {CoreRule{ForMs: 5 * 60_000}, []unseenStep{{'b', 6, 1}, {'e', 2, 1}, {'b', 1, 1}}, Firing},
		"with a for: NoData, and bad again":          {CoreRule{NoDataAlert: true, ForMs: 5 * 60_000}, []unseenStep{{'b', 6, 1}, {'n', 7, 1}, {'b', 1, 1}}, Firing},
		"with a for: paused, and bad again":          {CoreRule{ForMs: 5 * 60_000}, []unseenStep{{'b', 6, 1}, {'p', 2, 1}, {'b', 1, 1}}, Firing},
		"paused, then two checks without data":       {CoreRule{}, []unseenStep{{'b', 1, 1}, {'p', 1, 1}, {'n', 2, 1}}, Firing},
		"paused, then a failed query":                {CoreRule{}, []unseenStep{{'b', 1, 1}, {'p', 1, 1}, {'e', 1, 1}}, Firing},
		"paused, then a failed query, ignored":       {CoreRule{Error: PolicyIgnore}, []unseenStep{{'b', 1, 1}, {'p', 1, 1}, {'e', 1, 1}}, Firing},
		"paused, then a failed query, the last kept": {CoreRule{Error: PolicyKeepLast}, []unseenStep{{'b', 1, 1}, {'p', 1, 1}, {'e', 1, 1}}, Firing},
		"NoData paused, then one check without data": {CoreRule{NoDataAlert: true}, []unseenStep{{'n', 3, 1}, {'p', 1, 1}, {'n', 1, 1}}, NoData},
		"NoData failed, then one without data":       {CoreRule{NoDataAlert: true}, []unseenStep{{'n', 3, 1}, {'e', 2, 1}, {'n', 1, 1}}, NoData},
		"failed, then an hour without data":          {CoreRule{}, []unseenStep{{'b', 1, 1}, {'e', 2, 1}, {'n', hour + 1, 1}}, Normal},
		"one check that answers NaN":                 {CoreRule{}, []unseenStep{{'b', 1, 1}, {'q', 1, 1}}, Firing},
		"NaN, then bad again":                        {CoreRule{ForMs: 5 * 60_000}, []unseenStep{{'b', 6, 1}, {'q', 4, 1}, {'b', 1, 1}}, Firing},
		"NaN and no data by turns, for an hour":      {CoreRule{}, []unseenStep{{'b', 1, 1}, {'q', 30, 1}, {'n', 30, 1}, {'q', 2, 1}}, Normal},
		"ended unseen, then NaN":                     {CoreRule{}, []unseenStep{{'b', 1, 1}, {'n', hour + 1, 1}, {'q', 5, 1}}, Normal},
		"failed, then NaN":                           {CoreRule{}, []unseenStep{{'b', 1, 1}, {'e', 2, 1}, {'q', 1, 1}}, Error},
		"paused, then NaN":                           {CoreRule{}, []unseenStep{{'b', 1, 1}, {'p', 1, 1}, {'q', 1, 1}}, Firing},
		"kept firing, then NaN":                      {CoreRule{KeepFiringMs: 3 * 60_000}, []unseenStep{{'b', 1, 1}, {'q', 9, 1}}, Firing},
		"NaN for its for, alert":                     {CoreRule{NoDataAlert: true, ForMs: 5 * 60_000}, []unseenStep{{'b', 6, 1}, {'q', 6, 1}}, NoData},
		"NoData of an alert that fired, then NaN":    {CoreRule{NoDataAlert: true}, []unseenStep{{'b', 1, 1}, {'n', 3, 1}, {'q', 3, 1}}, NoData},
		"flapping and damped, paused, without data": {CoreRule{Damping: true}, []unseenStep{{'b', 1, 1}, {'f', 1, 1}, {'b', 1, 1}, {'f', 1, 1}, {'b', 1, 1},
			{'f', 1, 1}, {'b', 3, 1}, {'p', 1, 1}, {'n', 2, 1}}, Firing},
		"flapping and damped, paused, seen fine, paused, without data": {CoreRule{Damping: true}, []unseenStep{{'b', 1, 1}, {'f', 1, 1}, {'b', 1, 1}, {'f', 1, 1},
			{'b', 1, 1}, {'f', 1, 1}, {'b', 2, 1}, {'p', 2, 1}, {'f', 1, 1}, {'p', 1, 1}, {'n', 1, 1}}, Normal},
		"flapping and damped, paused, an hour without data": {CoreRule{Damping: true}, []unseenStep{{'b', 1, 1}, {'f', 1, 1}, {'b', 1, 1}, {'f', 1, 1}, {'b', 1, 1},
			{'f', 1, 1}, {'b', 3, 1}, {'p', 1, 1}, {'n', hour + 2, 1}}, Normal},
	} {
		t.Run(name, func(t *testing.T) {
			c.rule.Kind, c.rule.Cond, c.rule.IntervalMs = KindThreshold, Condition{Type: CondThreshold, Op: OpAbove, Value: 0}, 60_000
			s, at, fired := NewInstance(), t1200, false
			for _, x := range c.steps {
				for range x.n {
					r := map[byte]Result{'b': {Kind: ResultValue, Value: 1}, 'f': {Kind: ResultValue}, 'q': {Kind: ResultValue, Value: math.NaN()},
						'n': {Kind: ResultNoSeries}, 'e': {Kind: ResultError}, 'p': {Kind: ResultPaused}}[x.what]
					var recs []Transition
					s, recs = Step(s, TickInput{T: at, Result: r}, c.rule)
					for _, rec := range recs {
						if toldOver(rec) && x.what != 'f' && (fired || rec.From == NoData || rec.From == Paused) {
							t.Errorf("minute %d, %c: told as over: %s", (at-t1200)/60_000, x.what, fmtTransitions(recs))
						}
					}
					fired = fired || s.State == Firing
					at += int64(x.m) * 60_000
				}
			}
			if s.State != c.want {
				t.Errorf("%s at the end, want %s", s.State, c.want)
			}
		})
	}
}

// For an alert that fired, a value that says nothing is a check without data; for any other instance it only doesn't meet the condition.
func TestUnknownValue(t *testing.T) {
	nan, inf := math.NaN(), math.Inf(1)
	p := func(v float64) *float64 { return &v }
	up, down := Condition{Type: CondChange, Op: OpIncrease, By: 5}, Condition{Type: CondChange, Op: OpDecrease, By: 5}
	upPct, downPct := up, down
	upPct.Percent, downPct.Percent = true, true
	over := Condition{Type: CondThreshold, Op: OpAbove, Value: 1}
	for name, c := range map[string]struct {
		cond    Condition
		v       float64
		past    *float64
		unknown bool
	}{
		"NaN":                               {over, nan, nil, true},
		"NaN, below":                        {Condition{Type: CondThreshold, Op: OpBelow, Value: 1}, nan, nil, true},
		"NaN, outside":                      {Condition{Type: CondRange, Op: OpOutside, Low: 1, High: 2}, nan, nil, true},
		"-Inf is below":                     {over, -inf, nil, false},
		"Inf isn't inside":                  {Condition{Type: CondRange, Op: OpInside, Low: 1, High: 2}, inf, nil, false},
		"no older value":                    {up, 3, nil, true},
		"an older value of NaN":             {up, 3, &nan, true},
		"no change":                         {up, 3, p(3), false},
		"Inf since Inf":                     {up, inf, &inf, true},
		"down from Inf, by percent":         {downPct, 3, &inf, true},
		"down from Inf, looking for more":   {upPct, 5, &inf, false},
		"up from -Inf, by percent":          {upPct, 5, p(-inf), true},
		"up from -Inf, looking for less":    {downPct, 5, p(-inf), false},
		"nothing since nothing":             {upPct, 0, p(0), false},
		"up from nothing, looking for less": {downPct, 3, p(0), false},
	} {
		t.Run(name, func(t *testing.T) {
			rule := CoreRule{Kind: KindThreshold, Cond: c.cond}
			r := Result{Kind: ResultValue, Value: c.v, Past: c.past}
			if s, recs := Step(NewInstance(), TickInput{T: t1200, Result: r}, rule); s.State != Normal || s.Data != DataOK || s.Missed != 0 || len(recs) != 0 {
				t.Errorf("a new instance: %+v, %s", s, fmtTransitions(recs))
			}
			firing := InstanceState{State: Firing, FiredAt: 1, ActiveAt: 1, LastEval: 1, Notified: Firing}
			s, recs := Step(firing, TickInput{T: t1200, Result: r}, rule)
			if c.unknown && (s.State != Firing || s.Data != DataNoData || s.Missed != 1 || len(recs) != 0) {
				t.Errorf("an alert that fires: %+v, %s; want it held, without data", s, fmtTransitions(recs))
			}
			if !c.unknown && (s.State != Resolved || s.Unseen != "") {
				t.Errorf("an alert that fires: %+v; want it resolved", s)
			}
		})
	}
}

// By percent, a change from 0 in the direction that is looked for is more than any percentage: an alert that fired goes on, with data.
func TestChangeFromNothing(t *testing.T) {
	zero := 0.0
	for op, v := range map[string]float64{OpIncrease: 3, OpDecrease: -3} {
		rule := CoreRule{Kind: KindThreshold, Cond: Condition{Type: CondChange, Op: op, By: 50, Percent: true}, NoDataAlert: true}
		r := Result{Kind: ResultValue, Value: v, Past: &zero}
		if s, _ := Step(NewInstance(), TickInput{T: t1200, Result: r}, rule); s.State != Normal {
			t.Errorf("%s: a new instance is %s", op, s.State)
		}
		s := InstanceState{State: Firing, FiredAt: 1, ActiveAt: 1, LastEval: 1, Notified: Firing}
		for i := range int64(5) {
			if s, _ = Step(s, TickInput{T: t1200 + i*60_000, Result: r}, rule); s.State != Firing || s.Data != DataOK || s.Missed != 0 {
				t.Errorf("%s, check %d: %+v, want it firing, with data", op, i, s)
			}
		}
	}
}

// Without lines a count of log lines is 0, for an alert that fired alone, and only if the rule doesn't tell of missing data. An older value that is missing is 0 as well.
func TestCountWithoutLines(t *testing.T) {
	p := func(v float64) *float64 { return &v }
	none := Result{Kind: ResultNoSeries}
	above, below := Condition{Type: CondThreshold, Op: OpAbove, Value: 2}, Condition{Type: CondThreshold, Op: OpBelow, Value: 2}
	up, down := Condition{Type: CondChange, Op: OpIncrease, By: 5}, Condition{Type: CondChange, Op: OpDecrease, By: 5}
	upPct := up
	upPct.Percent = true
	for name, c := range map[string]struct {
		cond  Condition
		r     Result
		alert bool
		want  State
		data  DataStatus
	}{
		"above":                       {above, none, false, Resolved, DataOK},
		"below":                       {below, none, false, Firing, DataOK},
		"above, missing data told of": {above, none, true, Firing, DataNoData},
		"NaN":                         {above, Result{Kind: ResultValue, Value: math.NaN()}, false, Firing, DataNoData},
		"up, and gone":                {up, Result{Kind: ResultNoSeries, Past: p(9)}, false, Resolved, DataOK},
		"down, and gone":              {down, Result{Kind: ResultNoSeries, Past: p(9)}, false, Firing, DataOK},
		"down, gone now and then":     {down, none, false, Resolved, DataOK},
		"up from no lines":            {up, Result{Kind: ResultValue, Value: 9}, false, Firing, DataOK},
		"up a little from no lines":   {up, Result{Kind: ResultValue, Value: 3}, false, Resolved, DataOK},
		"up by percent from no lines": {upPct, Result{Kind: ResultValue, Value: 3}, false, Firing, DataOK},
	} {
		t.Run(name, func(t *testing.T) {
			rule := CoreRule{Kind: KindThreshold, Cond: c.cond, NoDataAlert: c.alert, Counts: true}
			firing := InstanceState{State: Firing, FiredAt: 1, ActiveAt: 1, LastEval: 1, Notified: Firing}
			if s, _ := Step(firing, TickInput{T: t1200, Result: c.r}, rule); s.State != c.want || s.Data != c.data {
				t.Errorf("an alert that fires: %s, %s; want %s, %s", s.State, s.Data, c.want, c.data)
			}
			others := rule
			others.Counts = false
			a, _ := Step(NewInstance(), TickInput{T: t1200, Result: c.r}, rule)
			if b, _ := Step(NewInstance(), TickInput{T: t1200, Result: c.r}, others); !reflect.DeepEqual(a, b) {
				t.Errorf("a new instance: %+v, and %+v when the query counts no lines", a, b)
			}
		})
	}
}

// An Error that was told ends with a word, though the rule was deleted and restored meanwhile: no data before it says nothing of it.
func TestRestartAfterError(t *testing.T) {
	rule := CoreRule{Kind: KindThreshold, Cond: Condition{Type: CondThreshold, Op: OpAbove, Value: 0}, NoDataAlert: true}
	for _, run := range []string{"nnnee|", "nnneep|", "nnnee|e"} {
		s, at := NewInstance(), t1200
		var last Transition
		for _, c := range run + "n" {
			at += 60_000
			var recs []Transition
			if c == '|' {
				s, recs = Restart(s, at)
			} else {
				s, recs = Step(s, TickInput{T: at, Result: map[rune]Result{'n': {Kind: ResultNoSeries}, 'e': {Kind: ResultError}, 'p': {Kind: ResultPaused}}[c]}, rule)
			}
			for _, r := range recs {
				if r.Outbox {
					last = r
				}
			}
		}
		if last.To != Normal || last.Unseen != "" {
			t.Errorf("%s: %+v was told last, want the end of the Error", run, last)
		}
	}
}

// An alert that ended unseen, then NoData since the rule now tells of it, then Error: without data it stays in Error until it is NoData again.
func TestUnseenErrorAfterNoData(t *testing.T) {
	rule := CoreRule{Kind: KindThreshold, Cond: Condition{Type: CondThreshold, Op: OpAbove, Value: 0}, NoDataAlert: true}
	s := InstanceState{State: Error, Notified: Error, Unseen: Firing, Errors: 2, LastEval: 1}
	for i, want := range []State{Error, Error, NoData} {
		if s, _ = Step(s, TickInput{T: t1200 + int64(i)*60_000, Result: Result{Kind: ResultNoSeries}}, rule); s.State != want {
			t.Errorf("check %d: %s, want %s", i, s.State, want)
		}
	}
}

// TestUnseenRandom: random rules, results, gaps, edits, deletions and restored states. By the records that are told alone: an alert that fired, or was told as
// without data, is told as over, and as seen fine, only once a value said so (or a failed query, by the policy OK); missing data is only ever told of
// by a rule that tells of it; each record of a check goes on from the one before; and when all is fine for a while, that is what was told last.
func TestUnseenRandom(t *testing.T) {
	for seed := range uint64(20_000) {
		rng := rand.New(rand.NewPCG(seed, 16)) //nolint:gosec // seeded, reproducible runs
		rule := CoreRule{Kind: KindThreshold, Cond: Condition{Type: CondThreshold, Op: OpAbove, Value: 0}, IntervalMs: 60_000, ForMs: rng.Int64N(3) * 120_000,
			KeepFiringMs: rng.Int64N(2) * 180_000, NoDataAlert: rng.IntN(2) == 0, Damping: rng.IntN(3) == 0, Error: PolicyAlert}
		absence := rng.IntN(5) == 0
		if absence {
			rule.Kind, rule.Cond = KindAbsence, Condition{Type: CondNoData, OverMs: 180_000}
		}
		if rng.IntN(3) == 0 {
			rule.Error = []Policy{PolicyIgnore, PolicyKeepLast, PolicyOK}[rng.IntN(3)]
		}
		rule.Counts = !absence && rng.IntN(4) == 0
		s, at, told := NewInstance(), t1200, Normal
		open, last := State(""), Normal // what was told and not seen fine since; the last state told in which an alert is open
		var run []byte
		what := byte('f')
		fired := false // found bad since it was seen fine
		read := func(recs []Transition, goesOn bool) {
			for _, r := range recs {
				if !r.Outbox {
					continue
				}
				if goesOn && r.From != told {
					t.Fatalf("seed %d, %s: a record from %s, and %s was told last", seed, run, r.From, told)
				}
				if told = r.To; told == Firing || told == NoData || told == Error {
					last = told
				}
				switch told {
				case Firing:
					open = Firing
				case NoData:
					if open == "" {
						open = NoData
					}
				case Normal, Pending, Resolved:
					if open == Firing && r.Unseen != Firing || open == NoData && r.Unseen == "" && last != Error { // an Error is over once the query works
						t.Fatalf("seed %d, %s: %s is told as over, %+v", seed, run, open, r)
					}
					if open == NoData && r.Unseen == NoData {
						open = "" // it ended without a word
					}
				}
			}
		}
		step := func() {
			r := map[byte]Result{'b': {Kind: ResultValue, Value: 1}, 'f': {Kind: ResultValue}, 'q': {Kind: ResultValue, Value: math.NaN()},
				'n': {Kind: ResultNoSeries}, 'e': {Kind: ResultError}, 'p': {Kind: ResultPaused}}[what]
			run = append(run, what)
			fine := what == 'f' || absence && (what == 'b' || what == 'q') || what == 'e' && rule.Error == PolicyOK ||
				what == 'n' && rule.Counts && !rule.NoDataAlert && s.Unseen == Firing
			if fine || open == NoData && (what == 'b' || what == 'q' && s.Unseen != Firing) {
				open = ""
			}
			was := s.State
			var recs []Transition
			defer func() {
				if what == 'f' && s.State != Firing { // else it is kept firing
					fired = false
				}
				if !fired && s.State == Firing && what != 'b' && !absence {
					t.Fatalf("seed %d, %s: firing, though it was seen fine and not bad since", seed, run)
				}
				fired = fired || what == 'b'
			}()
			s, recs = Step(s, TickInput{T: at, Result: r}, rule)
			if s.State == NoData && was != NoData && !rule.NoDataAlert {
				t.Fatalf("seed %d, %s: NoData, of which the rule doesn't tell", seed, run)
			}
			read(recs, true)
		}
		for range 120 {
			if rng.IntN(4) == 0 {
				what = "bbbbffnnnepq"[rng.IntN(12)]
			}
			switch rng.IntN(60) {
			case 0:
				rule.NoDataAlert = !rule.NoDataAlert
			case 1:
				rule.ForMs = rng.Int64N(3) * 120_000
			case 2:
				rule.Damping = !rule.Damping
			case 3:
				run = append(run, '|')
				var recs []Transition
				s, recs = Restart(s, at)
				read(recs, false)
			case 4:
				at += 70 * 60_000
			}
			at += 60_000
			step()
		}
		for what = 'f'; len(run) < 400; at += 60_000 {
			step()
		}
		if s.State != Normal || told != Normal || s.Unseen != "" || s.NotifiedUnseen != "" || open != "" {
			t.Fatalf("seed %d, %s: %+v at the end, and %s was told last", seed, run, s, told)
		}
	}
}
