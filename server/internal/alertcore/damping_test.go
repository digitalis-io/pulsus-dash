package alertcore

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
)

// histKey is a record without its History and Outbox bits.
type histKey struct {
	T        int64
	From, To State
	Flags    Flags
	Data     DataStatus
}

func historyOf(recs []Transition) []histKey {
	var out []histKey
	for _, r := range recs {
		if r.History {
			out = append(out, histKey{r.T, r.From, r.To, r.Flags, r.Data})
		}
	}
	return out
}

// TestFlappingDampingProperty checks damping against the undamped run on generated 1–3 minute
// runs (prop:flapping-damping; T16-004).
func TestFlappingDampingProperty(t *testing.T) {
	rng := rand.New(rand.NewPCG(567, 3)) //nolint:gosec // seeded, reproducible test series
	const start = int64(1_767_225_600_000)
	const minute = int64(60_000)
	flapped := 0
	for s := range 2000 {
		cond := seriesOf(rng, 120, 3)
		silenced := seriesOf(rng, 120, 40)
		f, err := checkDamping(cond, silenced, start, minute)
		if err != nil {
			t.Fatalf("series %d: %v", s, err)
		}
		if f {
			flapped++
		}
	}
	if flapped == 0 {
		t.Fatal("no generated series flapped")
	}
}

// checkDamping runs one series with and without damping and reports whether it flapped.
func checkDamping(cond, silenced []bool, start, step int64) (bool, error) {
	base := CoreRule{Kind: KindThreshold, Cond: Condition{Type: CondThreshold, Op: OpAbove, Value: 0.5},
		IntervalMs: step, Severity: SEV1, NoData: PolicyAlert, Error: PolicyAlert}
	damped := base
	damped.Damping = true
	plain, damp := NewInstance(), NewInstance()
	var plainAll, dampAll []Transition
	var changes []int64 // state-change times, from the undamped records
	lastOutboxTo := Normal
	flapped := false
	for k := range cond {
		t := start + int64(k)*step
		v := 0.0
		if cond[k] {
			v = 1
		}
		in := TickInput{T: t, Result: Result{Kind: ResultValue, Value: v}, Silenced: silenced[k]}
		prevPlain, prevDamp := plain, damp
		var pr, dr []Transition
		plain, pr = Step(plain, in, base)
		damp, dr = Step(damp, in, damped)
		plainAll, dampAll = append(plainAll, pr...), append(dampAll, dr...)
		fail := func(format string, a ...any) (bool, error) {
			return false, fmt.Errorf("tick %d: %s\nundamped:%s\ndamped:%s", k, fmt.Sprintf(format, a...),
				fmtTransitions(pr), fmtTransitions(dr))
		}

		// Flags never depend on damping; flapping ⇔ ≥ 6 state changes in (t − 60m, t].
		if plain.Flags != damp.Flags || plain.State != damp.State {
			return fail("damping changed the state or flags")
		}
		if plain.State != prevPlain.State {
			changes = append(changes, t)
		}
		n := 0
		for _, c := range changes {
			if c > t-FlapWindowMs {
				n++
			}
		}
		flapped = flapped || n >= FlapThreshold
		if (plain.Flags&FlagFlapping != 0) != (n >= FlapThreshold) {
			return fail("flapping flag %t with %d changes in the window", plain.Flags&FlagFlapping != 0, n)
		}

		// Every history record is on a tick with a state or marks change.
		stateChanged := damp.State != prevDamp.State
		marksChanged := damp.Flags != prevDamp.Flags || damp.Data != prevDamp.Data
		if len(historyOf(dr)) > 0 && !stateChanged && !marksChanged {
			return fail("history record without a change")
		}

		// §4.5 damp, recomputed from the previous state.
		held := prevDamp.Notified != prevDamp.State || prevDamp.NotifiedFlags != prevDamp.Flags ||
			prevDamp.NotifiedData != prevDamp.Data
		isDamp := damp.Flags&FlagFlapping != 0 || held
		if !isDamp {
			if !slices.Equal(pr, dr) {
				return fail("records differ on a tick without damping")
			}
		} else {
			flapBegins := damp.Flags&FlagFlapping != 0 && prevDamp.Flags&FlagFlapping == 0
			for _, r := range dr {
				if !r.Outbox {
					continue
				}
				if stateChanged {
					return fail("outbox record on a damped tick whose state changed")
				}
				if flapBegins {
					return fail("outbox record on the tick flapping begins")
				}
			}
		}

		// Outbox records chain from Normal.
		for _, r := range dr {
			if r.Outbox {
				if r.From != lastOutboxTo {
					return fail("outbox record from %s, the last outbox record was to %s", r.From, lastOutboxTo)
				}
				lastOutboxTo = r.To
			}
		}
	}
	if len(plainAll) == 0 {
		return false, fmt.Errorf("no records for a series with true ticks")
	}
	if !slices.Equal(historyOf(plainAll), historyOf(dampAll)) {
		return false, fmt.Errorf("history differs:\nundamped:%s\ndamped:%s", fmtTransitions(plainAll), fmtTransitions(dampAll))
	}
	return flapped, nil
}
