package notify

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The incidents an IncidentTracker's receiver keeps open (#754, T16 §4.9: PagerDuty). Every
// trigger is recorded, at its mark, with the destination it is sent to (the routing key's secret
// version and the region) in pagerduty_incidents; a resolve delivered to that destination deletes
// the row. A row is orphaned, with a resolve job bound to its recorded destination, when the
// group's lineage is retired (the dispatcher) or the integration is removed, disabled or given
// another key (the contact-point save); that job sends whatever the integration's settings are
// now, with the routing key the row recorded (a retained copy when the slot was replaced). A
// trigger to the same destination adopts an orphaned row back (its incident stays open), and
// waits while the row's resolve is sending.

// The incident messages and the bound resolves' reason and settings.
const (
	// msgIncidentDestGone is a bound resolve whose recorded routing key no longer exists at its
	// version: the incident cannot be resolved from here.
	msgIncidentDestGone = "incident destination no longer available"
	// msgIncidentResolving holds a trigger while a resolve to its destination is sending.
	msgIncidentResolving = "waiting for the previous incident's resolve"
	// BoundResolveReason is a bound resolve's notification reason.
	BoundResolveReason = "receiver_changed"
	// incidentWait is how long a trigger waits for a sending resolve before it looks again.
	incidentWait = 2 * time.Second
	// The bound resolves' delivery: T16-014's defaults.
	boundMaxAttempts = 6
	boundTimeoutMs   = 10000
	// BoundResolveLifetime is a bound resolve's delivery lifetime.
	BoundResolveLifetime = 24 * time.Hour
)

// incidentState is a job's incident bookkeeping: the destination it sends to, the row it closes
// (a resolve, or a bound resolve's), and whether the job is a bound resolve.
type incidentState struct {
	tracker IncidentTracker
	dest    store.PagerDutyDest
	row     uuid.UUID
	bound   bool
}

// incidentAction is what the mark does with a tracked job.
type incidentAction int

const (
	incidentSend incidentAction = iota
	incidentHold
	incidentSupersede
)

// trackDest records the destination of a tracked kind's normal job, in the secrets' snapshot: the
// routing key's ref and rotated_at and the region. A test job is never tracked.
func (r *job) trackDest(ctx context.Context, tx *store.OrgTx, refs map[string]uuid.UUID) error {
	it, ok := r.nt.(IncidentTracker)
	if !ok || r.j.Kind != "notification" || r.n.Bound != nil {
		return nil
	}
	key, region, ok := it.IncidentDest(r.integ.Settings)
	ref, has := refs[key]
	if !ok || !has {
		return nil
	}
	at, found, err := tx.SecretVersion(ctx, ref)
	if err != nil || !found {
		return err
	}
	r.inc = &incidentState{tracker: it, dest: store.PagerDutyDest{SecretID: ref, Table: "contact_points", Owner: r.cp.ID,
		Field: r.integ.UID + "." + key, RotatedAt: at, Region: region}}
	return nil
}

// loadBound is the load of a bound resolve: its row, then the recorded destination's secret in
// one REPEATABLE READ snapshot. The contact point may be deleted and the integration removed or
// disabled; neither is read for the send. A row that no longer owes this job supersedes it,
// unsent; a recorded key that is gone fails it.
func (r *job) loadBound(ctx context.Context) bool {
	w := r.w
	var permanent, retry string
	superseded := false
	err := w.o.DB.TxWith(ctx, r.org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		row, found, err := tx.PagerDutyIncidentByID(ctx, r.n.Bound.Incident)
		if err != nil {
			return err
		}
		if !found || row.ResolveJob == nil || *row.ResolveJob != r.j.ID {
			superseded = true
			return errStop
		}
		nt, ok := Lookup(r.j.IntegrationKind)
		it, tracked := nt.(IncidentTracker)
		if !ok || !tracked {
			permanent = msgKind
			return errStop
		}
		r.nt = nt
		r.cp = store.ContactPointRow{ID: r.j.ContactPointID}
		if cp, err := tx.ContactPointByID(ctx, r.j.ContactPointID); err == nil {
			r.cp = cp
		} else if !errors.Is(err, core.ErrNotFound) {
			return err
		}
		r.integ = integration{UID: r.j.IntegrationUID, Kind: r.j.IntegrationKind, Settings: it.BoundSettings(row.Dest.SecretID, row.Dest.Region)}
		key, _, ok := it.IncidentDest(r.integ.Settings)
		if !ok {
			permanent = msgSettings
			return errStop
		}
		at, found, err := tx.SecretVersion(ctx, row.Dest.SecretID)
		if err != nil {
			return err
		}
		if !found || !at.Equal(row.Dest.RotatedAt) {
			permanent = msgIncidentDestGone
			return errStop
		}
		p, err := w.o.Secrets.GetForUse(ctx, tx, row.Dest.SecretID, secrets.Owner{Table: row.Dest.Table, ID: row.Dest.Owner, Field: row.Dest.Field})
		switch {
		case errors.Is(err, secrets.ErrNotFound), errors.Is(err, secrets.ErrBinding):
			permanent = msgIncidentDestGone
			return errStop
		case errors.Is(err, secrets.ErrDisabled), errors.Is(err, secrets.ErrKEKUnavailable):
			permanent = msgSecret
			return errStop
		case err != nil && ctx.Err() == nil:
			retry = msgSecretStore
			return errStop
		case err != nil:
			return err
		}
		r.keys, r.plain = []string{key}, []secrets.Plain{p}
		r.info.Plains = r.plain
		r.inc = &incidentState{tracker: it, dest: row.Dest, row: row.ID, bound: true}
		return nil
	})
	if superseded {
		r.supersedeUnsent(ctx)
		return false
	}
	if !r.loaded(ctx, err, permanent, retry, false, false) {
		return false
	}
	r.body = r.j.Body
	return true
}

// supersedeUnsent ends a job that is no longer owed, unsent: expired as superseded (no health
// outcome), with its decision row, fenced by the claim.
func (r *job) supersedeUnsent(ctx context.Context) {
	r.releasePlains()
	var rows int64
	err := r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if rows, err = tx.SupersedeJob(ctx, r.j.ID, r.j.ClaimToken); err != nil || rows == 0 {
			return err
		}
		return tx.InsertDeliveryDecision(ctx, r.supersededDecision(r.base))
	})
	if err != nil {
		r.w.logger.Warn("alerting_delivery_supersede_failed", "org", r.org.String(), "job", r.j.ID.String(), "error", err.Error())
		return
	}
	r.supersededJob(rows)
}

// incidentMark runs in the mark's transaction: a bound resolve claims its row (gone or adopted:
// superseded); a trigger records its destination's row, adopts an orphaned one, or waits while
// its resolve is sending; a resolve with no row at its destination has nothing to close
// (superseded: it never reaches a service that holds no incident of this group).
func (r *job) incidentMark(ctx context.Context, tx *store.OrgTx) (incidentAction, error) {
	inc := r.inc
	if inc == nil {
		return incidentSend, nil
	}
	if inc.bound {
		ok, err := tx.ClaimPagerDutyResolve(ctx, inc.row, r.j.ID)
		if err != nil || !ok {
			return incidentSupersede, err
		}
		return incidentSend, nil
	}
	dedup, open, ok := inc.tracker.IncidentEvent(r.body)
	if !ok {
		return incidentSend, nil
	}
	gh := r.base.GroupKey
	id, state, found, err := tx.PagerDutyIncidentAtDest(ctx, r.cp.ID, r.integ.UID, gh, inc.dest)
	if err != nil {
		return incidentSend, err
	}
	if !open {
		if !found {
			return incidentSupersede, nil
		}
		inc.row = id
		return incidentSend, nil
	}
	switch {
	case !found:
		nid, err := core.NewID()
		if err != nil {
			return incidentSend, fmt.Errorf("notify: incident id: %w", err)
		}
		return incidentSend, tx.InsertPagerDutyIncident(ctx, store.PagerDutyIncident{ID: nid, CP: r.cp.ID, UID: r.integ.UID, GroupKey: r.n.GroupKey,
			GroupHash: gh, Dedup: dedup, Dest: inc.dest})
	case state == "orphaned":
		return incidentSend, tx.AdoptPagerDutyIncident(ctx, id)
	case state == "resolving":
		return incidentHold, nil
	}
	return incidentSend, nil
}

// incidentFinalise runs in the finalise's transaction once the job moved (rows > 0): a delivered
// resolve deletes its row; a bound resolve's end (delivered, failed or expired, not a retry)
// deletes its row while it still owes the job. A retained routing key the row owned is deleted
// with it.
func (r *job) incidentFinalise(ctx context.Context, tx *store.OrgTx, o Outcome, retrying bool) error {
	inc := r.inc
	if inc == nil || inc.row == uuid.Nil {
		return nil
	}
	var job *uuid.UUID
	switch {
	case inc.bound && retrying:
		return nil
	case inc.bound:
		id := r.j.ID
		job = &id
	case o.Kind != KindOK:
		return nil
	}
	retained, err := tx.DeletePagerDutyIncident(ctx, inc.row, job)
	if err != nil || retained == nil {
		return err
	}
	return r.w.o.Secrets.DeleteRetained(ctx, tx, core.Actor{Kind: core.ActorSystem}, *retained)
}

// OrphanIncidents queues, in tx, a resolve bound to each open row's recorded destination, due
// after delay, and marks the row owed by it (#754). fencing is the writer's fence (0 outside the
// alerting lease).
func OrphanIncidents(ctx context.Context, tx *store.OrgTx, rows []store.PagerDutyOpen, delay time.Duration, fencing int64) error {
	for _, row := range rows {
		nt, ok := Lookup("pagerduty")
		it, tracked := nt.(IncidentTracker)
		if !ok || !tracked {
			return errors.New("notify: no incident tracker registered")
		}
		body, err := it.ResolveBody(row.Dedup)
		if err != nil {
			return fmt.Errorf("notify: resolve body: %w", err)
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("notify: job id: %w", err)
		}
		n := model.Notification{V: 1, GroupKey: row.GroupKey, Status: "resolved", RouteID: "", Reason: BoundResolveReason, RoutePath: []string{},
			GroupLabels: map[string]string{}, CommonLabels: map[string]string{}, CommonAnnotations: map[string]string{}, Alerts: []Alert{},
			Bound: &model.BoundResolve{Incident: row.ID}}
		payload, err := json.Marshal(n)
		if err != nil {
			return fmt.Errorf("notify: bound payload: %w", err)
		}
		h := sha256.New()
		h.Write([]byte("pulsus-dash bound resolve v1\x00"))
		h.Write(row.ID[:])
		h.Write(id[:])
		var key [32]byte
		copy(key[:], h.Sum(nil))
		sum := sha256.Sum256(body)
		if err := tx.OrphanPagerDutyIncident(ctx, row.ID, id); err != nil {
			return err
		}
		if err := tx.EnqueueBoundResolve(ctx, store.BoundResolveJob{ID: id, IdemKey: key, ContactPointID: row.CP, IntegrationUID: row.UID, Delay: delay,
			MaxAttempts: boundMaxAttempts, TimeoutMs: boundTimeoutMs, Lifetime: BoundResolveLifetime, Fencing: fencing, Payload: payload,
			Body: body, BodyHash: sum[:]}); err != nil {
			return err
		}
	}
	return nil
}
