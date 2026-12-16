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

// heartbeatMinParallel: the writer runs max(Workers, heartbeatMinParallel) writes at once.
const heartbeatMinParallel = 4

// hbOrg is one heartbeat rule's (organisation's) state in the writer.
type hbOrg struct {
	rule     *Rule
	pending  time.Time // the tick waiting to be written (zero: none): only the newest is kept
	inflight time.Time // the tick being written (zero: none): one write per organisation at a time
	done     time.Time // the newest tick committed: an older one is never written
	written  time.Time // when its last write committed (the writer's order: longest ago first)
	retryAt  time.Time // after a failed write, not before (1 s)
}

// hbOutcome is one finished heartbeat write, for the pass to apply.
type hbOutcome struct {
	rule      uuid.UUID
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

	mu      sync.Mutex
	orgs    map[uuid.UUID]*hbOrg
	running int
	stopped bool // the term ended: no write starts
	out     []hbOutcome
}

// newHBWriter starts the term's heartbeat writer; it ends with the term's context, which dropTerm
// cancels first. Writes in flight then end with their fenced transactions (2 s, and a rollback
// bounded to 2 s); nothing waits for them.
func (e *Evaluator) newHBWriter(t *term, w writer) *hbWriter {
	h := &hbWriter{e: e, ctx: t.ctx, w: w, token: t.fence.Token, limit: max(e.o.Workers, heartbeatMinParallel),
		wake: make(chan struct{}, 1), orgs: map[uuid.UUID]*hbOrg{}}
	go h.run()
	return h
}

// hand hands a heartbeat rule's due tick to the writer without blocking: a tick not newer than the
// one committed, being written or waiting is ignored, and a newer one replaces the tick still
// waiting (superseded).
func (h *hbWriter) hand(r *Rule, tick time.Time) {
	h.mu.Lock()
	o := h.orgs[r.ID]
	if o == nil {
		o = &hbOrg{}
		h.orgs[r.ID] = o
	}
	o.rule = r
	switch {
	case !tick.After(o.done), !o.inflight.IsZero() && !tick.After(o.inflight), !o.pending.IsZero() && !tick.After(o.pending):
		h.mu.Unlock()
		return
	case !o.pending.IsZero():
		h.e.o.Metrics.heartbeatTick("superseded")
	}
	o.pending = tick
	h.mu.Unlock()
	h.signal()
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
// tick. A waiting tick more than core.HeartbeatFresh old when its write would start is dropped
// (stale): the dispatcher would ignore it, and the next tick replaces it. It returns the earliest
// retry instant of an organisation held back by a failed write (zero: none).
func (h *hbWriter) start() time.Time {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.stopped || h.ctx.Err() != nil {
		return time.Time{}
	}
	now := h.e.o.Clock()
	wall := time.Now()
	var next time.Time
	var ready []*hbOrg
	for _, o := range h.orgs {
		if o.pending.IsZero() || !o.inflight.IsZero() {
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
			h.e.o.Metrics.heartbeatTick("stale")
			continue
		}
		o.inflight = tick
		h.running++
		go h.write(o, o.rule, tick)
	}
	return next
}

// write writes one tick in its own fenced transaction under the term's context and records the
// outcome.
func (h *hbWriter) write(o *hbOrg, r *Rule, tick time.Time) {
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
	h.mu.Lock()
	h.running--
	o.inflight = time.Time{}
	switch {
	case err == nil:
		h.e.o.Metrics.heartbeatTick("committed")
		if tick.After(o.done) {
			o.done = tick
		}
		o.written = time.Now()
		h.out = append(h.out, hbOutcome{rule: r.ID, tick: tick, started: started, committed: h.e.o.Clock(), dur: dur})
	case errors.Is(err, core.ErrFenced), errors.Is(err, leader.ErrNotLeader), h.ctx.Err() != nil:
		h.e.o.Metrics.heartbeatTick("fenced")
		h.stopped = true
		h.out = append(h.out, hbOutcome{rule: r.ID, tick: tick, end: err})
	default:
		h.e.o.Metrics.heartbeatTick("failed")
		h.e.log.Warn("alerting_heartbeat_commit_failed", "org", r.Org.String(), "tick", tick.UnixMilli(), "error", err.Error())
		o.retryAt = time.Now().Add(retryAfterCommit)
		if o.pending.IsZero() {
			o.pending = tick // the same tick again after 1 s, unless a newer one is handed over
		}
	}
	h.mu.Unlock()
	h.signal()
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
		if rs := t.rules[o.rule]; rs != nil && o.tick.After(rs.lastDone) {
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
