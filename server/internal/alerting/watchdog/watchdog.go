package watchdog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// passBudget bounds one pass over every organisation (plan #577 §4.3: every organisation fits in
// one 25 s pass).
const passBudget = 25 * time.Second

// msgNotSent is the worker's reason for a job not sent within its lifetime: ExpireOverdue writes
// the same, so every release reads the expiry as its own.
const msgNotSent = "not sent within delivery lifetime"

// Options configure a Watchdog.
type Options struct {
	DB *store.Db
	// Bootstrap is the bootstrap organisation: the only one paged for no_leader.
	Bootstrap core.OrgID
	// DeliveryEnabled is alerting.delivery.enabled: without it the watchdog detects and records,
	// and enqueues nothing.
	DeliveryEnabled bool
	// PublicURL is server.public_url (the meta notifications' Message-ID domain).
	PublicURL string
	// Every is the pass interval (0: Every); MinRevisit the skip window of an organisation another
	// replica checked (0: MinRevisit).
	Every, MinRevisit time.Duration
	Logger            *slog.Logger
	Registerer        prometheus.Registerer
}

// Watchdog is one replica's pipeline watchdog. Pass may be called concurrently with another
// replica's; within one replica Run calls it from one goroutine.
type Watchdog struct {
	o     Options
	log   *slog.Logger
	m     *metrics
	hooks hooks
}

// hooks are itest hooks; nil in production.
type hooks struct {
	// afterInput runs inside an organisation's transaction once its input is read.
	afterInput func(ctx context.Context, org core.OrgID)
}

// New returns a watchdog over o.DB, registering its metrics on o.Registerer (none when nil).
func New(o Options) (*Watchdog, error) {
	if o.DB == nil {
		return nil, errors.New("watchdog: no database")
	}
	if o.Every <= 0 {
		o.Every = Every
	}
	if o.MinRevisit <= 0 {
		o.MinRevisit = MinRevisit
	}
	logger := o.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	m, err := newMetrics(o.Registerer)
	if err != nil {
		return nil, fmt.Errorf("watchdog: metrics: %w", err)
	}
	return &Watchdog{o: o, log: logger, m: m}, nil
}

// Run passes now and every Every until ctx ends. A failed pass is counted and logged; the next
// one runs on schedule.
func (w *Watchdog) Run(ctx context.Context) {
	t := time.NewTicker(w.o.Every)
	defer t.Stop()
	for {
		if err := w.Pass(ctx); err != nil && ctx.Err() == nil {
			w.log.Warn("alerting_watchdog_failed", "error", err.Error())
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// Pass stamps the leader's vacancy and visits every organisation once, within 25 s. An
// organisation another replica holds, or checked less than MinRevisit ago, is skipped. It returns
// the first error; the other organisations are still visited.
func (w *Watchdog) Pass(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, passBudget)
	defer cancel()
	var first error
	fail := func(err error) {
		if first == nil {
			first = err
		}
	}
	if _, err := w.o.DB.MarkLeaderVacancy(ctx); err != nil {
		fail(err)
	}
	orgs, err := w.o.DB.AlertingOrgIDs(ctx)
	if err != nil {
		fail(err)
	}
	for _, org := range orgs {
		if ctx.Err() != nil {
			fail(ctx.Err())
			break
		}
		if err := w.visit(ctx, org); err != nil {
			w.log.Warn("alerting_watchdog_org_failed", "org", org.String(), "error", err.Error())
			fail(fmt.Errorf("watchdog: organisation %s: %w", org, err))
		}
	}
	if first != nil {
		w.m.passes.WithLabelValues("error").Inc()
		return first
	}
	w.m.passes.WithLabelValues("ok").Inc()
	w.m.lastPass.Set(float64(time.Now().UnixNano()) / 1e9)
	return nil
}

// pass is one organisation's visit, inside its transaction.
type pass struct {
	w     *Watchdog
	tx    *store.OrgTx
	org   core.OrgID
	now   time.Time
	rows  []Row
	lanes map[[2]string]Lane // by (fallback uid, integration uid)
	sent  map[[2]string][]Sent
	// stats for the metrics, counted after the commit
	enqueued, delivered, failed, self int
	blocked                           string
}

func laneKey(fallback, integration string) [2]string { return [2]string{fallback, integration} }

// visit runs one organisation's pass in one transaction (plan #577 §4.2): lock, settle, detect,
// record, decide and enqueue, clean up, finish.
func (w *Watchdog) visit(ctx context.Context, org core.OrgID) error {
	var p *pass
	err := w.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		p = &pass{w: w, tx: tx, org: org}
		return p.run(ctx)
	})
	if err != nil || p == nil {
		return err
	}
	w.m.notifications.WithLabelValues(outcomeEnqueued).Add(float64(p.enqueued))
	w.m.notifications.WithLabelValues(outcomeDelivered).Add(float64(p.delivered))
	w.m.notifications.WithLabelValues(outcomeFailed).Add(float64(p.failed))
	w.m.notifications.WithLabelValues(outcomeSelf).Add(float64(p.self))
	if p.blocked != "" {
		w.m.notifications.WithLabelValues(p.blocked).Inc()
	}
	return nil
}

func (p *pass) run(ctx context.Context) error {
	tx := p.tx
	st, ok, err := tx.LockPipelineOrg(ctx)
	if err != nil || !ok {
		return err // another replica holds the organisation
	}
	if st.CheckedAt != nil {
		gap := st.Now.Sub(*st.CheckedAt)
		if gap < p.w.o.MinRevisit {
			return nil
		}
		p.w.m.visitGap.Observe(gap.Seconds())
	}
	p.now = st.Now
	if err := p.settle(ctx); err != nil {
		return err
	}
	in, cps, err := p.input(ctx)
	if err != nil {
		return err
	}
	if p.w.hooks.afterInput != nil {
		p.w.hooks.afterInput(ctx, p.org)
	}
	for _, r := range Reconcile(p.rows, Detect(in), p.now) {
		if err := tx.UpsertPipelineAlert(ctx, toStoreRow(r)); err != nil {
			return err
		}
		i := slices.IndexFunc(p.rows, func(x Row) bool { return x.Key == r.Key })
		if i >= 0 {
			p.rows[i] = r
		} else {
			p.rows = append(p.rows, r)
		}
	}
	fallback, err := p.lanesFor(ctx, st.FallbackUID, cps)
	if err != nil {
		return err
	}
	if err := p.cleanup(ctx); err != nil {
		return err
	}
	if err := tx.PrunePipelineHealth(ctx, OutcomeKeep); err != nil {
		return err
	}
	return tx.FinishPipelineOrg(ctx, fallback, p.blocked)
}

// settle expires the lanes' overdue unclaimed jobs, then reads the lanes and what their receivers
// hold and applies every settled outcome (plan #577 §3.4 ExpireOverdue, SettleLane).
func (p *pass) settle(ctx context.Context) error {
	tx := p.tx
	locked, err := tx.LockLaneJobs(ctx)
	if err != nil {
		return err
	}
	for id := range locked {
		if _, err := tx.ExpireOverdueJob(ctx, id, msgNotSent); err != nil {
			return err
		}
	}
	rows, err := tx.PipelineLanes(ctx)
	if err != nil {
		return err
	}
	sent, err := tx.PipelineSent(ctx)
	if err != nil {
		return err
	}
	p.sent = map[[2]string][]Sent{}
	for _, s := range sent {
		k := laneKey(s.FallbackUID, s.IntegrationUID)
		p.sent[k] = append(p.sent[k], Sent{Key: Key{core.PipelineKind(s.Kind), s.Subject}, State: s.State, DeliveredAt: s.DeliveredAt})
	}
	p.lanes = map[[2]string]Lane{}
	for _, r := range rows {
		l, err := fromStoreLane(r)
		if err != nil {
			return err
		}
		k := laneKey(l.FallbackUID, l.IntegrationUID)
		if !l.Outstanding() || l.JobOutcome == "" {
			p.lanes[k] = l
			continue
		}
		switch l.JobOutcome {
		case "delivered":
			p.delivered++
		default:
			p.failed++
		}
		settled, ups := Settle(l, p.sent[k])
		for _, u := range ups {
			if err := tx.UpsertSent(ctx, store.PipelineSentRow{FallbackUID: l.FallbackUID, IntegrationUID: l.IntegrationUID, Kind: string(u.Kind),
				Subject: u.Subject, State: u.State, DeliveredAt: u.DeliveredAt}); err != nil {
				return err
			}
			p.sent[k] = upsertSent(p.sent[k], u)
		}
		if settled.Retired {
			if err := tx.DeleteLane(ctx, l.FallbackUID, l.IntegrationUID); err != nil {
				return err
			}
			delete(p.sent, k)
			continue
		}
		if err := tx.UpsertLane(ctx, toStoreLane(settled)); err != nil {
			return err
		}
		p.lanes[k] = settled
	}
	return nil
}

func upsertSent(list []Sent, s Sent) []Sent {
	if i := slices.IndexFunc(list, func(x Sent) bool { return x.Key == s.Key }); i >= 0 {
		list[i] = s
		return list
	}
	return append(list, s)
}

// integration is one element of contact_points.integrations as the watchdog needs it.
type integration struct {
	UID      string `json:"uid"`
	Kind     string `json:"kind"`
	Disabled bool   `json:"disabled"`
}

// input reads the organisation's detection input and its alert rows, in the pass's transaction.
func (p *pass) input(ctx context.Context) (OrgInput, []store.PipelineContactPoint, error) {
	tx := p.tx
	in := OrgInput{Now: p.now, Bootstrap: p.org == p.w.o.Bootstrap, DeliveryEnabled: p.w.o.DeliveryEnabled, Firing: map[Key]bool{}}
	leader, err := tx.PipelineLeader(ctx)
	if err != nil {
		return in, nil, err
	}
	in.Leader = LeaderInput{Live: leader.Live, Token: leader.Token, Gap: leader.Gap}
	p.w.m.leaderGap.Set(leader.Gap.Seconds())
	rules, err := tx.PipelineRules(ctx)
	if err != nil {
		return in, nil, err
	}
	for _, r := range rules {
		in.Rules = append(in.Rules, RuleInput{ID: r.ID, UID: r.UID, Paused: r.Paused, Interval: parseInterval(r.Interval),
			LastEvalAt: deref(r.LastEvalAt), CreatedAt: deref(r.CreatedAt), ResumedAt: deref(r.ResumedAt)})
	}
	d, err := tx.PipelineDispatch(ctx)
	if err != nil {
		return in, nil, err
	}
	in.OutboxOldest = deref(d.OutboxOldest)
	in.Flush = FlushInput{Capable: d.Capable, Token: d.Token, ProgressAt: deref(d.ProgressAt)}
	cps, err := tx.PipelineContactPoints(ctx)
	if err != nil {
		return in, nil, err
	}
	cons, outs, err := tx.PipelineIntegrationHealth(ctx)
	if err != nil {
		return in, nil, err
	}
	for _, cp := range cps {
		var integs []integration
		if json.Unmarshal(cp.Integrations, &integs) != nil {
			continue
		}
		for _, i := range integs {
			if i.Disabled {
				continue
			}
			ref := store.IntegrationRef{ContactPoint: cp.ID, UID: i.UID}
			in.Integrations = append(in.Integrations, IntegrationInput{ContactPointUID: cp.UID, ContactPointName: cp.Name, IntegrationUID: i.UID,
				Consecutive: cons[ref], Outcomes: outs[ref]})
		}
	}
	rows, err := tx.PipelineAlerts(ctx)
	if err != nil {
		return in, nil, err
	}
	p.rows = p.rows[:0]
	for _, r := range rows {
		row := Row{Key: Key{core.PipelineKind(r.Kind), r.Subject}, State: r.State, Since: r.Since, ClearSince: r.ClearSince, ResolvedAt: r.ResolvedAt,
			Detail: r.Detail}
		p.rows = append(p.rows, row)
		if row.State == StateFiring {
			in.Firing[row.Key] = true
		}
	}
	return in, cps, nil
}

// lanesFor retires the lanes of a fallback that is no longer the live one (or of an integration
// it no longer has), and decides and enqueues each usable integration's lane of the live
// fallback (plan #577 §4.2). It returns the fallback uid the lanes now belong to ("" none).
func (p *pass) lanesFor(ctx context.Context, recorded string, cps []store.PipelineContactPoint) (string, error) {
	var fb *store.PipelineContactPoint
	for i := range cps {
		if cps[i].IsFallback && (fb == nil || cps[i].UID < fb.UID) {
			fb = &cps[i]
		}
	}
	var integs []integration
	fbUID := ""
	if fb != nil {
		fbUID = fb.UID
		if err := json.Unmarshal(fb.Integrations, &integs); err != nil {
			integs = nil
		}
	}
	has := map[string]bool{}
	for _, i := range integs {
		has[i.UID] = true
	}
	// Retire every lane that is not the live fallback's (or whose integration is gone): deleted at
	// once when nothing is outstanding, else after its job settles. A retired lane never enqueues.
	for k, l := range p.lanes {
		if l.FallbackUID == fbUID && has[l.IntegrationUID] {
			continue
		}
		if !l.Outstanding() {
			if err := p.tx.DeleteLane(ctx, l.FallbackUID, l.IntegrationUID); err != nil {
				return "", err
			}
			delete(p.lanes, k)
			delete(p.sent, k)
			continue
		}
		if !l.Retired {
			l.Retired = true
			if err := p.tx.UpsertLane(ctx, toStoreLane(l)); err != nil {
				return "", err
			}
			p.lanes[k] = l
		}
	}
	if fb == nil {
		p.blocked = outcomeNoFallback
		return "", nil
	}
	var usable []int
	for idx, i := range integs {
		if !i.Disabled {
			usable = append(usable, idx)
		}
	}
	if len(usable) == 0 {
		p.blocked = outcomeNoDestination
		return fbUID, nil
	}
	if recorded != fbUID && recorded != "" {
		p.w.log.Info("alerting_watchdog_fallback_changed", "org", p.org.String(), "from", recorded, "to", fbUID)
	}
	for _, r := range p.rows {
		if isSelf(Lane{FallbackUID: fbUID}, r.Key) && r.State == StateFiring {
			p.self++
		}
	}
	if !p.w.o.DeliveryEnabled {
		return fbUID, nil
	}
	for _, idx := range usable {
		k := laneKey(fbUID, integs[idx].UID)
		l, ok := p.lanes[k]
		if !ok {
			l = Lane{FallbackUID: fbUID, IntegrationUID: integs[idx].UID}
		}
		if l.Retired {
			continue // reselected while its old job is outstanding: wait for it to settle
		}
		plan := DecideLane(l, p.rows, p.sent[k], p.now)
		if !plan.Send {
			continue
		}
		done, err := p.enqueue(ctx, fb.ID, l, plan)
		if err != nil {
			return "", err
		}
		if !done {
			break // the fallback changed under the pass: nothing more for it
		}
	}
	return fbUID, nil
}

// delivery is a contact point's delivery settings; absent members take T16-014's defaults.
type delivery struct {
	Retries        *int `json:"retries"`
	TimeoutSeconds *int `json:"timeoutSeconds"`
}

// enqueue re-reads the fallback FOR SHARE and, while it is still the live fallback with the lane's
// integration enabled, enqueues the plan's job and records it on the lane. It reports false when
// the fallback is no longer the live one (nothing was enqueued).
func (p *pass) enqueue(ctx context.Context, fbID uuid.UUID, l Lane, plan LanePlan) (bool, error) {
	share, err := p.tx.FallbackForShare(ctx, fbID)
	if err != nil {
		return false, err
	}
	if !share.Found || !share.IsFallback || share.Deleted {
		return false, nil
	}
	var integs []integration
	if json.Unmarshal(share.Integrations, &integs) != nil {
		return false, nil
	}
	idx := slices.IndexFunc(integs, func(i integration) bool { return i.UID == l.IntegrationUID })
	if idx < 0 || integs[idx].Disabled {
		return true, nil // this integration is gone or disabled now; the others may still go
	}
	maxAttempts, timeoutMs := int64(6), int64(10000)
	var dl delivery
	if json.Unmarshal(share.Delivery, &dl) == nil {
		if dl.Retries != nil {
			maxAttempts = int64(min(max(*dl.Retries, 0), 10)) + 1
		}
		if dl.TimeoutSeconds != nil {
			timeoutMs = int64(min(max(*dl.TimeoutSeconds, 1), 30)) * 1000
		}
	}
	job, err := core.NewID()
	if err != nil {
		return false, fmt.Errorf("watchdog: job id: %w", err)
	}
	lineage, err := uuid.NewRandom()
	if err != nil {
		return false, fmt.Errorf("watchdog: lineage id: %w", err)
	}
	next, key := Prepare(l, plan, p.org, job, lineage)
	payload, err := json.Marshal(BuildNotification(plan, next.FirstKey, email.MsgDomain(p.w.o.PublicURL)))
	if err != nil {
		return false, fmt.Errorf("watchdog: payload: %w", err)
	}
	ix := int16(min(idx, 1<<15-1)) // #nosec G115 -- bounded above
	n, err := p.tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: job, IdemKey: notify.JobKey(key[:], idx), ContactPointID: fbID,
		IntegrationUID: l.IntegrationUID, IntegrationIdx: ix, IntegrationKind: integs[idx].Kind, Kind: "notification", MaxAttempts: maxAttempts,
		TimeoutMs: timeoutMs, Lifetime: JobLifetime, Fencing: 0, Payload: payload}})
	if err != nil {
		return false, err
	}
	if n != 1 {
		return false, fmt.Errorf("watchdog: meta job key %x already enqueued", key[:8])
	}
	if err := p.tx.UpsertLane(ctx, toStoreLane(next)); err != nil {
		return false, err
	}
	p.lanes[laneKey(next.FallbackUID, next.IntegrationUID)] = next
	p.enqueued++
	p.w.log.Info("alerting_meta_enqueued", "org", p.org.String(), "integration", l.IntegrationUID, "reason", plan.Reason, "status", plan.Status,
		"members", len(plan.Members), "left", plan.Left, "seq", next.Seq)
	return true, nil
}

// cleanup deletes the resolved rows no receiver is owed (none held firing by any lane, retired ones
// included, and none in an outstanding job) once they resolved more than ResolvedKeep ago (the
// status route lists them until then); then forgets the resolutions held of rows now gone.
func (p *pass) cleanup(ctx context.Context) error {
	owed := map[Key]bool{}
	for _, list := range p.sent {
		for _, s := range list {
			if s.State == StateFiring {
				owed[s.Key] = true
			}
		}
	}
	for _, l := range p.lanes {
		for _, m := range l.JobMembers {
			owed[Key{m.Kind, m.Subject}] = true
		}
	}
	kept := p.rows[:0]
	for _, r := range p.rows {
		if r.State == StateResolved && !owed[r.Key] && r.ResolvedAt != nil && p.now.Sub(*r.ResolvedAt) > ResolvedKeep {
			if err := p.tx.DeletePipelineAlert(ctx, string(r.Kind), r.Subject); err != nil {
				return err
			}
			continue
		}
		kept = append(kept, r)
	}
	p.rows = kept
	return p.tx.PruneResolvedSent(ctx)
}

func deref(t *time.Time) time.Time {
	if t == nil {
		return time.Time{}
	}
	return *t
}

// parseInterval reads a rule interval ("30s", "5m", "1h"); 0 when it does not parse.
func parseInterval(s string) time.Duration {
	if len(s) < 2 {
		return 0
	}
	n, err := strconv.ParseInt(s[:len(s)-1], 10, 64)
	if err != nil || n <= 0 {
		return 0
	}
	switch s[len(s)-1] {
	case 's':
		return time.Duration(n) * time.Second
	case 'm':
		return time.Duration(n) * time.Minute
	case 'h':
		return time.Duration(n) * time.Hour
	}
	return 0
}

func toStoreRow(r Row) store.PipelineAlertRow {
	return store.PipelineAlertRow{Kind: string(r.Kind), Subject: r.Subject, State: r.State, Since: r.Since, ClearSince: r.ClearSince,
		ResolvedAt: r.ResolvedAt, Detail: r.Detail}
}

func fromStoreLane(r store.PipelineLaneRow) (Lane, error) {
	l := Lane{FallbackUID: r.FallbackUID, IntegrationUID: r.IntegrationUID, Retired: r.Retired, Lineage: r.Lineage, Seq: r.Seq,
		FirstKey: r.FirstKey, JobID: r.JobID, JobOutcome: r.JobOutcome, JobDoneAt: deref(r.JobDoneAt), LastSentAt: r.LastSentAt}
	if len(r.JobMembers) > 0 {
		if err := json.Unmarshal(r.JobMembers, &l.JobMembers); err != nil {
			return l, fmt.Errorf("watchdog: lane members: %w", err)
		}
	}
	return l, nil
}

func toStoreLane(l Lane) store.PipelineLaneRow {
	r := store.PipelineLaneRow{FallbackUID: l.FallbackUID, IntegrationUID: l.IntegrationUID, Retired: l.Retired, Lineage: l.Lineage, Seq: l.Seq,
		FirstKey: l.FirstKey, JobID: l.JobID, JobOutcome: l.JobOutcome, LastSentAt: l.LastSentAt}
	if l.JobID != nil {
		r.JobMembers, _ = json.Marshal(l.JobMembers) //nolint:errchkjson // a slice of plain structs
		if l.JobMembers == nil {
			r.JobMembers = []byte("[]")
		}
	}
	if !l.JobDoneAt.IsZero() {
		at := l.JobDoneAt
		r.JobDoneAt = &at
	}
	return r
}
