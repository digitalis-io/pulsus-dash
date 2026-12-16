package eval

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The commit step (plan #569 §4.3 step 3, T16-007): finished rule ticks are written per
// organisation in fenced transactions, in chunks of at most 200 rule ticks or 5,000 instance rows;
// a rule tick is never split. Memory advances only after a commit.

const (
	chunkTicks = 200
	chunkRows  = 5000
	// commitBudget: no chunk starts later than this into the pass.
	commitBudget = 4 * time.Second
	// heartbeatsPerRun and heartbeatBudget bound the heartbeat commits of one Work or Step: at
	// most 32, none started 1 s after the first (code review r1 #1), so ordinary commits and the
	// idle mark follow well inside the 10 s liveness window. The rest wait, in order, for the next
	// Work or Step.
	heartbeatsPerRun = 32
	heartbeatBudget  = time.Second
)

// commit writes the queued results. core.ErrFenced and leader.ErrNotLeader end the term and are
// returned as they are; any other error marks the chunk's rules dirty (reloaded before they run
// again, so an ambiguous commit is never evaluated twice) and drops their results. A result of
// another term's token is never written; a cancelled or superseded one is taken unwritten. Each
// committed chunk that moved an ordinary rule's mark marks progress once (ADR-0084).
func (e *Evaluator) commit(ctx context.Context, t *term, w writer, start time.Time) error {
	keep := t.queue[:0]
	for _, r := range t.queue {
		if r.j.token != t.fence.Token {
			continue // an ended term's: its guard entry is dropTerm's
		}
		if r.cancelled {
			e.taken(t, r.j.rule.ID)
			continue
		}
		if r.superseded {
			// A newer tick replaced it while it was queued (T16-037): lastDone stays and no retry
			// waits, so the next dispatch runs the newest tick and records this one in its missed
			// range (notRun).
			if rs := t.rules[r.j.rule.ID]; rs != nil {
				rs.held = false
			}
			t.call.superseded = true
			e.taken(t, r.j.rule.ID)
			continue
		}
		if rs := t.rules[r.j.rule.ID]; rs == nil || rs.gen != r.j.gen {
			e.taken(t, r.j.rule.ID) // stale generation: the rule left the snapshot meanwhile
			continue
		}
		if r.skip {
			// Its pause read failed (#616): no query ran and nothing is written; the tick is still
			// due (lastDone unchanged), so a pass at least retryAfterCommit later runs it again.
			t.rules[r.j.rule.ID].retryAt = e.o.Clock().Add(retryAfterCommit)
			e.taken(t, r.j.rule.ID)
			continue
		}
		keep = append(keep, r)
	}
	t.queue = keep
	// The heartbeat ticks leave the queue first: each commits in its own fenced Write (#645 §4.1).
	if err := e.commitHeartbeats(ctx, t, w); err != nil {
		return err
	}
	for len(t.queue) > 0 {
		if time.Since(start) > commitBudget {
			return nil
		}
		chunk, rest := nextChunk(t.queue)
		if err := e.writeChunk(ctx, t, w, chunk); err != nil {
			return err
		}
		t.queue = rest
	}
	return nil
}

// nextChunk takes the first organisation's results, in queue order, up to the chunk bounds (a rule
// tick larger than the bounds is a chunk of its own); rest keeps the others in order.
func nextChunk(queue []*result) (chunk, rest []*result) {
	org := queue[0].j.rule.Org
	rows := 0
	for _, r := range queue {
		full := len(chunk) >= chunkTicks || (len(chunk) > 0 && rows+r.rows > chunkRows)
		if r.j.rule.Org != org || full {
			rest = append(rest, r)
			continue
		}
		chunk = append(chunk, r)
		rows += r.rows
	}
	return chunk, rest
}

// writeChunk writes one chunk in one fenced transaction and applies it on success.
func (e *Evaluator) writeChunk(ctx context.Context, t *term, w writer, chunk []*result) error {
	b := core.EvalBatch{Fencing: t.fence.Token}
	org := chunk[0].j.rule.Org
	recorded := t.replayHours[org]
	for _, r := range chunk {
		b.Marks = append(b.Marks, r.b.Marks...)
		b.Upserts = append(b.Upserts, r.b.Upserts...)
		b.Deletes = append(b.Deletes, r.b.Deletes...)
		b.Transitions = append(b.Transitions, r.b.Transitions...)
		b.Carries = append(b.Carries, r.b.Carries...)
		b.Events = append(b.Events, r.b.Events...)
		b.Stats = append(b.Stats, r.b.Stats...)
		// The replay hours (#666 §4.1): the hours of the chunk's ticks this term has not recorded;
		// the store records those of the marks that move.
		for _, m := range r.b.Marks {
			if h := m.At.UTC().Truncate(time.Hour); !recorded[h] && !slices.ContainsFunc(b.ReplayHours, h.Equal) {
				b.ReplayHours = append(b.ReplayHours, h)
			}
		}
	}
	deleted := map[core.InstanceKey]bool{}
	// moved are the rules whose mark some run of the transaction moved (a batch the writer commits
	// twice moves them in the first only).
	moved := map[uuid.UUID]bool{}
	wrote := false // the committed run inserted outbox events (#694: the grouper visits first)
	txStart := time.Now()
	err := w.Write(ctx, org, func(ctx context.Context, tx evalTx) error {
		keys, events, stale, err := tx.WriteEvalBatch(ctx, b)
		wrote = len(events) > 0
		for _, k := range keys {
			deleted[k] = true
		}
		if err != nil {
			return err
		}
		for _, m := range b.Marks {
			if !slices.Contains(stale, m.Rule) {
				moved[m.Rule] = true
			}
		}
		// The last statement before COMMIT (ADR-0076): the dispatcher's GroupWait runs from this
		// stamp, so no work of this transaction shortens it.
		return tx.StampEventsVisible(ctx, events)
	})
	txDur := time.Since(txStart)
	switch {
	case err == nil:
	case errors.Is(err, core.ErrFenced), errors.Is(err, leader.ErrNotLeader), ctx.Err() != nil:
		return err // the term ends; stopTerm discards the queue
	default:
		if !t.commitFailing {
			e.log.Warn("alerting_commit_failed", "token", t.fence.Token, "rule_ticks", len(chunk), "error", err.Error())
		}
		t.commitFailing = true
		t.call.commitFailed = true
		now := e.o.Clock()
		for _, r := range chunk {
			if rs := t.rules[r.j.rule.ID]; rs != nil {
				rs.dirty, rs.reloadAt, rs.retryAt, rs.commitFailed = true, time.Time{}, now.Add(retryAfterCommit), true
			}
			e.taken(t, r.j.rule.ID)
		}
		return nil
	}
	t.commitFailing = false
	if wrote {
		t.wrote[chunk[0].j.rule.Org] = true
	}
	if len(moved) > 0 {
		w.MarkProgress()
	}
	committed := e.o.Clock()
	for _, m := range b.Marks {
		if moved[m.Rule] {
			if t.replayHours == nil {
				t.replayHours = map[core.OrgID]map[time.Time]bool{}
			}
			if t.replayHours[org] == nil {
				t.replayHours[org] = map[time.Time]bool{}
			}
			t.replayHours[org][m.At.UTC().Truncate(time.Hour)] = true
		}
	}
	for _, r := range chunk {
		id := r.j.rule.ID
		if !moved[id] {
			// Stale (#682): the mark did not move, so nothing of the tick was written (a restore
			// moved the rule's epoch since the tick read it, or the tick was already committed).
			// Its result is dropped and the rule reloaded from Postgres before it runs again.
			if rs := t.rules[id]; rs != nil {
				rs.dirty, rs.reloadAt = true, time.Time{}
			}
			e.taken(t, id)
			continue
		}
		if rs := t.rules[id]; rs != nil {
			rs.insts = r.applyDeleted(id, deleted)
			rs.lastDone, rs.held, rs.commitFailed = r.j.tick, false, false
		}
		e.taken(t, id)
		e.o.Metrics.observe(r.j.tick, r.started, r.j.missed)
		if e.o.OnCommit != nil {
			e.o.OnCommit(CommitInfo{Rule: id, Tick: r.j.tick, Started: r.started, Committed: committed, TxDur: txDur})
		}
	}
	return nil
}

// commitHeartbeats takes the heartbeat results out of the queue, behind the ones an earlier Work or
// Step left, and commits each in its own fenced Write: the organisation's heartbeat event (a
// replay inserts nothing), stamped visible as the last statement (ADR-0076). At most
// heartbeatsPerRun start, none after heartbeatBudget; the rest stay queued in order (#737 code
// review r1 #1). core.ErrFenced and leader.ErrNotLeader end the term; any other error leaves the
// tick due (lastDone unchanged) and retries it after 1 s; a commit moves lastDone.
func (e *Evaluator) commitHeartbeats(ctx context.Context, t *term, w writer) error {
	keep := t.queue[:0]
	var hbs []*result
	for _, r := range t.hbQueue {
		if rs := t.rules[r.j.rule.ID]; rs == nil || rs.gen != r.j.gen {
			e.taken(t, r.j.rule.ID) // left the snapshot while it waited
			continue
		}
		hbs = append(hbs, r)
	}
	t.hbQueue = nil
	for _, r := range t.queue {
		if r.hb {
			hbs = append(hbs, r)
			continue
		}
		keep = append(keep, r)
	}
	t.queue = keep
	begin := time.Now()
	for i, r := range hbs {
		if i >= heartbeatsPerRun || (i > 0 && time.Since(begin) >= heartbeatBudget) {
			t.hbQueue = append(t.hbQueue, hbs[i:]...)
			break
		}
		id := r.j.rule.ID
		txStart := time.Now()
		err := w.Write(ctx, r.j.rule.Org, func(ctx context.Context, tx evalTx) error {
			evID, ok, err := tx.InsertHeartbeatEvent(ctx, core.HeartbeatEvent{Tick: r.j.tick, Fencing: t.fence.Token})
			if err != nil || !ok {
				return err
			}
			return tx.StampEventsVisible(ctx, []int64{evID})
		})
		txDur := time.Since(txStart)
		switch {
		case err == nil:
		case errors.Is(err, core.ErrFenced), errors.Is(err, leader.ErrNotLeader), ctx.Err() != nil:
			e.o.Metrics.heartbeatTick("fenced")
			for _, rest := range hbs[i:] {
				e.taken(t, rest.j.rule.ID)
			}
			return err
		default:
			e.o.Metrics.heartbeatTick("failed")
			e.log.Warn("alerting_heartbeat_commit_failed", "org", r.j.rule.Org.String(), "tick", r.j.tick.UnixMilli(), "error", err.Error())
			if rs := t.rules[id]; rs != nil {
				rs.retryAt = e.o.Clock().Add(retryAfterCommit)
			}
			e.taken(t, id)
			continue
		}
		e.o.Metrics.heartbeatTick("committed")
		if rs := t.rules[id]; rs != nil {
			rs.lastDone, rs.held = r.j.tick, false
		}
		e.taken(t, id)
		if e.o.OnCommit != nil {
			e.o.OnCommit(CommitInfo{Rule: id, Tick: r.j.tick, Started: r.started, Committed: e.o.Clock(), TxDur: txDur})
		}
	}
	e.o.Metrics.heartbeatAges(t, e.o.Clock())
	return nil
}
