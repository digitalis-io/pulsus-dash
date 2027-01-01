package alertcore

import "math"

// Timing constants of T16-002 and T16-004.
const (
	ResolvedHoldMs = 15 * 60 * 1000 // T16-002: Resolved is held this long before Normal
	FlapWindowMs   = 60 * 60 * 1000 // T16-004: the flapping window (t − FlapWindowMs, t]
	FlapThreshold  = 6              // T16-004: state changes in the window that set flapping
	flapCap        = 16             // T16 §4.3 RingBuf<Ts, 16>
	errorsToEnter  = 2              // T16-003: consecutive failures before Error under alert
)

// outcome is what one tick's result means for the lifecycle (plan #567 §4.2).
type outcome uint8

const (
	outTrue     outcome = iota // the condition holds
	outFalse                   // the condition does not hold (also policy ok)
	outSkip                    // not evaluated: policy ignore, or the first error under alert
	outKeepLast                // evaluated, the state is kept, stale is set
	outNoData                  // enter NoData (NoData alert)
	outError                   // enter Error (Error alert, second consecutive failure)
	outPause                   // the rule is paused
)

// NewInstance is a new instance: Normal, nothing notified.
func NewInstance() InstanceState {
	return InstanceState{State: Normal, Data: DataOK, Notified: Normal, NotifiedData: DataOK}
}

// Step evaluates one tick of one instance (T16 §4.4, plan #567 §4). It never mutates prev and
// keeps no state of its own, so it is safe from any goroutine; Flaps is copied when it changes,
// never written in place. A tick at or before prev.LastEval is a re-run of a done tick and
// returns prev with no record (T16-007). Any result kind other than value, noSeries and paused
// is read as an error.
func Step(prev InstanceState, in TickInput, rule CoreRule) (InstanceState, []Transition) {
	if in.T <= prev.LastEval {
		return prev, nil
	}
	s := prev
	s.State, s.Notified = stateOr(s.State), stateOr(s.Notified)
	s.Data, s.NotifiedData = dataOr(s.Data), dataOr(s.NotifiedData)
	from, fromFlags, fromData := s.State, s.Flags, s.Data
	notified, notifiedFlags, notifiedData := s.Notified, s.NotifiedFlags, s.NotifiedData

	out := classify(in, rule, &s)
	data := dataOf(in.Result, rule)
	to := from
	switch {
	case out == outSkip && from == Paused:
		// A resume always leaves Paused for Normal, even when its first result is skipped (no
		// series under ignore, a first error under alert): the instance is no longer paused, and
		// the record tells the dispatcher so (#616). A Paused instance has no timers to freeze.
		to = Normal
	case out == outSkip:
		// Only the lifecycle timers freeze; flags and the data status still update.
		d := in.T - prev.LastEval
		shift(&s.ActiveAt, d)
		shift(&s.KeepFiringSince, d)
		shift(&s.ResolvedAt, d)
	default:
		to = apply(out, base(from, in.Result.Kind, rule), &s, in.T, rule)
	}
	s.LastEval = in.T
	if to != from {
		s.State, s.Since = to, in.T
		s.Flaps = addFlap(s.Flaps, in.T)
	}

	var flags Flags
	if in.Silenced {
		flags |= FlagSilenced
	}
	if in.Maintenance {
		flags |= FlagMaintenance
	}
	if out == outKeepLast {
		flags |= FlagStale
	}
	if flapCount(s.Flaps, in.T) >= FlapThreshold {
		flags |= FlagFlapping
	}
	s.Flags, s.Data = flags, data

	// Records (§4.5).
	stateChanged := to != from
	marksChanged := flags != fromFlags || data != fromData
	held := notified != from || notifiedFlags != fromFlags || notifiedData != fromData
	damp := rule.Damping && (flags&FlagFlapping != 0 || held)
	agree := out != outSkip && !stateChanged
	var recs []Transition
	switch {
	case !damp:
		if stateChanged || marksChanged {
			recs = append(recs, Transition{T: in.T, From: from, To: to, Flags: flags, Data: data, History: true, Outbox: true})
		}
		s.Notified, s.NotifiedFlags, s.NotifiedData = to, flags, data
	case !agree:
		if stateChanged || marksChanged {
			recs = append(recs, Transition{T: in.T, From: from, To: to, Flags: flags, Data: data, History: true})
		}
	default:
		if marksChanged {
			recs = append(recs, Transition{T: in.T, From: to, To: to, Flags: flags, Data: data, History: true})
		}
		if notified != to || notifiedFlags != flags || notifiedData != data {
			recs = append(recs, Transition{T: in.T, From: notified, To: to, Flags: flags, Data: data, Outbox: true})
			s.Notified, s.NotifiedFlags, s.NotifiedData = to, flags, data
		}
	}
	return s, recs
}

// Restart ends an instance at t because its rule was deleted and is back: what was before says nothing about what the rule finds
// now. The instance is then as one paused at t, whose next result starts from Normal with no timer, no flap and nothing held back.
// The records tell the readers so at once, whatever Damping says: the dispatcher may have closed the alert at the deletion, or
// still hold it open. An instance that is Normal, and last told as such, has nothing to end and no record.
func Restart(prev InstanceState, t int64) (InstanceState, []Transition) {
	from, told := stateOr(prev.State), stateOr(prev.Notified)
	s := NewInstance()
	s.Since, s.LastEval = prev.Since, max(t, prev.LastEval)
	plain := prev.Flags == 0 && prev.NotifiedFlags == 0 && dataOr(prev.Data) == DataOK && dataOr(prev.NotifiedData) == DataOK
	if from == Normal && told == Normal && plain {
		return s, nil
	}
	s.State, s.Notified = Paused, Paused
	switch {
	case from != Paused:
		s.Since = t
		return s, []Transition{{T: t, From: from, To: Paused, Data: DataOK, History: true, Outbox: true}}
	case told != Paused:
		return s, []Transition{{T: t, From: told, To: Paused, Data: DataOK, Outbox: true}}
	}
	return s, nil
}

const missesToAct = 3

// ToldData is the data status as the records tell it.
func (s InstanceState) ToldData() DataStatus { return dataOr(s.Data) }

func stateOr(s State) State {
	if s == "" {
		return Normal
	}
	return s
}

func dataOr(d DataStatus) DataStatus {
	if d == "" {
		return DataOK
	}
	return d
}

func policyOf(p Policy) Policy {
	switch p {
	case PolicyIgnore, PolicyKeepLast, PolicyOK:
		return p
	}
	return PolicyAlert
}

func shift(at *int64, d int64) {
	if *at != 0 {
		*at += d
	}
}

// addFlap appends t to flaps in a new array, keeping the newest flapCap.
func addFlap(flaps []int64, t int64) []int64 {
	if len(flaps) >= flapCap {
		flaps = flaps[len(flaps)-flapCap+1:]
	}
	out := make([]int64, len(flaps), len(flaps)+1)
	copy(out, flaps)
	return append(out, t)
}

// flapCount is the number of state changes in (t − FlapWindowMs, t].
func flapCount(flaps []int64, t int64) int {
	n := 0
	for _, f := range flaps {
		if f > t-FlapWindowMs && f <= t {
			n++
		}
	}
	return n
}

// dataOf is the data status a result sets (T16-003).
func dataOf(r Result, rule CoreRule) DataStatus {
	switch r.Kind {
	case ResultValue, ResultPaused:
		return DataOK
	case ResultNoSeries:
		if rule.Kind == KindAbsence {
			return DataOK
		}
		return DataNoData
	}
	return DataError
}

// classify is §4.2: the outcome of a result, updating Errors and AbsentSince.
func classify(in TickInput, rule CoreRule, s *InstanceState) outcome {
	switch in.Result.Kind {
	case ResultPaused:
		s.Errors, s.AbsentSince = 0, 0
		return outPause
	case ResultValue:
		s.Errors = 0
		if rule.Kind == KindAbsence {
			s.AbsentSince = 0
			return outFalse
		}
		if holds(rule.Cond, in.Result) {
			return outTrue
		}
		return outFalse
	case ResultNoSeries:
		s.Errors = 0
		if rule.Kind == KindAbsence {
			if s.AbsentSince == 0 {
				s.AbsentSince = in.T
			}
			if in.T-s.AbsentSince >= rule.Cond.OverMs {
				return outTrue
			}
			return outFalse
		}
		switch policyOf(rule.NoData) {
		case PolicyIgnore:
			return outSkip
		case PolicyKeepLast:
			return outKeepLast
		case PolicyOK:
			return outFalse
		}
		return outNoData
	}
	// An error: absence must be observed continuously, so every policy restarts its interval.
	s.Errors = min(s.Errors+1, errorsToEnter)
	s.AbsentSince = 0
	switch policyOf(rule.Error) {
	case PolicyIgnore:
		return outSkip
	case PolicyKeepLast:
		return outKeepLast
	case PolicyOK:
		return outFalse
	}
	if s.Errors >= errorsToEnter {
		return outError
	}
	return outSkip
}

// holds is the condition on a value (product 07 Table 4.3). NaN anywhere is false; an unknown
// past, or a past of 0 in percent mode, is false.
func holds(c Condition, r Result) bool {
	v := r.Value
	if math.IsNaN(v) {
		return false
	}
	switch c.Type {
	case CondThreshold:
		switch c.Op {
		case OpAbove:
			return v > c.Value
		case OpBelow:
			return v < c.Value
		}
	case CondRange:
		switch c.Op {
		case OpInside:
			return c.Low <= v && v <= c.High
		case OpOutside:
			return v < c.Low || v > c.High
		}
	case CondChange:
		if r.Past == nil || math.IsNaN(*r.Past) {
			return false
		}
		past := *r.Past
		d := v - past
		if c.Op == OpDecrease {
			d = past - v
		} else if c.Op != OpIncrease {
			return false
		}
		if c.Percent {
			if past == 0 {
				return false
			}
			return d/math.Abs(past)*100 > c.By
		}
		return d > c.By
	case CondSloBurn:
		// The burn score (T16-041): above 1 exactly when some pair's windows both burn faster
		// than its factor.
		return v > 1
	}
	return false
}

// base is §4.3: the state a tick starts from.
func base(cur State, kind ResultKind, rule CoreRule) State {
	switch cur {
	case Paused:
		if kind != ResultPaused {
			return Normal
		}
	case Error:
		if kind == ResultValue || kind == ResultNoSeries {
			return Normal
		}
	case NoData:
		if kind == ResultValue || (kind == ResultNoSeries && policyOf(rule.NoData) != PolicyAlert) {
			return Normal
		}
	}
	return cur
}

// apply is §4.4: the next state from an outcome and a base state, updating the timers.
func apply(out outcome, b State, s *InstanceState, t int64, rule CoreRule) State {
	var to State
	switch out {
	case outNoData:
		to = NoData
	case outError:
		to = Error
	case outPause:
		to = Paused
	case outKeepLast:
		to = b
	case outTrue:
		to = applyTrue(b, s, t, rule)
	default:
		to = applyFalse(b, s, t, rule)
	}
	if to == b {
		return to
	}
	if b == Resolved {
		s.ResolvedAt = 0
	}
	switch to {
	case Resolved:
		s.ResolvedAt = t
		s.ActiveAt, s.FiredAt, s.KeepFiringSince = 0, 0, 0
	case NoData, Error, Paused:
		s.ActiveAt, s.FiredAt, s.ResolvedAt, s.KeepFiringSince = 0, 0, 0, 0
	}
	return to
}

func applyTrue(b State, s *InstanceState, t int64, rule CoreRule) State {
	switch b {
	case Pending:
		if t-s.ActiveAt >= rule.ForMs {
			s.FiredAt = t
			return Firing
		}
		return Pending
	case Firing:
		s.KeepFiringSince = 0
		if t-s.ActiveAt < rule.ForMs {
			s.FiredAt = 0
			return Pending
		}
		return Firing
	}
	// Normal, Resolved (and, defensively, any other base): a new activation.
	s.ActiveAt = t
	if rule.ForMs == 0 {
		s.FiredAt = t
		return Firing
	}
	return Pending
}

func applyFalse(b State, s *InstanceState, t int64, rule CoreRule) State {
	switch b {
	case Pending:
		s.ActiveAt = 0
		return Normal
	case Firing:
		if rule.KeepFiringMs > 0 {
			if s.KeepFiringSince == 0 {
				s.KeepFiringSince = t
			}
			if t-s.KeepFiringSince < rule.KeepFiringMs {
				return Firing
			}
		}
		return Resolved
	case Resolved:
		if t-s.ResolvedAt >= ResolvedHoldMs {
			return Normal
		}
		return Resolved
	}
	return Normal
}
