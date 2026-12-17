package eval

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The heartbeat writer (#645 §4.1, #737 code review r3, T16-018, ADR-0084). Heartbeat ticks never
// count as the evaluator's progress, so they leave its commit path: Work and Step only hand each
// heartbeat rule's due tick to the term's writer, which writes them on its own goroutines and never
// holds a Work or Step.
//
// Ownership: the rule state (lastDone, OnCommit) belongs to the pass goroutine. The writer never
// touches it: it records each outcome in its own list under its own mutex, and Work and Step take
// that list without blocking (drainHeartbeats) and apply it. No lock is shared between the writer
// and the rule state, and OnCommit keeps running on the pass goroutine only, as every other commit
// does; a lock over the rule state would instead have to be taken by every pass step.

const (
	// heartbeatMinParallel: the writer runs max(Workers, heartbeatMinParallel) writes at once.
	heartbeatMinParallel = 4
	// heartbeatLogBuffer: the failure logs waiting for the evaluator's logger goroutine; past it a
	// log is dropped (Evaluator.hbLogDropped), never waited for (#737 code review r5 #1, r6 #1).
	heartbeatLogBuffer = 64
)

// hbLog is one heartbeat write failure to log, with the term's token.
type hbLog struct {
	token int64
	org   core.OrgID
	tick  time.Time
	err   error
}

// hbOrg is one heartbeat rule's (organisation's) state in the writer, for one generation of the
// rule: a rule that leaves the snapshot loses it, and one that comes back starts afresh.
type hbOrg struct {
	rule     *Rule
	gen      uint64
	pending  time.Time // the tick waiting to be written (zero: none): only the newest is kept
	inflight time.Time // the tick being written (zero: none): one write per organisation at a time
	done     time.Time // the newest tick committed: an older one is never written
	written  time.Time // when its last write committed (the writer's order: longest ago first)
	retryAt  time.Time // after a failed write, not before (1 s)
}

// hbOutcome is one finished heartbeat write, for the pass to apply.
type hbOutcome struct {
	rule      uuid.UUID
	gen       uint64
	tick      time.Time
	started   time.Time
	committed time.Time
	dur       time.Duration
	end       error // non-nil: the term ended (fenced, not leader or cancelled)
}

// hbWriter writes one term's heartbeat ticks, each in its own fenced transaction under the term's
// context, up to limit at once.
type hbWriter struct {
	e     *Evaluator
	ctx   context.Context
	w     writer
	token int64
	limit int
	wake  chan struct{}

	// mu guards the fields below. Its critical sections are in-memory bookkeeping only: no log,
	// metric, write or other call that may block runs under it (#737 code review r4 #1).
	mu      sync.Mutex
	orgs    map[uuid.UUID]*hbOrg
	busy    map[uuid.UUID]bool // a write in flight per rule, whatever its generation
	running int
	stopped bool // the term ended: no write starts
	out     []hbOutcome
}

// newHBWriter starts the term's heartbeat writer; it ends with the term's context, which dropTerm
// cancels first. Writes in flight then end with their fenced transactions (2 s, and a rollback
// bounded to 2 s); nothing waits for them.
func (e *Evaluator) newHBWriter(t *term, w writer) *hbWriter {
	h := &hbWriter{e: e, ctx: t.ctx, w: w, token: t.fence.Token, limit: max(e.o.Workers, heartbeatMinParallel),
		wake: make(chan struct{}, 1), orgs: map[uuid.UUID]*hbOrg{}, busy: map[uuid.UUID]bool{}}
	go h.run()
	e.hbLogOnce.Do(func() {
		e.hbLoggers.Add(1)
		go e.hbLogger()
	})
	return h
}

// hbLogger logs the heartbeat write failures of every term, for the evaluator's lifetime (one
// goroutine in all, started with the first writer). Only it calls the log handler for them: a
// stalled handler holds this one goroutine, never a write, the writer's wake-up or a retry, and
// term changes add none.
func (e *Evaluator) hbLogger() {
	defer e.hbLoggers.Add(-1)
	for {
		select {
		case <-e.life.Done():
			return
		case l := <-e.hbLogs:
			e.log.Warn("alerting_heartbeat_commit_failed", "token", l.token, "org", l.org.String(), "tick", l.tick.UnixMilli(), "error", l.err.Error())
		}
	}
}

// logFailure hands a failure to the evaluator's logger without blocking; a full buffer drops it
// (counted in hbLogDropped).
func (h *hbWriter) logFailure(l hbLog) {
	select {
	case h.e.hbLogs <- l:
	default:
		h.e.hbLogDropped.Add(1)
	}
}

// hand hands a heartbeat rule's due tick, of generation gen, to the writer without blocking: a
// tick not newer than the one committed, being written or waiting is ignored, and a newer one
// replaces the tick still waiting (superseded). Another generation's state is discarded first.
func (h *hbWriter) hand(r *Rule, gen uint64, tick time.Time) {
	h.mu.Lock()
	o := h.orgs[r.ID]
	if o == nil || o.gen != gen {
		o = &hbOrg{gen: gen}
		h.orgs[r.ID] = o
	}
	o.rule = r
	if !tick.After(o.done) || (!o.inflight.IsZero() && !tick.After(o.inflight)) || (!o.pending.IsZero() && !tick.After(o.pending)) {
		h.mu.Unlock()
		return
	}
	superseded := !o.pending.IsZero()
	o.pending = tick
	h.mu.Unlock()
	if superseded {
		h.e.o.Metrics.heartbeatTick("superseded")
	}
	h.signal()
}

// forget discards a heartbeat rule that left the snapshot: its waiting tick, its retry and its
// done state. A write of it in flight may still commit (it was fenced and current when it
// started); it is neither retried nor applied.
func (h *hbWriter) forget(id uuid.UUID) {
	h.mu.Lock()
	delete(h.orgs, id)
	h.mu.Unlock()
}

func (h *hbWriter) signal() {
	select {
	case h.wake <- struct{}{}:
	default:
	}
}

// run starts writes while slots are free until the term ends.
func (h *hbWriter) run() {
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	for {
		next := h.start()
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		wait := time.Hour
		if !next.IsZero() {
			wait = max(time.Until(next), time.Millisecond)
		}
		timer.Reset(wait)
		select {
		case <-h.ctx.Done():
			return
		case <-h.wake:
		case <-timer.C:
		}
	}
}

// start starts the writes it can, the organisation written longest ago first, then the oldest
// tick; one write per rule at a time, whatever its generation. A waiting tick more than
// core.HeartbeatFresh old when its write would start is dropped (stale): the dispatcher would
// ignore it, and the next tick replaces it. It returns the earliest retry instant of an
// organisation held back by a failed write (zero: none).
func (h *hbWriter) start() time.Time {
	type launch struct {
		o    *hbOrg
		r    *Rule
		gen  uint64
		tick time.Time
	}
	var launches []launch
	stale := 0
	now := h.e.o.Clock()
	wall := time.Now()
	var next time.Time
	h.mu.Lock()
	if h.stopped || h.ctx.Err() != nil {
		h.mu.Unlock()
		return time.Time{}
	}
	var ready []*hbOrg
	for id, o := range h.orgs {
		if o.pending.IsZero() || !o.inflight.IsZero() || h.busy[id] {
			continue
		}
		if wall.Before(o.retryAt) {
			if next.IsZero() || o.retryAt.Before(next) {
				next = o.retryAt
			}
			continue
		}
		ready = append(ready, o)
	}
	slices.SortFunc(ready, func(a, b *hbOrg) int {
		if c := a.written.Compare(b.written); c != 0 {
			return c
		}
		if c := a.pending.Compare(b.pending); c != 0 {
			return c
		}
		return bytes.Compare(a.rule.ID[:], b.rule.ID[:])
	})
	for _, o := range ready {
		if h.running >= h.limit {
			break
		}
		tick := o.pending
		o.pending = time.Time{}
		if now.Sub(tick) > core.HeartbeatFresh {
			stale++
			continue
		}
		o.inflight = tick
		h.busy[o.rule.ID] = true
		h.running++
		launches = append(launches, launch{o: o, r: o.rule, gen: o.gen, tick: tick})
	}
	h.mu.Unlock()
	for range stale {
		h.e.o.Metrics.heartbeatTick("stale")
	}
	for _, l := range launches {
		go h.write(l.o, l.r, l.gen, l.tick)
	}
	return next
}

// write writes one tick in its own fenced transaction under the term's context and records the
// outcome. An outcome of a rule that left the snapshot, or of another generation, is neither
// applied nor retried.
func (h *hbWriter) write(o *hbOrg, r *Rule, gen uint64, tick time.Time) {
	h.e.hbWrites.Add(1)
	defer h.e.hbWrites.Add(-1)
	started := h.e.o.Clock()
	txStart := time.Now()
	err := h.w.Write(h.ctx, r.Org, func(ctx context.Context, tx evalTx) error {
		evID, ok, err := tx.InsertHeartbeatEvent(ctx, core.HeartbeatEvent{Tick: tick, Fencing: h.token})
		if err != nil || !ok {
			return err
		}
		return tx.StampEventsVisible(ctx, []int64{evID})
	})
	dur := time.Since(txStart)
	committedAt := h.e.o.Clock()
	ended := err != nil && (errors.Is(err, core.ErrFenced) || errors.Is(err, leader.ErrNotLeader) || h.ctx.Err() != nil)
	h.mu.Lock()
	h.running--
	delete(h.busy, r.ID)
	current := h.orgs[r.ID] == o
	if current {
		o.inflight = time.Time{}
	}
	switch {
	case err == nil:
		if current {
			if tick.After(o.done) {
				o.done = tick
			}
			o.written = time.Now()
			h.out = append(h.out, hbOutcome{rule: r.ID, gen: gen, tick: tick, started: started, committed: committedAt, dur: dur})
		}
	case ended:
		h.stopped = true
		h.out = append(h.out, hbOutcome{rule: r.ID, gen: gen, tick: tick, end: err})
	default:
		if current {
			o.retryAt = time.Now().Add(retryAfterCommit)
			if o.pending.IsZero() {
				o.pending = tick // the same tick again after 1 s, unless a newer one is handed over
			}
		}
	}
	h.mu.Unlock()
	// The writer first, so the retry and the next writes never wait for an observer. The metric
	// is a Prometheus counter (an atomic add, never blocking); the log goes to the logger.
	h.signal()
	switch {
	case err == nil:
		h.e.o.Metrics.heartbeatTick("committed")
	case ended:
		h.e.o.Metrics.heartbeatTick("fenced")
	default:
		h.e.o.Metrics.heartbeatTick("failed")
		h.logFailure(hbLog{token: h.token, org: r.Org, tick: tick, err: err})
	}
}

// take returns and clears the outcomes recorded so far, without waiting for any write.
func (h *hbWriter) take() []hbOutcome {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := h.out
	h.out = nil
	return out
}

// drainHeartbeats applies the writer's outcomes on the pass goroutine: a commit moves its rule's
// last tick and calls OnCommit; an ended term is returned (core.ErrFenced and leader.ErrNotLeader
// end it).
func (e *Evaluator) drainHeartbeats(t *term) error {
	if t.hb == nil {
		return nil
	}
	var end error
	for _, o := range t.hb.take() {
		if o.end != nil {
			if end == nil || errors.Is(o.end, core.ErrFenced) || errors.Is(o.end, leader.ErrNotLeader) {
				end = o.end
			}
			continue
		}
		rs := t.rules[o.rule]
		if rs == nil || rs.gen != o.gen {
			continue // the rule left the snapshot, or came back as a new generation, meanwhile
		}
		if o.tick.After(rs.lastDone) {
			rs.lastDone, rs.held = o.tick, false
		}
		if e.o.OnCommit != nil {
			e.o.OnCommit(CommitInfo{Rule: o.rule, Tick: o.tick, Started: o.started, Committed: o.committed, TxDur: o.dur})
		}
	}
	if end != nil {
		return end
	}
	e.o.Metrics.heartbeatAges(t, e.o.Clock())
	return nil
}
