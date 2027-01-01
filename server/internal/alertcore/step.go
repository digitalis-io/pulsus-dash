package alertcore

import "math"

// Timing constants of T16-002 and T16-004.
const (
	ResolvedHoldMs = 15 * 60 * 1000 // T16-002: Resolved is held this long before Normal
	FlapWindowMs   = 60 * 60 * 1000 // T16-004: the flapping window (t − FlapWindowMs, t]
	FlapThreshold  = 6              // T16-004: state changes in the window that set flapping
	flapCap        = 16             // T16 §4.3 RingBuf<Ts, 16>
	errorsToEnter  = 2              // T16-003: consecutive failures before Error under alert
	missesToAct    = 3              // T16-003: consecutive ticks without data before it counts
	GoneHoldMs     = 60 * 60 * 1000 // T16-003: a firing alert is held this long without data
	// UnseenHoldMs is how long an alert that ended here unseen is remembered, so that its page outside is used again, or closed,
	// when its data is back (T16-003).
	UnseenHoldMs = 7 * 24 * 60 * 60 * 1000
)

// outcome is what one tick's result means for the lifecycle (plan #567 §4.2).
type outcome uint8

const (
	outTrue     outcome = iota // the condition holds
	outFalse                   // the condition does not hold (also error policy ok)
	outSkip                    // not evaluated: error policy ignore, or the first error under alert
	outKeepLast                // evaluated, the state is kept, stale is set
	outMissing                 // no data: what it does depends on the state and on how long (applyMissing)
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
	// A state of an earlier release says nothing of it.
	if s.Unseen == "" && (s.State == Firing || s.State == NoData) {
		s.Unseen = s.State
	}
	in.Result = s.Read(in.Result, rule)
	from, fromFlags, fromData, fromUnseen := s.State, s.Flags, s.ToldData(), s.ToldUnseen()
	notified, notifiedFlags, notifiedData, notifiedUnseen := s.Notified, s.NotifiedFlags, s.NotifiedData, s.NotifiedUnseen

	out := classify(in, rule, &s)
	data := dataOf(in.Result, rule)
	b := base(from, out, in.Result.Kind, rule, &s)
	to := b
	switch {
	case out == outSkip && b != from:
		// A resume always leaves Paused, even when its first result is skipped (an error under ignore, a first error under alert):
		// the instance is no longer paused, and the record tells the dispatcher so (#616). So does a NoData of a rule that no
		// longer tells of it.
	case out == outSkip:
		// Only the lifecycle timers freeze; flags and the data status still update.
		d := in.T - prev.LastEval
		shift(&s.ActiveAt, d)
		shift(&s.KeepFiringSince, d)
		shift(&s.ResolvedAt, d)
		shift(&s.OpenSince, d)
	default:
		to = apply(out, b, &s, in.T, rule)
	}
	if to == Firing && s.FiredAt == 0 {
		s.FiredAt = in.T
	}
	seen(from, to, out, in.Result.Kind, &s)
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
	data = s.ToldData()
	unseen := s.ToldUnseen()

	// Records (§4.5).
	stateChanged := to != from
	marksChanged := flags != fromFlags || data != fromData
	held := notified != from || notifiedFlags != fromFlags || notifiedData != fromData || notifiedUnseen != fromUnseen
	damp := held || rule.Damping && flags&FlagFlapping != 0
	agree := out != outSkip && !stateChanged
	rec := Transition{T: in.T, From: from, To: to, Flags: flags, Data: data, Unseen: unseen}
	tell := func() {
		switch {
		case to != Paused:
			s.ToldOpen = ""
		case s.Notified != Paused:
			s.ToldOpen = s.Notified
		}
		s.Notified, s.NotifiedFlags, s.NotifiedData, s.NotifiedUnseen = to, flags, data, unseen
	}
	var recs []Transition
	switch {
	case !damp:
		// That an alert which ended unseen is fine after all is told, and is no line of the history.
		if rec.History, rec.Outbox = stateChanged || marksChanged, true; rec.History || unseen != fromUnseen {
			recs = append(recs, rec)
		}
		tell()
	default:
		if rec.History = true; stateChanged || marksChanged {
			recs = append(recs, rec)
		}
		if agree && (notified != to || notifiedFlags != flags || notifiedData != data || notifiedUnseen != unseen) {
			rec.From, rec.History, rec.Outbox = notified, false, true
			recs = append(recs, rec)
			tell()
		}
	}
	return s, recs
}

// Read is a tick's result as the instance takes it. For an alert that fired and wasn't seen fine since, a count of log lines without a sample is 0,
// and so is an older value that is missing, unless the rule tells of missing data (T27-002); and any other value that says nothing of the condition is no
// more than no data. For any other instance it is r.
func (s InstanceState) Read(r Result, rule CoreRule) Result {
	if s.Unseen != Firing && stateOr(s.State) != Firing || rule.Kind == KindAbsence {
		return r
	}
	if rule.Counts && !rule.NoDataAlert && rule.Kind == KindThreshold {
		if r.Kind == ResultNoSeries {
			r.Kind, r.Value = ResultValue, 0
		}
		if r.Kind == ResultValue && r.Past == nil {
			r.Past = new(float64)
		}
	}
	if r.Kind == ResultValue && unknown(rule.Cond, r) {
		return Result{Kind: ResultNoSeries}
	}
	return r
}

// Restart ends an instance at t because its rule was deleted and is back: what was before says nothing about what the rule finds
// now. The instance is then as one paused at t, whose next result starts from Normal with no timer, no flap and nothing held back. Only that
// an alert fired and wasn't seen fine since stays: the next value tells.
// The records tell the readers so at once, whatever Damping says: the dispatcher may have closed the alert at the deletion, or
// still hold it open. An instance that is Normal, and last told as such, has nothing to end and no record.
func Restart(prev InstanceState, t int64) (InstanceState, []Transition) {
	from, told := stateOr(prev.State), stateOr(prev.Notified)
	s := NewInstance()
	s.Since, s.LastEval, s.Unseen = prev.Since, max(t, prev.LastEval), prev.Unseen
	if s.Unseen == NoData && (from == Paused && prev.Held == Error || from == Error && heldAs(from, &prev) == Error) {
		s.Unseen = "" // the Error was told last, and ends like any other
	}
	if s.Unseen == "" && (from == Firing || from == NoData) {
		s.Unseen = from
	}
	plain := prev.Flags == 0 && prev.NotifiedFlags == 0 && prev.ToldData() == DataOK && dataOr(prev.NotifiedData) == DataOK
	if from == Normal && told == Normal && plain {
		s.NotifiedUnseen = prev.NotifiedUnseen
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

// toldOpen is the state told last, and before a pause that was told.
func toldOpen(s *InstanceState) State {
	if s.Notified == Paused {
		return s.ToldOpen
	}
	return s.Notified
}

// heldAs is the state that a pause of an instance in state b holds: an Error of which nobody was told is still the NoData before it.
func heldAs(b State, s *InstanceState) State {
	if b == Error && s.Unseen == NoData && toldOpen(s) != Error {
		return NoData
	}
	return b
}

// ToldData is the data status as the records tell it: missing data is told of only as the state
// NoData. Until then, and always when the rule doesn't tell of it, it is a fact of the instance
// alone (Data), which lists and pages show.
func (s InstanceState) ToldData() DataStatus {
	d := dataOr(s.Data)
	if d == DataNoData && s.State != NoData {
		return DataOK
	}
	return d
}

// ToldUnseen is Unseen as the records tell it: of an alert that is over, in Normal, Pending or Resolved. One that is open tells it by its
// state, and a pause says nothing.
func (s InstanceState) ToldUnseen() State {
	switch stateOr(s.State) {
	case Normal, Pending, Resolved:
		return s.Unseen
	}
	return ""
}

// seen updates Unseen after a tick that led from from to to. Only a value tells that an alert is fine, or a failed query of one that is
// open under the error policy OK.
func seen(from, to State, out outcome, kind ResultKind, s *InstanceState) {
	if to != Paused {
		s.Held = ""
	}
	switch to {
	case Firing:
		s.Unseen, s.OpenSince = Firing, 0
		return
	case NoData:
		if s.Unseen != Firing {
			s.Unseen = NoData
		}
		return
	case Error, Paused:
		return
	}
	s.OpenSince = 0
	open := from != Normal && from != Pending && from != Resolved
	if kind == ResultValue && (out == outFalse || s.Unseen == NoData) || kind == ResultError && out == outFalse && open {
		s.Unseen = ""
	}
}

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

// classify is §4.2: the outcome of a result, updating Errors, AbsentSince and the run without data, which a value ends, and the
// second failed query in a row. A single one is left out of it, with its time.
func classify(in TickInput, rule CoreRule, s *InstanceState) outcome {
	switch {
	case in.Result.Kind == ResultNoSeries:
	case in.Result.Kind != ResultValue && in.Result.Kind != ResultPaused && s.Errors == 0:
		shift(&s.NoDataSince, in.T-s.LastEval)
	default:
		s.NoDataSince, s.Missed = 0, 0
	}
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
		if holds(rule.Cond, in.Result) || s.Unseen == Firing && fromNothing(rule.Cond, in.Result) {
			return outTrue
		}
		return outFalse
	case ResultNoSeries:
		s.Errors = 0
		if rule.Kind == KindAbsence {
			if s.AbsentSince == 0 {
				s.AbsentSince = in.T
			}
			// What is absent still doesn't end an alert that is open, however short it was looked for since a failed query or a pause.
			if in.T-s.AbsentSince >= rule.Cond.OverMs || s.State == Firing || s.OpenSince != 0 {
				return outTrue
			}
			return outFalse
		}
		if s.Missed == 0 {
			s.NoDataSince = in.T
		}
		s.Missed = min(s.Missed+1, missesToAct)
		return outMissing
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

// moved is how far a value moved from a known older one in the direction that the condition looks for.
func moved(c Condition, v, past float64) float64 {
	if c.Op == OpDecrease {
		return past - v
	}
	return v - past
}

// unknown is whether a value says nothing of the condition: NaN, or a change from an older value that isn't known, or whose size isn't (Inf since
// Inf, or by percent from ±Inf in the direction that is looked for). holds is false for all of them.
func unknown(c Condition, r Result) bool {
	if math.IsNaN(r.Value) {
		return true
	}
	if c.Type != CondChange {
		return false
	}
	if r.Past == nil || math.IsNaN(*r.Past) {
		return true
	}
	d := moved(c, r.Value, *r.Past)
	return math.IsNaN(d) || c.Percent && math.IsInf(*r.Past, 0) && d > 0
}

// fromNothing is a change by percent from 0 in the direction that is looked for. holds is false, since it has no percentage, and so no alert
// begins with it; but it is more than any, so an alert that fired goes on.
func fromNothing(c Condition, r Result) bool {
	return c.Type == CondChange && c.Percent && r.Past != nil && *r.Past == 0 && moved(c, r.Value, 0) > 0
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

// base is §4.3: the state a tick starts from. What was open before a pause goes on after it as if there had been none. An alert that fired
// and went into Error, NoData or a pause is Firing again when the condition holds: it is the same alert, without a new `for`. Without data
// after an Error it stays in it, as it would in Firing, until it is NoData if the rule tells of that; an Error that no alert was open before is over when the query works.
func base(cur State, out outcome, kind ResultKind, rule CoreRule, s *InstanceState) State {
	if cur == Paused && out != outPause {
		cur = stateOr(s.Held)
	}
	switch {
	case cur == Error && kind == ResultNoSeries && s.Unseen == NoData && rule.NoDataAlert:
		cur = NoData
	case cur == Error && kind == ResultNoSeries && s.OpenSince == 0 && (s.Unseen != Firing || !rule.NoDataAlert):
		// The rule no longer tells of missing data: only the Error was open, if it was told, and the query works.
		if cur = Normal; s.Unseen == NoData && toldOpen(s) == Error {
			s.Unseen = ""
		}
	}
	switch {
	case cur == s.State && cur != Error && cur != NoData, cur == Normal:
		return cur
	case s.OpenSince != 0 && (out == outTrue || cur == Firing && kind != ResultValue):
		reopen(s)
		return Firing
	case kind == ResultValue, cur == NoData && !rule.NoDataAlert:
		return Normal
	}
	return cur
}

// reopen gives an alert that goes on as Firing its clock of before.
func reopen(s *InstanceState) { s.ActiveAt, s.OpenSince = s.OpenSince, 0 }

// apply is §4.4: the next state from an outcome and a base state, updating the timers.
func apply(out outcome, b State, s *InstanceState, t int64, rule CoreRule) State {
	var to State
	switch out {
	case outMissing:
		to = applyMissing(b, s, t, rule)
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
	case Normal:
		if b == Firing {
			s.ActiveAt, s.FiredAt, s.KeepFiringSince = 0, 0, 0
		}
	case Resolved:
		s.ResolvedAt = t
		s.ActiveAt, s.FiredAt, s.KeepFiringSince = 0, 0, 0
	case NoData, Error, Paused:
		if b == Firing {
			s.OpenSince = s.ActiveAt
		}
		if to == Paused && (b == Firing || b == NoData || b == Error) {
			s.Held = heldAs(b, s)
		}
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

// applyMissing is a tick without data (T16-003). One missed tick, or two, change nothing: the
// clocks of `for` and keep-firing run on, and the next value decides. Once the data has been gone
// for the rule's `for`, and for missesToAct ticks at least, the rule says so as NoData, if it tells of
// missing data, and a Pending alert is given up. A Firing one of a rule that doesn't tell is held
// for GoneHoldMs (longer with a longer `for`), since missing data is no sign that the trouble is
// over, and then ends unseen, so that a series that is gone for good doesn't fire for ever. One that went into Error is held just so.
func applyMissing(b State, s *InstanceState, t int64, rule CoreRule) State {
	gone := func(ms int64) bool { return s.Missed >= missesToAct && t-s.NoDataSince >= ms }
	if rule.NoDataAlert && (b == NoData || gone(rule.ForMs)) {
		return NoData
	}
	switch b {
	case Pending:
		if !gone(rule.ForMs) {
			return Pending
		}
	case Firing, Error:
		if rule.NoDataAlert || !gone(max(GoneHoldMs, rule.ForMs)) {
			return b
		}
		return Normal
	}
	return applyFalse(b, s, t, rule)
}
