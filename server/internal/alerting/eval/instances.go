package eval

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"reflect"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
)

// One rule tick (plan #569 §4.4): the answer mapped to instances, alertcore.Step per instance, and
// the rows to write. It runs on a worker over a read-only view of the rule's instances; the pass
// takes the new instances only after the commit.

const (
	// lateAfter: a tick started more than this after its time is late (T16-037).
	lateAfter = 10 * time.Second
	// checkpointEvery: a steady instance is written at least this often (T11 §4.6).
	checkpointEvery = 5 * time.Minute
	// idleHold: an absent, fully idle instance is deleted after this long (alertcore.ResolvedHoldMs).
	idleHold = alertcore.ResolvedHoldMs * time.Millisecond
	// unseenHold: one whose alert ended unseen stays so much longer, to tell that it is fine when its data is back.
	unseenHold = alertcore.UnseenHoldMs * time.Millisecond
)

// The mark statuses.
const (
	statusOK     = "ok"
	statusError  = "error"
	statusNoData = "noData"
	// statusNoLines: a count of log lines found none, which is 0, and the rule doesn't tell of missing data.
	statusNoLines = "noLines"
)

// instKey identifies an instance in memory: the placeholder flag and the labels_hash. No series is
// ever matched to the placeholder.
type instKey struct {
	placeholder bool
	hash        [8]byte
}

// instance is one instance's state. It is immutable once in a rule's map: a tick builds new values.
type instance struct {
	st           alertcore.InstanceState
	series       map[string]string // the series labels (the identity; none for the placeholder)
	seriesJSON   []byte
	labels       map[string]string // the stored labels: series labels plus the rule's (the rule's win)
	labelsJSON   []byte
	labelsOf     int64     // the rule version labels was merged with; 0 = merge again (restored)
	historySince time.Time // the time of its last transitions row
	idleSince    time.Time // zero unless absent and idle
	force        bool      // upsert at the next tick (a delete that skipped it)
	// historyVersion is the rule version of its last History row or carry (0: none, or a row the
	// previous release wrote); carrySince the time of its last state change or carry, from which
	// the next interval carry is due (#666 §4.1).
	historyVersion int64
	carrySince     time.Time
}

// result is a worker's evaluation of one rule tick, for the pass to commit.
type result struct {
	j       *job
	started time.Time
	next    map[instKey]*instance // the rule's instances after the tick
	deletes map[[8]byte]instKey   // instances in the batch's deletes
	b       core.EvalBatch        // this rule tick's rows (Fencing set at commit)
	rows    int
	skip    bool // the tick could not read its rule's pause flag: nothing ran, nothing is written (#616)
	// notBefore: with skip, the rule was brought back at this time, which the evaluator's clock hasn't reached: no retry before it.
	notBefore time.Time
	hb        bool // a heartbeat tick (#645): its own fenced Write commits the heartbeat event
	// superseded: a newer tick replaced it while it was queued (#737, T16-037): nothing ran, nothing
	// is written. cancelled: its term ended while it ran; it is never written.
	superseded bool
	cancelled  bool
}

// settles reports whether a rule's instances after an unpaused tick settle its resumed pause
// spans (#616): none is Paused, and none awaits damping confirmation (its last notified state,
// flags and data are its current ones), so every instance's last outbox record reflects an
// evaluation after the pause.
func settles(insts map[instKey]*instance) bool {
	for _, in := range insts {
		st := in.st
		if stateOf(st.State) == alertcore.Paused || stateOf(st.Notified) != stateOf(st.State) || st.NotifiedFlags != st.Flags ||
			dataOf(st.NotifiedData) != st.ToldData() || st.NotifiedUnseen != st.ToldUnseen() {
			return false
		}
	}
	return true
}

func stateOf(s alertcore.State) alertcore.State {
	if s == "" {
		return alertcore.Normal
	}
	return s
}

func dataOf(d alertcore.DataStatus) alertcore.DataStatus {
	if d == "" {
		return alertcore.DataOK
	}
	return d
}

func hash8(h uint64) [8]byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], h)
	return b
}

// dbFlags maps the core flags to the DB bits: silenced 1, maintenance 2, flapping 3, stale 4.
// Bit 0 (acked) belongs to the API.
func dbFlags(f alertcore.Flags) int16 {
	var out int16
	if f&alertcore.FlagSilenced != 0 {
		out |= 1 << 1
	}
	if f&alertcore.FlagMaintenance != 0 {
		out |= 1 << 2
	}
	if f&alertcore.FlagFlapping != 0 {
		out |= 1 << 3
	}
	if f&alertcore.FlagStale != 0 {
		out |= 1 << 4
	}
	return out
}

// newInstance is an instance first seen at tick, with the given series labels (none for the
// placeholder) merged with the rule's.
func newInstance(r *Rule, series []keyhash.Label, tick time.Time) (*instance, error) {
	sl := make(map[string]string, len(series))
	for _, l := range series {
		sl[l.Name] = l.Value
	}
	sj, err := json.Marshal(sl)
	if err != nil {
		return nil, fmt.Errorf("eval: series labels: %w", err)
	}
	in := &instance{st: alertcore.NewInstance(), series: sl, seriesJSON: sj, historySince: tick}
	if err := in.merge(r); err != nil {
		return nil, err
	}
	return in, nil
}

// merge sets the stored labels to the series labels plus the rule's current labels (the rule's
// win). A known instance is merged again whenever the rule's version changes, so a label the
// version adds, changes or removes reaches its rows and events.
func (in *instance) merge(r *Rule) error {
	labels := make(map[string]string, len(in.series)+len(r.Spec.Labels))
	maps.Copy(labels, in.series)
	maps.Copy(labels, r.Spec.Labels)
	b, err := json.Marshal(labels)
	if err != nil {
		return fmt.Errorf("eval: labels: %w", err)
	}
	in.labels, in.labelsJSON, in.labelsOf = labels, b, r.Version
	return nil
}

// restore reads an instance row back (load and reload): its LastEval is at least lastDone, because
// every committed tick steps every known instance.
func restore(row core.InstanceRow, lastDone time.Time) (instKey, *instance, error) {
	var st alertcore.InstanceState
	if err := json.Unmarshal(row.EvalState, &st); err != nil {
		return instKey{}, nil, fmt.Errorf("eval: instance state: %w", err)
	}
	var labels, series map[string]string
	if err := json.Unmarshal(row.Labels, &labels); err != nil {
		return instKey{}, nil, fmt.Errorf("eval: instance labels: %w", err)
	}
	if len(row.SeriesLabels) == 0 {
		row.SeriesLabels = []byte("{}")
	}
	if err := json.Unmarshal(row.SeriesLabels, &series); err != nil {
		return instKey{}, nil, fmt.Errorf("eval: instance series labels: %w", err)
	}
	if !lastDone.IsZero() {
		st.LastEval = max(st.LastEval, lastDone.UnixMilli())
	}
	in := &instance{st: st, series: series, seriesJSON: row.SeriesLabels, labels: labels, labelsJSON: row.Labels,
		historySince: row.HistorySince, historyVersion: row.HistoryVersion}
	if row.IdleSince != nil {
		in.idleSince = *row.IdleSince
	}
	if row.CarrySince != nil {
		in.carrySince = *row.CarrySince
	}
	return instKey{placeholder: row.Placeholder, hash: row.LabelsHash}, in, nil
}

// sameExceptLastEval reports whether two states differ only in LastEval.
func sameExceptLastEval(a, b alertcore.InstanceState) bool {
	a.LastEval, b.LastEval = 0, 0
	fa, fb := a.Flaps, b.Flaps
	a.Flaps, b.Flaps = nil, nil
	return reflect.DeepEqual(a, b) && slicesEqual(fa, fb)
}

func slicesEqual(a, b []int64) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// checkpoint reports whether tick is the instance's checkpoint tick: (tickIndex + hash mod k)
// mod k = 0, with k = ⌈5 min / interval⌉, so steady instances are written once in every k ticks,
// spread over them.
func checkpoint(r *Rule, tick time.Time, h [8]byte) bool {
	k := int64((checkpointEvery + r.Interval - 1) / r.Interval)
	if k <= 1 {
		return true
	}
	idx := (tick.UnixMilli() - r.Offset.Milliseconds()) / r.Interval.Milliseconds()
	return (uint64(idx)+binary.BigEndian.Uint64(h[:])%uint64(k))%uint64(k) == 0 //nolint:gosec // idx > 0
}

func msTime(ms int64) *time.Time {
	if ms == 0 {
		return nil
	}
	t := time.UnixMilli(ms).UTC()
	return &t
}

// input is one instance's input to a tick.
type input struct {
	k      instKey
	in     *instance
	res    alertcore.Result
	isNew  bool
	absent bool // absent from a non-empty answer (the placeholder is absent from every one)
}

// evalTick evaluates one rule tick from its answer (plan #569 §4.4 steps 2–7).
func (e *Evaluator) evalTick(j *job, ans Answer, qerr error, paused bool, started time.Time, dur time.Duration) (*result, error) {
	r, tick := j.rule, j.tick
	out := &result{j: j, started: started}
	insts := j.insts
	if j.fresh {
		var err error
		if insts, err = out.restart(insts, tick); err != nil {
			return nil, err
		}
	}
	status := statusOK
	var inputs []input
	known := len(insts) > 0
	rule := r.Core
	rule.Counts = ans.Counts
	past := make(map[instKey]*float64, len(ans.PastOnly)) // the older values of the series that have none now
	for _, s := range ans.PastOnly {
		past[instKey{hash: hash8(keyhash.Labels(s.Labels))}] = s.Past
	}
	switch {
	case paused:
		for k, in := range insts {
			inputs = append(inputs, input{k: k, in: in, res: alertcore.Result{Kind: alertcore.ResultPaused}})
		}
	case qerr != nil || len(ans.Series) == 0:
		kind := alertcore.ResultNoSeries
		status = statusNoData
		if qerr != nil {
			kind, status = alertcore.ResultError, statusError
		} else if ans.Counts && !r.Core.NoDataAlert {
			status = statusNoLines
		}
		for k, in := range insts {
			inputs = append(inputs, input{k: k, in: in, res: alertcore.Result{Kind: kind, Past: past[k]}})
		}
		if !known {
			in, err := newInstance(r, nil, tick)
			if err != nil {
				return nil, err
			}
			inputs = append(inputs, input{k: instKey{placeholder: true, hash: keyhash.Placeholder(r.ID)}, in: in, res: alertcore.Result{Kind: kind}, isNew: true})
		}
	default:
		seen := make(map[instKey]bool, len(ans.Series))
		for _, s := range ans.Series {
			k := instKey{hash: hash8(keyhash.Labels(s.Labels))}
			if seen[k] {
				continue // the same series twice in one answer: the first counts
			}
			seen[k] = true
			in, ok := insts[k]
			if !ok {
				var err error
				if in, err = newInstance(r, s.Labels, tick); err != nil {
					return nil, err
				}
			}
			inputs = append(inputs, input{k: k, in: in, res: alertcore.Result{Kind: alertcore.ResultValue, Value: s.Value, Past: s.Past}, isNew: !ok})
		}
		for k, in := range insts {
			if seen[k] {
				continue
			}
			res := alertcore.Result{Kind: alertcore.ResultNoSeries, Past: past[k]}
			if k.placeholder {
				res = alertcore.Result{Kind: alertcore.ResultValue, Value: math.NaN()}
			}
			inputs = append(inputs, input{k: k, in: in, res: res, absent: true})
		}
	}
	out.next = make(map[instKey]*instance, len(inputs))
	tms := tick.UnixMilli()
	for _, x := range inputs {
		if err := e.stepInstance(out, rule, x, tms); err != nil {
			return nil, err
		}
	}
	out.b.Marks = []core.EvalMark{{Rule: r.ID, At: tick, Status: status, Settle: !paused && settles(out.next)}}
	out.b.Stats = []core.EvalStat{{Rule: r.ID, Hour: tick.UTC().Truncate(time.Hour), Err: qerr != nil,
		Late: started.Sub(tick) > lateAfter || j.missed != nil, Missed: j.missed, DurMs: dur.Milliseconds()}}
	out.rows = len(out.b.Upserts) + len(out.b.Deletes) + len(out.b.Transitions) + len(out.b.Carries) + len(out.b.Events)
	return out, nil
}

// stepInstance steps one instance by rule, the rule's core with what the answer says of it, and adds its rows to out (steps 3–6).
func (e *Evaluator) stepInstance(out *result, rule alertcore.CoreRule, x input, tms int64) error {
	r, j := out.j.rule, out.j
	tick := j.tick
	prev := x.in.st
	st, recs := alertcore.Step(prev, alertcore.TickInput{T: tms, Result: x.res}, rule)
	ni := *x.in
	ni.st, ni.force = st, false
	relabelled := false
	if ni.labelsOf != r.Version {
		if err := ni.merge(r); err != nil {
			return err
		}
		relabelled = !bytes.Equal(ni.labelsJSON, x.in.labelsJSON)
	}
	var value *float64
	if res := prev.Read(x.res, rule); res.Kind == alertcore.ResultValue {
		v := res.Value
		value = finite(&v)
	}
	first := len(out.b.Transitions)
	if err := out.record(x.k, &ni, prev.Flags, st.ActiveAt, recs, tick, value); err != nil {
		return err
	}
	// Retention (step 6): absent and fully idle for 15 min, or 7 days after an end that nobody saw, is deleted; any other outcome clears
	// idle_since.
	idle := x.absent && st.State == alertcore.Normal && st.Flags == 0 && st.Data != alertcore.DataError && st.AbsentSince == 0 &&
		st.Errors == 0 && st.Notified == st.State && st.NotifiedFlags == st.Flags && st.NotifiedData == st.ToldData() &&
		st.NotifiedUnseen == st.ToldUnseen() &&
		(!r.Core.NoDataAlert || st.Missed == 0) // else it is on its way to NoData
	ni.idleSince = time.Time{}
	if idle {
		ni.idleSince = x.in.idleSince
		if ni.idleSince.IsZero() {
			ni.idleSince = tick
		}
	}
	out.next[x.k] = &ni
	hold := idleHold
	if st.Unseen == alertcore.Firing {
		hold = unseenHold
	}
	if idle && len(recs) == 0 && !x.isNew && tick.Sub(ni.idleSince) >= hold {
		if out.deletes == nil {
			out.deletes = map[[8]byte]instKey{}
		}
		out.deletes[x.k.hash] = x.k
		out.b.Deletes = append(out.b.Deletes, core.InstanceKey{Rule: r.ID, LabelsHash: x.k.hash})
		return nil
	}
	// The tick's timers on its History rows: state_since, fired_at and resolved_at as the upsert
	// writes them (#666 §4.1).
	since := ni.historySince
	if st.Since != 0 {
		since = time.UnixMilli(st.Since).UTC()
	}
	for i := first; i < len(out.b.Transitions); i++ {
		tr := &out.b.Transitions[i]
		s := since
		tr.StateSince, tr.FiredAt, tr.ResolvedAt = &s, msTime(st.FiredAt), msTime(st.ResolvedAt)
	}
	// A carry (#666 §4.1): a live instance's snapshot at the first tick of a rule version without
	// a History row of it (rule), or at its checkpoint tick 24 h or more after its last state
	// change or carry and at any tick from 24 h + 5 min (interval). No transition and no event go
	// with it.
	carried := false
	if stateOf(st.State) != alertcore.Normal {
		reason := ""
		switch {
		case ni.historyVersion != r.Version && len(out.b.Transitions) == first:
			reason = core.CarryRule
		case tick.Sub(ni.carrySince) >= core.CarryAfter &&
			(checkpoint(r, tick, x.k.hash) || tick.Sub(ni.carrySince) >= core.CarryAfter+checkpointEvery):
			// At its checkpoint tick (spread), or at any tick once a checkpoint spread overdue
			// (its checkpoint ticks were missed; #666 review r1 #2).
			reason = core.CarryInterval
		}
		if reason != "" {
			out.b.Carries = append(out.b.Carries, core.CarryRow{At: tick, ID: carryID(r.Org, r.ID, x.k.hash, tms), Rule: r.ID, RuleVersion: r.Version,
				LabelsHash: x.k.hash, Reason: reason, State: string(stateOf(st.State)), StateSince: since, Flags: dbFlags(st.Flags),
				DataStatus: string(dataOf(st.Data)), ActiveAt: msTime(st.ActiveAt), FiredAt: msTime(st.FiredAt), ResolvedAt: msTime(st.ResolvedAt),
				Severity: string(r.Core.Severity), Labels: ni.labelsJSON, Binding: r.Binding})
			ni.carrySince, ni.historyVersion, carried = tick, r.Version, true
		}
	}
	// Upsert (step 5): a record, a carry, a state change other than LastEval, a new or forced row,
	// labels changed by a new rule version, a moved idle_since, or the checkpoint tick.
	if x.isNew || x.in.force || relabelled || carried || len(recs) > 0 || !sameExceptLastEval(prev, st) || !ni.idleSince.Equal(x.in.idleSince) ||
		checkpoint(r, tick, x.k.hash) {
		es, err := json.Marshal(st)
		if err != nil {
			return fmt.Errorf("eval: instance state: %w", err)
		}
		flaps := make([]time.Time, len(st.Flaps))
		for i, f := range st.Flaps {
			flaps[i] = time.UnixMilli(f).UTC()
		}
		row := core.InstanceRow{Rule: r.ID, LabelsHash: x.k.hash, Placeholder: x.k.placeholder, Labels: ni.labelsJSON, SeriesLabels: ni.seriesJSON, State: string(st.State),
			StateSince: since, ActiveAt: msTime(st.ActiveAt), LastEvalAt: msTime(st.LastEval), LastValue: value, FiredAt: msTime(st.FiredAt),
			ResolvedAt: msTime(st.ResolvedAt), Flags: dbFlags(st.Flags), FlapRing: flaps, EvalState: es, HistorySince: ni.historySince,
			HistoryVersion: ni.historyVersion}
		if !ni.idleSince.IsZero() {
			at := ni.idleSince
			row.IdleSince = &at
		}
		if !ni.carrySince.IsZero() {
			at := ni.carrySince
			row.CarrySince = &at
		}
		out.b.Upserts = append(out.b.Upserts, row)
	}
	return nil
}

// record adds the rows of an instance's records at the time at: the transitions and the events.
func (out *result) record(k instKey, ni *instance, before alertcore.Flags, activeAt int64, recs []alertcore.Transition, at time.Time, value *float64) error {
	r, tms := out.j.rule, at.UnixMilli()
	for _, rec := range recs {
		if rec.History {
			kind := "state"
			if rec.From == rec.To {
				kind = "flag"
			}
			from := string(rec.From)
			var threshold *float64
			if r.Core.Cond.Type == alertcore.CondThreshold {
				th := r.Core.Cond.Value
				threshold = &th
			}
			out.b.Transitions = append(out.b.Transitions, core.TransitionRow{At: at, ID: transitionID(r.Org, r.ID, k.hash, rec.From, rec.To, tms),
				Rule: r.ID, RuleVersion: r.Version, LabelsHash: k.hash, Kind: kind, From: &from, To: string(rec.To), FromSince: ni.historySince,
				FlagsBefore: dbFlags(before), FlagsAfter: dbFlags(rec.Flags), ActiveAt: msTime(activeAt), Value: value, Threshold: threshold,
				Severity: string(r.Core.Severity), Binding: r.Binding, Labels: ni.labelsJSON, DataStatus: string(rec.Data)})
			ni.historySince, ni.historyVersion = at, r.Version
			if rec.From != rec.To {
				ni.carrySince = at
			}
		}
		if rec.Outbox {
			kind := "transition"
			if rec.From == rec.To {
				kind = "flag"
			}
			body, err := marshalBody(r, k.placeholder, ni.labels, rec, at, value)
			if err != nil {
				return fmt.Errorf("eval: event body: %w", err)
			}
			out.b.Events = append(out.b.Events, core.EventRow{Rule: r.ID, LabelsHash: k.hash, Kind: kind,
				IdemKey: idemKey(r.Org, r.ID, k.hash, rec.From, rec.To, tms), Body: body})
		}
	}
	return nil
}

// restart ends every instance of a rule that was brought back, a millisecond before the tick, and returns the instances
// that the tick starts from.
func (out *result) restart(insts map[instKey]*instance, tick time.Time) (map[instKey]*instance, error) {
	at := tick.Add(-time.Millisecond)
	next := make(map[instKey]*instance, len(insts))
	for k, in := range insts {
		ni := *in
		var recs []alertcore.Transition
		ni.st, recs = alertcore.Restart(in.st, at.UnixMilli())
		ni.force, ni.idleSince = true, time.Time{}
		first := len(out.b.Transitions)
		if err := out.record(k, &ni, in.st.Flags, 0, recs, at, nil); err != nil {
			return nil, err
		}
		for i := first; i < len(out.b.Transitions); i++ {
			since := at
			out.b.Transitions[i].StateSince = &since
		}
		next[k] = &ni
	}
	return next, nil
}

// applyDeleted takes a committed result's instances: the deleted ones leave the map; one a delete
// skipped (acked meanwhile) stays, idle since this tick, and is written at its next tick.
func (res *result) applyDeleted(rule uuid.UUID, deleted map[core.InstanceKey]bool) map[instKey]*instance {
	for h, k := range res.deletes {
		if deleted[core.InstanceKey{Rule: rule, LabelsHash: h}] {
			delete(res.next, k)
			continue
		}
		if in, ok := res.next[k]; ok {
			ni := *in
			ni.idleSince, ni.force = res.j.tick, true
			res.next[k] = &ni
		}
	}
	return res.next
}
