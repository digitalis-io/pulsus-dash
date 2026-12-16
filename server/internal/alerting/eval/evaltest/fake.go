// Package evaltest holds a scripted QuerySource for the evaluator's tests and benches (#569,
// #591's chaos and capacity runs).
package evaltest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
)

type callKey struct {
	rule uuid.UUID
	at   int64
}

// FakeSource answers with Fn (nil: no series) after Delay, which honours the context; a call whose
// context has already ended answers nothing. Hang decides per call whether it hangs: until its
// context ends, or, with ignoreCtx, until Release. It counts calls per (rule, at) and the calls in
// flight, and logs every call (CallLog).
type FakeSource struct {
	Fn    func(*eval.Rule, time.Time) (eval.Answer, error)
	Delay time.Duration
	Hang  func(*eval.Rule) (hang, ignoreCtx bool)

	mu       sync.Mutex
	calls    map[callKey]int
	perRule  map[uuid.UUID]int
	live     int
	maxLive  int
	liveRule map[uuid.UUID]int
	maxRule  map[uuid.UUID]int
	released chan struct{}
	once     sync.Once
	log      []Call
}

func (f *FakeSource) init() {
	if f.calls == nil {
		f.calls, f.perRule = map[callKey]int{}, map[uuid.UUID]int{}
		f.liveRule, f.maxRule = map[uuid.UUID]int{}, map[uuid.UUID]int{}
	}
	if f.released == nil {
		f.released = make(chan struct{})
	}
}

// Eval implements eval.QuerySource.
func (f *FakeSource) Eval(ctx context.Context, r *eval.Rule, at time.Time) (eval.Answer, error) {
	f.mu.Lock()
	f.init()
	f.log = append(f.log, Call{Rule: r.ID, Tick: at, Start: time.Now(), Cancelled: ctx.Err() != nil})
	f.calls[callKey{r.ID, at.UnixMilli()}]++
	f.perRule[r.ID]++
	f.live++
	f.maxLive = max(f.maxLive, f.live)
	f.liveRule[r.ID]++
	f.maxRule[r.ID] = max(f.maxRule[r.ID], f.liveRule[r.ID])
	released := f.released
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		f.live--
		f.liveRule[r.ID]--
		f.mu.Unlock()
	}()
	if err := ctx.Err(); err != nil {
		return eval.Answer{}, err // a source honours cancellation: no query, no answer
	}
	if f.Hang != nil {
		if hang, ignoreCtx := f.Hang(r); hang {
			if ignoreCtx {
				<-released
			} else {
				<-ctx.Done()
				return eval.Answer{}, ctx.Err()
			}
		}
	}
	if f.Delay > 0 {
		t := time.NewTimer(f.Delay)
		select {
		case <-ctx.Done():
			t.Stop()
			return eval.Answer{}, ctx.Err()
		case <-t.C:
		}
	}
	if f.Fn == nil {
		return eval.Answer{}, nil
	}
	return f.Fn(r, at)
}

// Calls returns the number of calls for (rule, at).
func (f *FakeSource) Calls(rule uuid.UUID, at time.Time) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls[callKey{rule, at.UnixMilli()}]
}

// CallsOf returns the number of calls for the rule at any tick.
func (f *FakeSource) CallsOf(rule uuid.UUID) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.perRule[rule]
}

// Live returns the calls in flight.
func (f *FakeSource) Live() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.live
}

// MaxLive returns the most calls ever in flight at once.
func (f *FakeSource) MaxLive() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.maxLive
}

// MaxConcurrent returns the most calls of one rule ever in flight at once.
func (f *FakeSource) MaxConcurrent(rule uuid.UUID) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.maxRule[rule]
}

// Release unblocks every call that hangs ignoring its context, and every later one.
func (f *FakeSource) Release() {
	f.mu.Lock()
	f.init()
	released := f.released
	f.mu.Unlock()
	f.once.Do(func() { close(released) })
}

// Call is one Eval call: its rule, tick and start (wall clock), and whether its context had ended
// when it began.
type Call struct {
	Rule      uuid.UUID
	Tick      time.Time
	Start     time.Time
	Cancelled bool
}

// CallLog returns every call in call order.
func (f *FakeSource) CallLog() []Call {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Call(nil), f.log...)
}

// MaxInFlight returns the most calls ever in flight at once (MaxLive).
func (f *FakeSource) MaxInFlight() int { return f.MaxLive() }
