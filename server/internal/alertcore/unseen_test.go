package alertcore

import "testing"

// unseenStep is a result, n times: b bad, f fine, n no data, e a failed query, p paused; m is the minutes to the next.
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
		"flapping and damped, paused, without data": {CoreRule{Damping: true}, []unseenStep{{'b', 1, 1}, {'f', 1, 1}, {'b', 1, 1}, {'f', 1, 1}, {'b', 1, 1},
			{'f', 1, 1}, {'b', 3, 1}, {'p', 1, 1}, {'n', 2, 1}}, Firing},
		"flapping and damped, paused, an hour without data": {CoreRule{Damping: true}, []unseenStep{{'b', 1, 1}, {'f', 1, 1}, {'b', 1, 1}, {'f', 1, 1}, {'b', 1, 1},
			{'f', 1, 1}, {'b', 3, 1}, {'p', 1, 1}, {'n', hour + 2, 1}}, Normal},
	} {
		t.Run(name, func(t *testing.T) {
			c.rule.Kind, c.rule.Cond, c.rule.IntervalMs = KindThreshold, Condition{Type: CondThreshold, Op: OpAbove, Value: 0}, 60_000
			s, at, fired := NewInstance(), t1200, false
			for _, x := range c.steps {
				for range x.n {
					r := map[byte]Result{'b': {Kind: ResultValue, Value: 1}, 'f': {Kind: ResultValue}, 'n': {Kind: ResultNoSeries}, 'e': {Kind: ResultError},
						'p': {Kind: ResultPaused}}[x.what]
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
