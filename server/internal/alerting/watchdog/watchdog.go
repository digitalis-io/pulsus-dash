package watchdog

import (
	"context"
	"crypto/sha256"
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

// PassBudget bounds one pass over every organisation (plan #577 §4.3: every organisation fits in
// one 25 s pass). A pass that runs out resumes, on the next pass, with the organisations attempted
// longest ago.
const PassBudget = 25 * time.Second

// VisitTimeout bounds one organisation's visit. A visit starts only while this much of the pass
// budget remains, so it is never cut short by the visits before it: only an organisation that is
// itself slow times out, and its committed attempt moves it behind the others (#577 review r2 #1).
const VisitTimeout = 10 * time.Second

// msgBeyondLifetime is the worker's reason for an expired job whose send outcome is unknown.
const msgBeyondLifetime = "retry-after beyond delivery lifetime"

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
	// HostLimits is set when alerting.delivery.host_limits is not empty (#633): the bootstrap
	// organisation is paged rate_limits_inactive while they are not enforced.
	HostLimits bool
	// AuditCopy is audit_copy.enabled: the bootstrap organisation, whose log is copied, is paged audit_copy_behind.
	AuditCopy bool
	// AuditCopyStands replaces the constant of that name (0: that).
	AuditCopyStands time.Duration
	// Every is the pass interval (0: Every); MinRevisit the skip window of an organisation another
	// replica checked (0: MinRevisit).
	Every, MinRevisit time.Duration
	// PassBudget bounds one pass (0: PassBudget); VisitTimeout one visit (0: VisitTimeout, at most
	// PassBudget).
	PassBudget, VisitTimeout time.Duration
	Logger                   *slog.Logger
	Registerer               prometheus.Registerer
}

// Watchdog is one replica's pipeline watchdog. Pass may be called concurrently with another
// replica's; within one replica Run calls it from one goroutine.
type Watchdog struct {
	o     Options
	log   *slog.Logger
	m     *metrics
	hooks hooks
	seen  copySeen
}

// copySeen is the mark of the audit log's copy, and since when this server has seen it there with entries that wait; zero: none waited. at is its last look.
type copySeen struct{ mark, since, at time.Time }

// hooks are itest hooks; nil in production.
type hooks struct {
	// afterInput runs inside an organisation's transaction once its input is read.
	afterInput func(ctx context.Context, org core.OrgID)
	// atLock runs in a visit before (true) and after it locks the fallback and the lanes' jobs.
	atLock func(before bool)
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
	if o.AuditCopyStands <= 0 {
		o.AuditCopyStands = AuditCopyStands
	}
	if o.PassBudget <= 0 {
		o.PassBudget = PassBudget
	}
	if o.VisitTimeout <= 0 {
		o.VisitTimeout = VisitTimeout
	}
	o.VisitTimeout = min(o.VisitTimeout, o.PassBudget)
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

// Pass stamps the leader's vacancy and visits every organisation once, the one attempted longest
// ago first, within the pass budget (25 s). A visit starts only while VisitTimeout of the budget
// remains and gets VisitTimeout; the rest wait for the next pass. Each attempt is committed before
// its visit, so an organisation whose visit fails or times out goes behind the others on the next
// pass and is still retried. An organisation another replica holds, or checked less than
// MinRevisit ago, is skipped. It returns the first error; the other organisations are still
// visited.
func (w *Watchdog) Pass(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, w.o.PassBudget)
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
	orgs, err := w.o.DB.PipelineOrgIDs(ctx)
	if err != nil {
		fail(err)
	}
	deadline, _ := ctx.Deadline()
	for i, org := range orgs {
		// The first visit always starts (VisitTimeout may equal the budget).
		if ctx.Err() != nil || (i > 0 && time.Until(deadline) < w.o.VisitTimeout) {
			fail(errPassBudget)
			break
		}
		if err := w.attempt(ctx, org); err != nil {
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

// errPassBudget is a pass that left organisations for the next one.
var errPassBudget = errors.New("watchdog: pass budget spent")

// attempt commits the organisation's visit attempt, then visits it within VisitTimeout. An
// organisation another replica holds is left alone.
func (w *Watchdog) attempt(ctx context.Context, org core.OrgID) error {
	ctx, cancel := context.WithTimeout(ctx, w.o.VisitTimeout)
	defer cancel()
	var held bool
	if err := w.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		held, err = tx.StampPipelineAttempt(ctx)
		return err
	}); err != nil || held {
		return err // held: another replica is visiting it
	}
	return w.visit(ctx, org)
}

// pass is one organisation's visit, inside its transaction.
type pass struct {
	w     *Watchdog
	tx    *store.OrgTx
	org   core.OrgID
	now   time.Time
	rows  []Row
	lanes map[laneID]Lane
	sent  map[laneID][]Sent
	// shared is the fallback contact point locked before the lanes' jobs (uuid.Nil: none); holdsJobs,
	// that at least one of those jobs is locked.
	shared    uuid.UUID
	holdsJobs bool
	// stats for the metrics, counted after the commit
	enqueued, delivered, failed, self int
	gap                               *time.Duration // since the last visit
	blocked                           string
}

// laneID names a lane: the fallback contact point, its generation (a reselection is a new lane) and
// the integration.
type laneID struct {
	uid   string
	gen   int64
	integ string
}

func idOf(l Lane) laneID { return laneID{l.FallbackUID, l.FallbackGen, l.IntegrationUID} }

// errFallbackMoved is a visit that holds jobs and would have to wait for a contact point that it did
// not lock before them (#817): the fallback changed as the visit began.
var errFallbackMoved = errors.New("watchdog: the fallback changed during the visit")

// visitTries is how often a visit starts again after errFallbackMoved.
const visitTries = 3

// visit runs one organisation's pass in one transaction (plan #577 §4.2): lock, settle, detect,
// record, decide and enqueue, clean up, finish. When the fallback moved under it, it rolls back and
// starts again at once, with the new one.
func (w *Watchdog) visit(ctx context.Context, org core.OrgID) error {
	var p *pass
	var err error
	for range visitTries {
		err = w.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			p = &pass{w: w, tx: tx, org: org}
			return p.run(ctx)
		})
		if !errors.Is(err, errFallbackMoved) {
			break
		}
	}
	if err != nil || p == nil {
		return err
	}
	if p.gap != nil {
		w.m.visitGap.Observe(p.gap.Seconds())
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
		p.gap = &gap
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
		i := slices.IndexFunc(p.rows, func(x Row) bool { return x.EKey() == r.EKey() })
		if i >= 0 {
			p.rows[i] = r
		} else {
			p.rows = append(p.rows, r)
		}
	}
	fallback, gen, err := p.lanesFor(ctx, st.FallbackUID, cps)
	if err != nil {
		return err
	}
	if err := p.cleanup(ctx); err != nil {
		return err
	}
	if err := tx.PrunePipelineHealth(ctx, OutcomeKeep); err != nil {
		return err
	}
	return tx.FinishPipelineOrg(ctx, fallback, gen, p.blocked)
}

// settle locks the fallback contact point and then the lanes' jobs, the order of a contact point's save
// (#817), and expires the overdue unclaimed ones, then reads the lanes and what their receivers
// hold and applies every settled outcome (plan #577 §3.4 ExpireOverdue, SettleLane).
func (p *pass) settle(ctx context.Context) error {
	tx := p.tx
	var err error
	if p.w.hooks.atLock != nil {
		p.w.hooks.atLock(true)
		defer p.w.hooks.atLock(false)
	}
	if p.shared, err = tx.ShareFallback(ctx); err != nil {
		return err
	}
	locked, err := tx.LockLaneJobs(ctx)
	if err != nil {
		return err
	}
	p.holdsJobs = len(locked) > 0
	for id := range locked {
		if err := expireOverdue(ctx, tx, id); err != nil {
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
	p.sent = map[laneID][]Sent{}
	for _, s := range sent {
		k := laneID{s.FallbackUID, s.FallbackGen, s.IntegrationUID}
		p.sent[k] = append(p.sent[k], Sent{Key: Key{core.PipelineKind(s.Kind), s.Subject}, Episode: s.Episode, State: s.State,
			DeliveredAt: s.DeliveredAt})
	}
	p.lanes = map[laneID]Lane{}
	for _, r := range rows {
		l, err := fromStoreLane(r)
		if err != nil {
			return err
		}
		k := idOf(l)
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
			if err := tx.UpsertSent(ctx, store.PipelineSentRow{FallbackUID: l.FallbackUID, FallbackGen: l.FallbackGen, Episode: u.Episode,
				IntegrationUID: l.IntegrationUID, Kind: string(u.Kind),
				Subject: u.Subject, State: u.State, DeliveredAt: u.DeliveredAt}); err != nil {
				return err
			}
			p.sent[k] = upsertSent(p.sent[k], u)
		}
		if settled.Retired {
			if err := tx.DeleteLane(ctx, l.FallbackUID, l.FallbackGen, l.IntegrationUID); err != nil {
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
	if i := slices.IndexFunc(list, func(x Sent) bool { return x.EKey() == s.EKey() }); i >= 0 {
		list[i] = s
		return list
	}
	return append(list, s)
}

// integration is one element of contact_points.integrations as the watchdog needs it.
type integration struct {
	UID      string          `json:"uid"`
	Kind     string          `json:"kind"`
	Disabled bool            `json:"disabled"`
	Settings json.RawMessage `json:"settings"`
}

// maxAlerts is the integration's own cap on a notification's alerts (a webhook's maxAlerts; 0
// none).
func (i integration) maxAlerts() int {
	var s struct {
		MaxAlerts int `json:"maxAlerts"`
	}
	_ = json.Unmarshal(i.Settings, &s) // settings that do not decode cap nothing
	return max(s.MaxAlerts, 0)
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
	act, err := tx.Activation(ctx)
	if err != nil {
		return in, nil, err
	}
	in.Limits = LimitsInput{State: act.State, Since: act.Since, NonCapable: act.NonCapable, HostLimits: p.w.o.HostLimits}
	if p.w.o.AuditCopy && in.Bootstrap {
		switch c, err := tx.AuditCopyState(ctx); {
		case err == nil:
			in.Copy = p.w.copyInput(c)
		case !errors.Is(err, core.ErrNotFound): // that is before the copy's first look
			return in, nil, err
		}
	}
	for _, cp := range cps {
		var integs []integration
		if json.Unmarshal(cp.Integrations, &integs) != nil {
			continue
		}
		in.Limits.Configured = in.Limits.Configured || limitsConfigured(cp.Delivery, integs)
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
		row := Row{Key: Key{core.PipelineKind(r.Kind), r.Subject}, Episode: r.Episode, State: r.State, Since: r.Since, ClearSince: r.ClearSince, ResolvedAt: r.ResolvedAt,
			Detail: r.Detail}
		p.rows = append(p.rows, row)
		if row.State == StateFiring {
			in.Firing[row.Key] = true
		}
	}
	return in, cps, nil
}

// copyInput holds the copy of the audit log against what this server saw of it at its looks before.
func (w *Watchdog) copyInput(c store.AuditCopyState) CopyInput {
	out := CopyInput{Since: c.BehindSince(), Why: core.AuditCopyFaultOf(c.Error)}
	if out.Since.IsZero() {
		w.seen = copySeen{}
		return out
	}
	if c.Now.Sub(w.seen.at) > AuditCopyForget { // others have looked meanwhile, and know better
		w.seen = copySeen{}
	}
	out.Moved = !w.seen.since.IsZero() && !w.seen.mark.Equal(c.Last)
	if w.seen.since.IsZero() || out.Moved {
		w.seen = copySeen{mark: c.Last, since: c.Now, at: c.Now}
		return out
	}
	w.seen.at = c.Now
	out.Stands = c.Now.Sub(w.seen.since) >= w.o.AuditCopyStands
	return out
}

// lanesFor retires the lanes that are not the live fallback's current selection (another contact
// point, an earlier generation of the same one, or an integration it no longer has), and decides
// and enqueues each usable integration's lane of the live fallback (plan #577 §4.2). One
// destination and integration has at most one outstanding job, across generations. It returns the
// fallback uid and generation the lanes now belong to ("" none).
func (p *pass) lanesFor(ctx context.Context, recorded string, cps []store.PipelineContactPoint) (string, int64, error) {
	var fb *store.PipelineContactPoint
	for i := range cps {
		if cps[i].IsFallback && (fb == nil || cps[i].UID < fb.UID) {
			fb = &cps[i]
		}
	}
	var integs []integration
	fbUID, fbGen := "", int64(0)
	if fb != nil {
		fbUID, fbGen = fb.UID, fb.FallbackGen
		if err := json.Unmarshal(fb.Integrations, &integs); err != nil {
			integs = nil
		}
	}
	has := map[string]bool{}
	for _, i := range integs {
		has[i.UID] = true
	}
	// Retire every lane that is not the current selection's: deleted at once when nothing is
	// outstanding, else after its job settles. A retired lane never enqueues.
	for k, l := range p.lanes {
		if l.FallbackUID == fbUID && l.FallbackGen == fbGen && has[l.IntegrationUID] {
			continue
		}
		if !l.Outstanding() {
			if err := p.tx.DeleteLane(ctx, l.FallbackUID, l.FallbackGen, l.IntegrationUID); err != nil {
				return "", 0, err
			}
			delete(p.lanes, k)
			delete(p.sent, k)
			continue
		}
		if !l.Retired {
			l.Retired = true
			if err := p.tx.UpsertLane(ctx, toStoreLane(l)); err != nil {
				return "", 0, err
			}
			p.lanes[k] = l
		}
	}
	if fb == nil {
		p.blocked = outcomeNoFallback
		return "", 0, nil
	}
	var usable []int
	for idx, i := range integs {
		if !i.Disabled {
			usable = append(usable, idx)
		}
	}
	if len(usable) == 0 {
		p.blocked = outcomeNoDestination
		return fbUID, fbGen, nil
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
		return fbUID, fbGen, nil
	}
	for _, idx := range usable {
		k := laneID{fbUID, fbGen, integs[idx].UID}
		l, ok := p.lanes[k]
		if !ok {
			l = Lane{FallbackUID: fbUID, FallbackGen: fbGen, IntegrationUID: integs[idx].UID}
		}
		if l.Retired || p.busy(k) {
			continue // an earlier selection's job to this destination is outstanding: wait for it
		}
		l.MaxMembers = integs[idx].maxAlerts()
		plan := DecideLane(l, p.rows, p.sent[k], p.now)
		if !plan.Send {
			continue
		}
		done, err := p.enqueue(ctx, fb.ID, fbGen, l, plan)
		if err != nil {
			return "", 0, err
		}
		if !done {
			break // the fallback changed under the pass: nothing more for it
		}
	}
	return fbUID, fbGen, nil
}

// busy reports whether another lane of the same destination and integration (an earlier
// generation) has an outstanding job.
func (p *pass) busy(k laneID) bool {
	for o, l := range p.lanes {
		if o != k && o.uid == k.uid && o.integ == k.integ && l.Outstanding() {
			return true
		}
	}
	return false
}

// delivery is a contact point's delivery settings; absent members take T16-014's defaults.
type delivery struct {
	Retries        *int `json:"retries"`
	TimeoutSeconds *int `json:"timeoutSeconds"`
}

// enqueue re-reads the fallback FOR SHARE and, while it is still the live fallback with the lane's
// integration enabled, enqueues the plan's job and records it on the lane. It reports false when
// the fallback is no longer the live one (nothing was enqueued). A visit that holds jobs has the
// fallback locked already, or starts again (errFallbackMoved).
func (p *pass) enqueue(ctx context.Context, fbID uuid.UUID, gen int64, l Lane, plan LanePlan) (bool, error) {
	if p.holdsJobs && fbID != p.shared {
		return false, errFallbackMoved
	}
	share, err := p.tx.FallbackForShare(ctx, fbID)
	if err != nil {
		return false, err
	}
	if !share.Found || !share.IsFallback || share.Deleted || share.Generation != gen {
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
	// The job carries what the integration sends: at most its maxAlerts as of this locked read.
	if m := integs[idx].maxAlerts(); m != l.MaxMembers {
		l.MaxMembers = m
		if plan = DecideLane(l, p.rows, p.sent[idOf(l)], p.now); !plan.Send {
			return true, nil
		}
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
	p.lanes[idOf(next)] = next
	p.enqueued++
	p.w.log.Info("alerting_meta_enqueued", "org", p.org.String(), "integration", l.IntegrationUID, "reason", plan.Reason, "status", plan.Status,
		"members", len(plan.Members), "left", plan.Left, "seq", next.Seq)
	return true, nil
}

// cleanup deletes the resolved rows no receiver is owed (none held firing by any lane, retired ones
// included, and none in an outstanding job) once they resolved more than ResolvedKeep ago (the
// status route lists them until then); then forgets the resolutions held of rows now gone.
func (p *pass) cleanup(ctx context.Context) error {
	owed := map[EKey]bool{}
	for _, list := range p.sent {
		for _, s := range list {
			if holds(s.State) {
				owed[s.EKey()] = true
			}
		}
	}
	for _, l := range p.lanes {
		for _, m := range l.JobMembers {
			owed[EKey{Key{m.Kind, m.Subject}, m.Episode}] = true
		}
	}
	kept := p.rows[:0]
	for _, r := range p.rows {
		if r.State == StateResolved && !owed[r.EKey()] && r.ResolvedAt != nil && p.now.Sub(*r.ResolvedAt) > ResolvedKeep {
			if err := p.tx.DeletePipelineAlert(ctx, string(r.Kind), r.Subject, r.Episode); err != nil {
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
	return store.PipelineAlertRow{Kind: string(r.Kind), Subject: r.Subject, Episode: r.Episode, State: r.State, Since: r.Since, ClearSince: r.ClearSince,
		ResolvedAt: r.ResolvedAt, Detail: r.Detail}
}

func fromStoreLane(r store.PipelineLaneRow) (Lane, error) {
	l := Lane{FallbackUID: r.FallbackUID, FallbackGen: r.FallbackGen, JobUnknown: r.JobUnknown, IntegrationUID: r.IntegrationUID, Retired: r.Retired, Lineage: r.Lineage, Seq: r.Seq,
		FirstKey: r.FirstKey, JobID: r.JobID, JobOutcome: r.JobOutcome, JobDoneAt: deref(r.JobDoneAt), LastSentAt: r.LastSentAt}
	if len(r.JobMembers) > 0 {
		if err := json.Unmarshal(r.JobMembers, &l.JobMembers); err != nil {
			return l, fmt.Errorf("watchdog: lane members: %w", err)
		}
	}
	return l, nil
}

func toStoreLane(l Lane) store.PipelineLaneRow {
	r := store.PipelineLaneRow{FallbackUID: l.FallbackUID, FallbackGen: l.FallbackGen, JobUnknown: l.JobUnknown, IntegrationUID: l.IntegrationUID, Retired: l.Retired, Lineage: l.Lineage, Seq: l.Seq,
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

// expireOverdue ends an overdue, unclaimed lane job exactly as a worker's recovery of it would
// (#577 review r1 #3): it takes the job as a claim does (claim_token + 1); a send mark left in
// flight by a dead worker becomes unknown and counts a lost resend (the worker's lost-claim
// bookkeeping); the job then ends expired, "retry-after beyond delivery lifetime" when a send
// may have happened and "not sent within delivery lifetime" otherwise, with the worker's
// attempt-0 decision row under the new token. A job with a live claim, or not yet expired, is
// left alone.
func expireOverdue(ctx context.Context, tx *store.OrgTx, id uuid.UUID) error {
	j, ok, err := tx.OverdueJob(ctx, id)
	if err != nil || !ok {
		return err
	}
	token, err := tx.TakeOverdueJob(ctx, id)
	if err != nil {
		return err
	}
	converted, err := tx.MarkLostUnknown(ctx, id)
	if err != nil {
		return err
	}
	reason := msgNotSent
	if converted || j.UnknownPending {
		reason = msgBeyondLifetime
	}
	var n notify.Notification
	_ = json.Unmarshal(j.Payload, &n) // an undecodable payload records empty route fields, as the worker's base does
	gk := sha256.Sum256([]byte(n.GroupKey))
	rows, err := tx.FinishDeliveryJob(ctx, id, token, "expired", reason)
	if err != nil || rows == 0 {
		return err
	}
	return tx.InsertDeliveryDecision(ctx, store.DeliveryAttempt{JobID: id, ContactPointID: j.ContactPointID, IntegrationIdx: j.IntegrationIdx,
		GroupKey: gk[:], RouteID: n.RouteID, RoutePath: n.RoutePath, Fencing: token, Status: "expired", Reason: reason})
}

// limitsConfigured reports whether a contact point configures a rate limit, or an enabled email
// integration of it a digest mode (#633).
func limitsConfigured(delivery []byte, integs []integration) bool {
	var d struct {
		RateLimit *json.RawMessage `json:"rateLimit"`
	}
	if json.Unmarshal(delivery, &d) == nil && d.RateLimit != nil && string(*d.RateLimit) != "null" {
		return true
	}
	for _, i := range integs {
		if !i.Disabled && i.Kind == email.Kind && email.DigestOf(i.Settings) != nil {
			return true
		}
	}
	return false
}
