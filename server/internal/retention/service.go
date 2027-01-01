// Package retention is the per-organisation retention class service (#641, T11-009, T11-010):
// reading and changing an organisation's class per domain, and the converge job that purges and
// moves its rows of earlier classes.
package retention

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The converge job's bounds (plan #641 §4.4, §8): rows per batch (job keys for the notification
// jobs unit, each a log row and its members), batches per (policy, unit) visit, and the whole
// run's budget. A held leaf whose policy change is older than heldAlertAge is logged as an error.
const (
	defaultBatch    = 10000
	defaultJobBatch = 1000
	defaultQuota    = 20
	defaultBudget   = 30 * time.Minute
	heldAlertAge    = 7 * 24 * time.Hour
	// maxGoing is how far the entries are counted that a shorter class of the audit log would hide.
	maxGoing = 1_000_000
	unitJobs = "notification_jobs"
)

// Service reads and changes retention policies and converges their rows.
type Service struct {
	db       *store.Db
	logger   *slog.Logger
	m        *Metrics
	batch    int
	jobBatch int
	quota    int
	budget   time.Duration
}

// New returns the service over db. The gauges are registered on reg (nil: none); a registration
// failure is logged and the gauges stay unregistered.
func New(db *store.Db, logger *slog.Logger, reg prometheus.Registerer) *Service {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	m, err := newMetrics(reg)
	if err != nil {
		logger.Error("retention_metrics_unregistered", "error", err.Error())
	}
	return &Service{db: db, logger: logger, m: m, batch: defaultBatch, jobBatch: defaultJobBatch, quota: defaultQuota, budget: defaultBudget}
}

func domainNames() []string {
	out := make([]string, len(core.RetentionDomains))
	for i, s := range core.RetentionDomains {
		out[i] = string(s.Domain)
	}
	return out
}

func policyOf(r store.RetentionRow) core.RetentionPolicy {
	p := core.RetentionPolicy{Domain: core.RetentionDomain(r.Domain), Class: r.Class, Floor: r.Floor.UTC()}
	if !r.ChangedAt.IsZero() {
		at := r.ChangedAt.UTC()
		p.ChangedAt = &at
		p.Converging = r.ConvergedAt == nil
	}
	if r.BackUntil != nil {
		until := r.BackUntil.UTC()
		p.BackUntil = &until
	}
	return p
}

// Get returns the organisation's policy of every domain, in the order of core.RetentionDomains.
func (s *Service) Get(ctx context.Context, rc *core.RequestCtx) ([]core.RetentionPolicy, error) {
	var out []core.RetentionPolicy
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		rows, err := tx.RetentionPolicies(ctx, domainNames())
		if err != nil {
			return err
		}
		out = make([]core.RetentionPolicy, 0, len(rows))
		for _, r := range rows {
			out = append(out, policyOf(r))
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("retention: get policies: %w", err)
	}
	return out, nil
}

// Set changes the organisation's class of domain d (plan #641 §4.1): validated first (no I/O),
// then in one transaction the policy row is created at the default if absent and locked; the same
// class writes nothing (changed false); otherwise the class changes, the maintenance creates the
// class's leaves, and the change is audited, all before the commit, from which every binary's
// reads use the new floor.
//
// A shorter class of the audit log needs the confirm of the *core.RetentionConfirmError that it is without, which says what would go; nothing is written. One of another class, or of
// more than a day ago, is refused again; for a class that is longer than the one now by a *core.RetentionChangedError, as nobody was asked about that. It hides that at once, and for
// core.AuditRetentionBack nothing of it is dropped and a longer class brings it back.
func (s *Service) Set(ctx context.Context, rc *core.RequestCtx, d core.RetentionDomain, class int64, confirm string) (core.RetentionPolicy, bool, error) {
	spec, err := core.RetentionSpec(d)
	if err != nil {
		return core.RetentionPolicy{}, false, err
	}
	if err := spec.CheckClass(class); err != nil {
		return core.RetentionPolicy{}, false, err
	}
	var p core.RetentionPolicy
	var from int64
	changed := false
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.EnsureRetentionPolicy(ctx, string(d), spec.Default); err != nil {
			return err
		}
		cur, err := tx.LockRetentionPolicy(ctx, string(d))
		if err != nil {
			return err
		}
		if cur.Class == class {
			p = policyOf(cur)
			return nil
		}
		from = cur.Class
		if of, _, _ := strings.Cut(confirm, "@"); d == core.RetentionAudit && class > from && confirm != "" && of != strconv.FormatInt(from, 10) {
			return &core.RetentionChangedError{Class: from}
		}
		if d == core.RetentionAudit && class < from {
			floor, _, err := tx.AuditEntriesGoing(ctx, class, 0)
			if err != nil {
				return err
			}
			if !confirms(confirm, from, floor) {
				_, n, err := tx.AuditEntriesGoing(ctx, class, maxGoing+1)
				if err != nil {
					return err
				}
				return &core.RetentionConfirmError{Confirm: confirmOf(from, floor), Floor: floor.UTC(), Entries: min(n, maxGoing), More: n > maxGoing}
			}
		}
		row, err := setClass(ctx, tx, d, class, rc.Actor.ID)
		if err != nil {
			return err
		}
		diff, err := json.Marshal(map[string]int64{"from": from, "to": class})
		if err != nil {
			return fmt.Errorf("retention: audit diff: %w", err)
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("retention: new audit id: %w", err)
		}
		if _, err := tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: row.ChangedAt, Actor: rc.Actor, Action: "retention_policy.update",
			ResourceKind: "retention_policy", ResourceID: string(d), RequestID: rc.RequestID, Diff: diff}); err != nil {
			return err
		}
		p, changed = policyOf(row), true
		return nil
	})
	if err != nil {
		return core.RetentionPolicy{}, false, fmt.Errorf("retention: set %s: %w", d, err)
	}
	if changed {
		s.logger.InfoContext(ctx, "retention_policy_changed", "org", rc.Org.String(), "domain", string(d), "from", from, "to", class,
			"request_id", rc.RequestID)
	}
	return p, changed, nil
}

// confirmOf names what a person was shown before they shorten the audit log: the class that it has, and the floor that it would get.
func confirmOf(from int64, floor time.Time) string {
	return fmt.Sprintf("%d@%d", from, floor.UnixMilli())
}

// confirms is whether confirm is of that class and, as the floor moves on with time, of a floor less than a day from this one.
func confirms(confirm string, from int64, floor time.Time) bool {
	class, at, _ := strings.Cut(confirm, "@")
	ms, err := strconv.ParseInt(at, 10, 64)
	return err == nil && class == strconv.FormatInt(from, 10) && floor.Sub(time.UnixMilli(ms)).Abs() < 24*time.Hour
}

// setClass changes the class: of an alerting domain with the partitions for it, of the audit log while none are dropped.
func setClass(ctx context.Context, tx *store.OrgTx, d core.RetentionDomain, class int64, by uuid.UUID) (store.RetentionRow, error) {
	if d == core.RetentionAudit {
		if err := tx.LockAuditPartitions(ctx); err != nil {
			return store.RetentionRow{}, err
		}
		return tx.SetAuditRetention(ctx, class, by)
	}
	row, err := tx.SetRetentionClass(ctx, string(d), class, by)
	if err != nil {
		return row, err
	}
	_, err = tx.MaintainAlertingPartitions(ctx)
	return row, err
}

// ConvergeReport is one Converge run: the organisations and (policy, unit) pairs visited, the
// policies marked converged, and the rows purged and moved.
type ConvergeReport struct {
	Orgs, Pairs, Converged int
	Purged, Moved          int64
}

func (r *ConvergeReport) add(o ConvergeReport) {
	r.Pairs += o.Pairs
	r.Converged += o.Converged
	r.Purged += o.Purged
	r.Moved += o.Moved
}

// Converge runs rounds over every (policy, unit) pair, least recently worked first, until a round
// purges and moves nothing or the budget (30 min) ends (plan #641 §4.4). Each pair's visit runs
// at most quota batches and then yields; a failed batch is logged and the pair goes to the back of
// the rotation. A policy is marked converged, and audited once, when every unit was found clean
// under its current version. It then sets the pending-age gauge and logs the run.
func (s *Service) Converge(ctx context.Context) (ConvergeReport, error) {
	rctx, cancel := context.WithTimeout(ctx, s.budget)
	defer cancel()
	var rep ConvergeReport
	orgs := map[core.OrgID]bool{}
	for rctx.Err() == nil {
		r, err := s.round(rctx, orgs)
		rep.add(r)
		if err != nil {
			if rctx.Err() != nil && ctx.Err() == nil {
				break // the budget ended; the rest waits for the next run
			}
			return rep, err
		}
		if r.Purged+r.Moved == 0 {
			break
		}
	}
	rep.Orgs = len(orgs)
	if err := ctx.Err(); err != nil {
		return rep, err
	}
	if _, err := s.pendingAge(ctx); err != nil {
		s.logger.ErrorContext(ctx, "retention_pending_age_failed", "error", err.Error())
	}
	s.logger.InfoContext(ctx, "retention converged", "orgs", rep.Orgs, "pairs", rep.Pairs, "converged", rep.Converged,
		"purged", rep.Purged, "moved", rep.Moved)
	return rep, nil
}

// round visits every pending pair once.
func (s *Service) round(ctx context.Context, orgs map[core.OrgID]bool) (ConvergeReport, error) {
	var rep ConvergeReport
	work, err := s.db.RetentionPending(ctx)
	if err != nil {
		return rep, fmt.Errorf("retention: pending: %w", err)
	}
	for _, w := range work {
		if err := ctx.Err(); err != nil {
			return rep, err
		}
		spec, err := core.RetentionSpec(w.Domain)
		if err != nil {
			continue
		}
		orgs[w.Org] = true
		rep.Pairs++
		p, m := s.visit(ctx, w)
		rep.Purged += p
		rep.Moved += m
		if !w.Converged && s.mark(ctx, w, spec) {
			rep.Converged++
		}
	}
	return rep, nil
}

// visit runs up to quota batches of one pair; a failed batch is logged and recorded as a visit.
func (s *Service) visit(ctx context.Context, w store.RetentionWork) (purged, moved int64) {
	batch := s.batch
	if w.Unit == unitJobs {
		batch = s.jobBatch
	}
	for used := 0; used < s.quota; used++ {
		var p, m int64
		err := s.db.Tx(ctx, w.Org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			p, m, _, err = tx.ConvergeRetention(ctx, w.Unit, batch)
			return err
		})
		if err != nil {
			if ctx.Err() != nil {
				return purged, moved
			}
			s.logger.ErrorContext(ctx, "retention_converge_failed", "org", w.Org.String(), "domain", string(w.Domain), "unit", w.Unit,
				"error", err.Error())
			if terr := s.db.Tx(ctx, w.Org, func(ctx context.Context, tx *store.OrgTx) error {
				return tx.TouchRetentionProgress(ctx, string(w.Domain), w.Unit)
			}); terr != nil {
				s.logger.ErrorContext(ctx, "retention_progress_failed", "org", w.Org.String(), "domain", string(w.Domain), "unit", w.Unit,
					"error", terr.Error())
			}
			return purged, moved
		}
		purged += p
		moved += m
		if p+m == 0 {
			break
		}
	}
	return purged, moved
}

// mark marks the pair's policy converged when every unit is clean under its version, and audits
// it once (the row's converged_at is set by exactly one transaction).
func (s *Service) mark(ctx context.Context, w store.RetentionWork, spec core.RetentionDomainSpec) bool {
	marked := false
	err := s.db.Tx(ctx, w.Org, func(ctx context.Context, tx *store.OrgTx) error {
		row, ok, err := tx.MarkRetentionConverged(ctx, string(w.Domain), w.ChangedAt, spec.Tables)
		if err != nil || !ok {
			return err
		}
		diff, err := json.Marshal(map[string]int64{"class": row.Class, "moved": row.Moved, "purged": row.Purged})
		if err != nil {
			return fmt.Errorf("retention: audit diff: %w", err)
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("retention: new audit id: %w", err)
		}
		if _, err := tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: time.Now(), Actor: core.Actor{Kind: core.ActorSystem},
			Action: "retention_policy.converge", ResourceKind: "retention_policy", ResourceID: string(w.Domain), Diff: diff}); err != nil {
			return err
		}
		marked = true
		return nil
	})
	if err != nil {
		if ctx.Err() == nil {
			s.logger.ErrorContext(ctx, "retention_converge_failed", "org", w.Org.String(), "domain", string(w.Domain), "unit", w.Unit,
				"error", err.Error())
		}
		return false
	}
	if marked {
		s.logger.InfoContext(ctx, "retention_policy_converged", "org", w.Org.String(), "domain", string(w.Domain))
	}
	return marked
}

// pendingAge reads the age of the oldest unconverged policy change (0 when none) and sets the
// gauge.
func (s *Service) pendingAge(ctx context.Context) (time.Duration, error) {
	work, err := s.db.RetentionPending(ctx)
	if err != nil {
		return 0, fmt.Errorf("retention: pending: %w", err)
	}
	var oldest time.Time
	for _, w := range work {
		if !w.Converged && (oldest.IsZero() || w.ChangedAt.Before(oldest)) {
			oldest = w.ChangedAt
		}
	}
	var age time.Duration
	if !oldest.IsZero() {
		age = max(time.Since(oldest), 0)
	}
	if s.m != nil {
		s.m.pendingAge.Set(age.Seconds())
	}
	return age, nil
}

// RecordHeld records the held and busy leaves of this replica's last alerting maintenance (from
// maintainOnce). Held leaves while a policy change has been converging for more than 7 days are
// logged as the error retention_drop_held (an operator alert: a stuck job or a failing converge).
func (s *Service) RecordHeld(ctx context.Context, held, busy int) {
	if s.m != nil {
		s.m.held.Set(float64(held))
		s.m.busy.Set(float64(busy))
	}
	if held == 0 {
		return
	}
	age, err := s.pendingAge(ctx)
	if err != nil {
		s.logger.ErrorContext(ctx, "retention_pending_age_failed", "error", err.Error())
		return
	}
	if age > heldAlertAge {
		s.logger.ErrorContext(ctx, "retention_drop_held", "held", held, "busy", busy, "pending_age_seconds", int64(age.Seconds()))
	}
}

// RecordAuditHeld records how many expired months of the audit log this replica's last maintenance kept, as the last one before it was more than 2 days ago by the database's clock, or
// ahead of it: either nothing ran, or the clock has jumped. They go once it has run steadily for a day, so an operator has that day to look.
func (s *Service) RecordAuditHeld(ctx context.Context, months int) {
	if s.m != nil {
		s.m.auditHeld.Set(float64(months))
	}
	if months > 0 {
		s.logger.WarnContext(ctx, "audit_drop_waits", "months", months, "hint", "no maintenance for 2 days, or the clock of the database jumped: check it; the months go after a steady day")
	}
}
