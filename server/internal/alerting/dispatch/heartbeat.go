package dispatch

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The heartbeat's schedule step (#645 §4.2, ADR-0079): inside the organisation's ingest
// transaction, before its events are consumed, the newest heartbeat tick of the batch becomes a
// send schedule of the heartbeat point's jobs, targets P apart up to tick + 65 s, enqueued only
// while the enqueue statement's own clock is within 40 s of the tick. No group, episode, nflog row,
// policy, silence or pause is touched: the heartbeat bypasses routing (T16-018).

// The outcomes of dash_alerting_heartbeat_enqueued_total.
const (
	hbEnqueued      = "enqueued"
	hbAhead         = "ahead"
	hbStale         = "stale"
	hbRestarted     = "restarted"
	hbNoDestination = "no_destination"
)

// hbDefaults are a heartbeat point's delivery defaults (T16-014): 5 retries.
const hbDefaultAttempts = 6

// frozenHeartbeat schedules the heartbeat of an organisation whose ingest a chunked cut freezes
// (#635 A1-4): its pending ticks are routed and consumed, nothing else is.
func (d *Dispatcher) frozenHeartbeat(ctx context.Context, tx *store.OrgTx, org core.OrgID, now time.Time, token int64) error {
	evs, err := tx.PendingHeartbeats(ctx, ingestBatch)
	if err != nil || len(evs) == 0 {
		return err
	}
	if err := d.heartbeat(ctx, tx, org, evs, token); err != nil {
		return err
	}
	ids := make([]int64, 0, len(evs))
	for _, e := range evs {
		ids = append(ids, e.ID)
	}
	return tx.ConsumeEvents(ctx, ids, now)
}

// heartbeat runs the schedule step for evs, the batch the ingest is about to consume.
func (d *Dispatcher) heartbeat(ctx context.Context, tx *store.OrgTx, org core.OrgID, evs []store.DispatchEvent, token int64) error {
	var tick time.Time
	var evID int64
	found := false
	for _, e := range evs {
		if e.Kind != "heartbeat" || e.HasRule {
			continue
		}
		at, err := store.ParseHeartbeatBody(e.Body)
		if err != nil {
			// A body this release cannot read is consumed with the batch.
			d.failed("heartbeat_decode", org, err)
			continue
		}
		if !found || at.After(tick) {
			tick, evID, found = at, e.ID, true
		}
	}
	if !found {
		return nil
	}
	st, err := tx.HeartbeatStateForUpdate(ctx, token)
	if err != nil {
		return err
	}
	if st.RoutedTickAt != nil && !st.RoutedTickAt.Before(tick) {
		return nil // a replay, or a tick older than one already routed
	}
	st.RoutedTickAt, st.RoutedEventID, st.Fencing = &tick, &evID, token
	cp, ok, err := tx.HeartbeatContactForShare(ctx)
	if err != nil {
		return err
	}
	var plan hbPoint
	if ok {
		if plan, err = decodeHBPoint(cp); err != nil {
			return err
		}
	}
	if !ok || len(plan.integ) == 0 {
		st.Blocked, st.StaleAt = core.HeartbeatNoDestination, nil
		d.m.hbEnqueued.WithLabelValues(hbNoDestination).Inc()
		return tx.SaveHeartbeatState(ctx, st)
	}
	// Read after every lock this transaction waited for.
	now, err := tx.HeartbeatClock(ctx)
	if err != nil {
		return err
	}
	st.Blocked = ""
	if now.Sub(tick) > core.HeartbeatFresh {
		return d.hbStale(ctx, tx, org, st, tick, now)
	}
	next := now.Truncate(time.Millisecond)
	if st.SchedAt != nil && !st.SchedAt.Add(d.hb.P).Before(now) {
		next = st.SchedAt.Add(d.hb.P)
	} else {
		d.m.hbEnqueued.WithLabelValues(hbRestarted).Inc()
	}
	var targets []time.Time
	for at := next; !at.After(tick.Add(core.HeartbeatHorizon)); at = at.Add(d.hb.P) {
		targets = append(targets, at)
	}
	if len(targets) == 0 {
		st.StaleAt = nil
		d.m.hbEnqueued.WithLabelValues(hbAhead).Inc()
		return tx.SaveHeartbeatState(ctx, st)
	}
	jobs := make([]store.HeartbeatJob, 0, len(targets)*len(plan.integ))
	for _, at := range targets {
		payload, err := json.Marshal(model.HeartbeatNotification(org, tick, at))
		if err != nil {
			return fmt.Errorf("dispatch: heartbeat payload: %w", err)
		}
		for _, i := range plan.integ {
			id, err := core.NewID()
			if err != nil {
				return fmt.Errorf("dispatch: heartbeat job id: %w", err)
			}
			jobs = append(jobs, store.HeartbeatJob{ID: id, IdemKey: core.HeartbeatJobKey(org, cp.ID, plan.uids[i], at), ContactPointID: cp.ID,
				IntegrationUID: plan.uids[i], IntegrationIdx: int16(i), IntegrationKind: plan.kinds[i], MaxAttempts: plan.maxAttempts, //nolint:gosec // ≤ 20 integrations
				TimeoutMs: plan.timeoutMs, Target: at, E: d.hb.E, Payload: payload})
		}
	}
	if err := d.hooks.call(ctx, hookBeforeEnqueue, org.String()); err != nil {
		return err
	}
	fresh, n, err := tx.EnqueueHeartbeatJobs(ctx, jobs, token, tick.Add(core.HeartbeatFresh))
	if err != nil {
		return err
	}
	if d.hooks.enqueued != nil {
		d.hooks.enqueued(fresh)
	}
	if !fresh {
		// The statement's clock was past tick + 40 s: nothing was inserted, the schedule is kept.
		return d.hbStale(ctx, tx, org, st, tick, tick.Add(core.HeartbeatFresh))
	}
	last := targets[len(targets)-1]
	st.SchedAt, st.SchedTickAt, st.EnqueuedAt, st.Jobs, st.StaleAt = &last, &tick, &now, &n, nil
	if n > 0 {
		if err := tx.NotifyDeliveryJobs(ctx); err != nil {
			return err
		}
	}
	d.m.hbEnqueued.WithLabelValues(hbEnqueued).Inc()
	return tx.SaveHeartbeatState(ctx, st)
}

// hbStale records a tick too old to schedule: stale_at (kept from an earlier stale tick), the
// schedule unchanged.
func (d *Dispatcher) hbStale(ctx context.Context, tx *store.OrgTx, org core.OrgID, st store.HeartbeatState, tick, at time.Time) error {
	if st.StaleAt == nil {
		st.StaleAt = &at
		d.log.Warn("alerting_heartbeat_stale", "org", org.String(), "tick", tick.UnixMilli())
	}
	d.m.hbEnqueued.WithLabelValues(hbStale).Inc()
	return tx.SaveHeartbeatState(ctx, st)
}

// hbPoint is the heartbeat point's delivery settings and integrations, decoded.
type hbPoint struct {
	maxAttempts int64
	timeoutMs   int64
	integ       []int // the enabled integrations' indexes
	uids, kinds []string
}

func decodeHBPoint(cp store.HeartbeatContact) (hbPoint, error) {
	p := hbPoint{maxAttempts: hbDefaultAttempts, timeoutMs: core.HeartbeatSendTimeout.Milliseconds()}
	var dl delivery
	if err := json.Unmarshal(cp.Delivery, &dl); err != nil {
		return p, fmt.Errorf("dispatch: heartbeat delivery settings: %w", err)
	}
	if dl.Retries != nil {
		p.maxAttempts = int64(min(max(*dl.Retries, 0), 10)) + 1
	}
	if dl.TimeoutSeconds != nil {
		p.timeoutMs = min(int64(min(max(*dl.TimeoutSeconds, 1), 30))*1000, core.HeartbeatSendTimeout.Milliseconds())
	}
	var ins []integration
	if err := json.Unmarshal(cp.Integrations, &ins); err != nil {
		return p, fmt.Errorf("dispatch: heartbeat integrations: %w", err)
	}
	for i, in := range ins {
		if !in.Disabled {
			p.integ = append(p.integ, i)
		}
		p.uids = append(p.uids, in.UID)
		p.kinds = append(p.kinds, in.Kind)
	}
	return p, nil
}
