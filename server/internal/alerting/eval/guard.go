package eval

import (
	"context"
	"sync"

	"github.com/google/uuid"
)

// The running guard, the term's call gate and the term's drop (#737 §4.2, ADR-0084).

// gate is a term's call gate.
type gate struct {
	mu     sync.Mutex
	closed bool
}

// callFlags are one Work or Step's events: an ordinary commit failed, a queued tick was superseded.
type callFlags struct {
	commitFailed, superseded bool
}

// dropTerm drops a term (#737 §4.2): it cancels the term's context (every query context derives
// from it, so a call that enters the source later gets a cancelled context), closes the term's
// call gate (no query of the term calls the source after it), and clears the term's guard
// entries: those without a query in flight go, the others only count abandonment until their call
// returns. Their token is the term's, so none of them keeps a rule from the successor.
func (e *Evaluator) dropTerm(t *term) {
	t.cancel()
	t.calls.mu.Lock()
	t.calls.closed = true
	t.calls.mu.Unlock()
	e.runMu.Lock()
	defer e.runMu.Unlock()
	for k, ent := range e.running {
		if k.token != t.fence.Token {
			continue
		}
		ent.pendingResult = false
		if !ent.pendingQuery {
			delete(e.running, k)
		}
	}
}

// beginCall is a query goroutine's first action: after TestBeforeCall (tests only), it passes the
// term's call gate (false: the term was dropped, no source call) and marks the guard entry calling.
func (e *Evaluator) beginCall(t *term, j *job) bool {
	if h := e.o.TestBeforeCall; h != nil {
		h(j.rule.ID, j.token)
	}
	t.calls.mu.Lock()
	defer t.calls.mu.Unlock()
	if t.calls.closed {
		return false
	}
	e.runMu.Lock()
	if ent := e.running[runKey{j.token, j.rule.ID}]; ent != nil {
		ent.calling = true
	}
	e.runMu.Unlock()
	return true
}

// The running guard: per term token and rule (#737); the abandoned count is process-wide.

func (e *Evaluator) isRunning(token int64, id uuid.UUID) bool {
	e.runMu.Lock()
	defer e.runMu.Unlock()
	_, ok := e.running[runKey{token, id}]
	return ok
}

func (e *Evaluator) setRunning(token int64, id uuid.UUID) {
	e.runMu.Lock()
	e.running[runKey{token, id}] = &runEntry{pendingResult: true}
	e.runMu.Unlock()
}

func (e *Evaluator) queryStarted(token int64, id uuid.UUID) {
	e.runMu.Lock()
	if ent := e.running[runKey{token, id}]; ent != nil {
		ent.pendingQuery = true
	}
	e.runMu.Unlock()
}

func (e *Evaluator) queryReturned(token int64, id uuid.UUID) {
	e.runMu.Lock()
	defer e.runMu.Unlock()
	k := runKey{token, id}
	ent := e.running[k]
	if ent == nil {
		return
	}
	ent.pendingQuery, ent.calling = false, false
	if ent.abandoned {
		ent.abandoned = false
		e.abandoned.Add(-1)
	}
	if !ent.pendingResult {
		delete(e.running, k)
	}
}

// resultTaken records that a pass took the rule's result (committed or discarded).
func (e *Evaluator) resultTaken(token int64, id uuid.UUID) {
	e.runMu.Lock()
	defer e.runMu.Unlock()
	k := runKey{token, id}
	ent := e.running[k]
	if ent == nil {
		return
	}
	ent.pendingResult = false
	if !ent.pendingQuery {
		delete(e.running, k)
	}
}

// markAbandoned counts a call past its deadline that has not returned; above 4 × Workers the
// evaluator is wedged for good (plan #569 §4.4 step 1). A query goroutine that never passed the
// call gate is not a source call and is not counted.
func (e *Evaluator) markAbandoned(j *job) {
	e.runMu.Lock()
	ent := e.running[runKey{j.token, j.rule.ID}]
	if ent == nil || !ent.pendingQuery || !ent.calling || ent.abandoned {
		e.runMu.Unlock()
		return
	}
	ent.abandoned = true
	n := e.abandoned.Add(1)
	first := !e.abandonLogged[j.rule.ID]
	e.abandonLogged[j.rule.ID] = true
	e.runMu.Unlock()
	if first {
		e.log.Warn("alerting_query_abandoned", "rule", j.rule.ID.String(), "tick", j.tick.UnixMilli())
	}
	if n > int64(wedgeFactor*e.o.Workers) && e.wedged.CompareAndSwap(false, true) {
		e.log.Error("alerting_query_source_wedged", "abandoned", n, "workers", e.o.Workers)
		go e.abdicate(context.Background())
	}
}
