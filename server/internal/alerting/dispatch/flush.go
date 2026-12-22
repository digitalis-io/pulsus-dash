package dispatch

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// delivery is a contact point's delivery settings; absent members take T16-014's defaults.
type delivery struct {
	Retries        *int                        `json:"retries"`
	TimeoutSeconds *int                        `json:"timeoutSeconds"`
	SendResolved   *bool                       `json:"sendResolved"`
	RateLimit      *core.ContactPointRateLimit `json:"rateLimit"`
}

// integration is a contact point integration as the dispatcher needs it: its uid, kind and
// whether it is disabled.
type integration struct {
	UID      string          `json:"uid"`
	Kind     string          `json:"kind"`
	Disabled bool            `json:"disabled"`
	Settings json.RawMessage `json:"settings"`
}

// route is the default contact point of one RouteSnapshot, decoded.
type route struct {
	snap         store.RouteSnapshot
	maxAttempts  int64
	timeoutMs    int64
	sendResolved bool
	integ        []int // the indexes of the enabled integrations, in order
	uids         []string
	kinds        []string // each integration's kind, by index (#574: bound on its jobs)
	// rateLimit is the contact point's integration limit (#633); digests each email
	// integration's digest mode, by index (nil: none).
	rateLimit *core.ContactPointRateLimit
	digests   []*email.Digest
}

func decodeRoute(s store.RouteSnapshot) (route, error) {
	r := route{snap: s, maxAttempts: 6, timeoutMs: 10000, sendResolved: true}
	if !s.Found {
		return r, nil
	}
	var dl delivery
	if err := json.Unmarshal(s.Delivery, &dl); err != nil {
		return r, fmt.Errorf("dispatch: delivery settings: %w", err)
	}
	if dl.Retries != nil {
		r.maxAttempts = int64(min(max(*dl.Retries, 0), 10)) + 1
	}
	if dl.TimeoutSeconds != nil {
		r.timeoutMs = int64(min(max(*dl.TimeoutSeconds, 1), 30)) * 1000
	}
	if dl.SendResolved != nil {
		r.sendResolved = *dl.SendResolved
	}
	r.rateLimit = dl.RateLimit
	var ins []integration
	if err := json.Unmarshal(s.Integrations, &ins); err != nil {
		return r, fmt.Errorf("dispatch: integrations: %w", err)
	}
	for i, in := range ins {
		if !in.Disabled {
			r.integ = append(r.integ, i)
		}
		r.uids = append(r.uids, in.UID)
		r.kinds = append(r.kinds, in.Kind)
		var dg *email.Digest
		if in.Kind == email.Kind {
			dg = email.DigestOf(in.Settings)
		}
		r.digests = append(r.digests, dg)
	}
	return r, nil
}

// flushed is what one committed flush did, for the metrics, hooks and the caller.
type flushed struct {
	due      bool // the group was due
	deferred bool
	lag      time.Duration
	rows     []string // the reasons of the rows written
	jobs     int
	skipped  string
	again    bool // the group is due again (catch-up)
	// coalesced counts the notifications coalesced into digests, by cause (#633); hostUnknown
	// those coalesced because their integration's host was not known.
	coalesced   map[string]int
	hostUnknown int
	// ownerSource is an owner-of-origin deadline's receiver source (#703), "" for other groups.
	ownerSource string
}

// flush decides the group's due deadline W in one fenced transaction (#601 §4.3) and reports
// whether the group is due again (its next deadline is also past).
func (d *Dispatcher) flush(ctx context.Context, w writer, org core.OrgID, gh [32]byte) (bool, error) {
	now := d.now()
	fence := w.Fence()
	var out flushed
	c := d.cuts[org]
	write := func() error {
		return w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			out = flushed{}
			return d.flushTx(ctx, tx, org, gh, now, fence, c, &out)
		})
	}
	// An organisation routing to owners reads its ownership view before the fenced transaction
	// (#703): never inside it. A group found to need one first rolls back, reads it and runs again.
	if d.ownerOrgs[org] {
		d.ownerView(ctx, org)
	}
	err := write()
	if errors.Is(err, errNeedOwnerView) {
		d.ownerView(ctx, org)
		err = write()
	}
	if err != nil {
		return false, err
	}
	if !out.due {
		return false, nil
	}
	d.m.lag.Observe(out.lag.Seconds())
	if out.deferred {
		d.m.deferred.Inc()
		return false, nil
	}
	for _, r := range out.rows {
		d.m.sent.WithLabelValues(r).Inc()
	}
	d.m.jobs.Add(float64(out.jobs))
	for cause, n := range out.coalesced {
		d.m.coalesced.WithLabelValues(cause).Add(float64(n))
	}
	d.m.hostUnknown.Add(float64(out.hostUnknown))
	if out.ownerSource != "" {
		d.m.ownerReceiver.WithLabelValues(out.ownerSource).Inc()
	}
	if out.skipped != "" {
		d.m.skipped.WithLabelValues(out.skipped).Inc()
		if out.skipped == "no_receiver" {
			if at, ok := d.noReceiver[org]; !ok || time.Since(at) >= noReceiverLogEvery {
				d.noReceiver[org] = time.Now()
				d.log.Warn("alerting_dispatch_no_receiver", "org", org.String())
			}
		}
	}
	for _, r := range out.rows {
		_ = d.hooks.call(ctx, hookFlushCommitted, r)
	}
	return out.again, nil
}

// dueAgain reports whether a group with deadline next is due again in this pass: at or before now
// and, while a cut is pending, before B.
func dueAgain(next, now time.Time, c *cut) bool {
	return !next.After(now) && (c == nil || next.Before(c.b))
}

// flushTx is one deadline's transaction: the routed flush in an organisation with a routed
// version (#575 §4.3), the interim route's otherwise. While a cut is pending only a deadline
// before B is decided, and the cutoff is at most E_B (§4.1 step 3).
func (d *Dispatcher) flushTx(ctx context.Context, tx *store.OrgTx, org core.OrgID, gh [32]byte, now time.Time, fence core.Fence, c *cut,
	out *flushed) error {
	if err := tx.MarkDispatcher(ctx); err != nil {
		return err
	}
	// A chunked cut freezes the organisation's flush durably (#635 A1-2): its row is read FOR SHARE
	// (a chunk holds it FOR UPDATE), whatever this term holds in memory.
	if frozen, err := tx.CutFrozen(ctx); err != nil || frozen {
		return err
	}
	g, ok, err := tx.LockNotifyGroup(ctx, gh)
	if err != nil || !ok || g.NextFlushAt.After(now) || (c != nil && !g.NextFlushAt.Before(c.b)) {
		return err
	}
	enabled, routed, ok, err := tx.DispatchState(ctx)
	if err != nil {
		return err
	}
	if !ok {
		enabled = now
	}
	out.due = true
	g.Fencing = fence.Token
	if routed > 0 {
		return d.flushRouted(ctx, tx, org, g, now, fence, c, enabled, routed, out)
	}
	wd := g.NextFlushAt
	out.lag = now.Sub(wd)
	// A deadline inside a pause span of the rule decides nothing (#616): from paused_at until the
	// span is settled (the first resumed evaluation with no instance Paused or awaiting damping
	// confirmation), for every span, also when deadlines are caught up late across several pauses:
	// no row, no job, no retirement, no cleanup. The group keeps its recorded receiver and
	// revisions and its episodes; the next deadline is W + GroupInterval, with no cutoff. The spans
	// are read before the cutoff is taken, so once a deadline passes them the settling tick has
	// committed and the cutoff covers its events: they are folded before the deadline is decided.
	// The first eligible deadline reconciles a receiver, route or notify change made meanwhile. A
	// deleted rule has no spans: closeDeleted ends its episodes.
	hold, err := tx.RulePauseHold(ctx, g.Rule, wd)
	if err != nil {
		return err
	}
	holdDeadline := func() error {
		g.NextFlushAt, g.Cutoff = wd.Add(d.o.Timing.GroupInterval), nil
		out.again = dueAgain(g.NextFlushAt, now, c)
		return tx.UpdateNotifyGroup(ctx, g)
	}
	if hold.Holds(wd) {
		return holdDeadline()
	}
	// The ingestion cutoff: the rule's events up to the newest pending one when the deadline was
	// first tried must be folded before it is decided; newer events wait for the next deadline.
	if g.Cutoff == nil {
		max, err := tx.RuleMaxPending(ctx, g.Rule)
		if err != nil {
			return err
		}
		if max != nil && c != nil && *max > c.eb {
			eb := c.eb
			max = &eb
		}
		if max != nil {
			g.Cutoff = max
			if err := tx.UpdateNotifyGroup(ctx, g); err != nil {
				return err
			}
		}
	}
	if g.Cutoff != nil {
		pending, err := tx.RulePendingThrough(ctx, g.Rule, *g.Cutoff)
		if err != nil {
			return err
		}
		if pending {
			out.deferred = true
			return nil
		}
	}
	rows, err := tx.GroupEpisodes(ctx, gh)
	if err != nil {
		return err
	}
	eps := make([]Episode, 0, len(rows))
	for _, r := range rows {
		e, err := episodeFromRow(r)
		if err != nil {
			return err
		}
		eps = append(eps, e)
	}
	if err := d.hooks.call(ctx, hookFlushBeforeSnapshot, g.GroupKey); err != nil {
		return err
	}
	// The rule's notify settings and the default route come from one statement, one snapshot: a
	// rule switched off and then a new default are never seen as "on, to the new default".
	snap, err := tx.RouteSnapshot(ctx, g.Rule)
	if err != nil {
		return err
	}
	rule := snap.Rule
	// The hold is the OR of the span read above and this snapshot's pause flag: a pause (and a
	// receiver switch) committed between the two reads is seen here, in the snapshot used for
	// reconciliation, so the recorded lineage is never retired for a paused rule (#616).
	if rule.Found && rule.DeletedAt == nil && rule.Paused {
		return holdDeadline()
	}
	if err := d.closeDeleted(ctx, tx, gh, g.Rule, rule, wd, eps); err != nil {
		return err
	}
	rt, err := decodeRoute(snap)
	if err != nil {
		return err
	}
	f := &flusher{c: ctx, d: d, tx: tx, org: org, g: &g, w: wd, now: now, fence: fence, out: out, cut: c, gi: d.o.Timing.GroupInterval,
		wait: func([]Episode) time.Duration { return d.o.Timing.GroupWait }}

	// Retire the recorded receiver's lineage when the route, the rule's notify revision or the
	// receiver changed, or the rule does not notify (T16-029): a reset row, then closed at W.
	notifyOn := rule.Notify || !rule.Found
	if g.Receiver != nil {
		old, ok, err := tx.OpenLineage(ctx, *g.Receiver, gh)
		if err != nil {
			return err
		}
		retire := ok && (!snap.Found || snap.Receiver != *g.Receiver || g.RouteRevision == nil || *g.RouteRevision != snap.Revision ||
			g.NotifyRevision == nil || *g.NotifyRevision != rule.NotifyRevision || !notifyOn)
		if retire {
			if err := f.reset(old, *g.Receiver, resetRetired); err != nil {
				return err
			}
		}
	}
	g.Receiver, g.RouteRevision, g.NotifyRevision = nil, &snap.Revision, &rule.NotifyRevision
	if snap.Found {
		g.Receiver = &snap.Receiver
	}

	var open *store.Lineage
	var latest []Member
	switch {
	case notifyOn && snap.Found:
		l, ok, err := tx.OpenLineage(ctx, snap.Receiver, gh)
		if err != nil {
			return err
		}
		last := Last{}
		if ok {
			open = &l
			row, found, err := tx.LastNflog(ctx, l.ID)
			if err != nil {
				return err
			}
			if found {
				fs, err := parseSent(row.Firing)
				if err != nil {
					return err
				}
				last = Last{Found: true, Seq: row.Seq, Firing: fs, SentAt: row.SentAt}
			}
		}
		latest = last.Firing
		win := WindowAt(eps, last, wd)
		dec := Decide(last, win, wd, d.o.Timing, rt.sendResolved)
		if dec.Send {
			switch {
			case len(rt.integ) > 0 || dec.Reason == "all_resolved":
				info := ruleInfo{ID: g.Rule, UID: rule.UID, Title: rule.Title, Severity: rule.Severity}
				if len(rule.Annotations) > 0 {
					if err := json.Unmarshal(rule.Annotations, &info.Annotations); err != nil {
						return fmt.Errorf("dispatch: rule annotations: %w", err)
					}
				}
				l, err := f.send(open, rt, dec, win, eps, info)
				if err != nil {
					return err
				}
				open, latest = l, membersOf(win.Active)
			default:
				out.skipped = "no_integration"
			}
		}
	case !snap.Found && notifyOn:
		// A deadline that would have sent (something active, no lineage to compare with) but has
		// no default contact point: counted per deadline while the group has something active.
		if Decide(Last{}, WindowAt(eps, Last{}, wd), wd, d.o.Timing, true).Send {
			out.skipped = "no_receiver"
		}
	}
	return f.cleanup(eps, open, latest, enabled)
}

// closeDeleted ends the open episodes of a deleted rule at max(start, deleted_at).
func (d *Dispatcher) closeDeleted(ctx context.Context, tx *store.OrgTx, gh [32]byte, ruleID uuid.UUID, rule store.GroupRule, wd time.Time,
	eps []Episode) error {
	if rule.Found && rule.DeletedAt == nil {
		return nil
	}
	at := wd
	if rule.DeletedAt != nil {
		at = rule.DeletedAt.UTC()
	}
	var changed []store.EpisodeRow
	for i := range eps {
		if eps[i].End != nil {
			continue
		}
		end := maxTime(at, eps[i].Start)
		eps[i].End = &end
		r, err := episodeRow(gh, ruleID, eps[i])
		if err != nil {
			return err
		}
		changed = append(changed, r)
	}
	return tx.UpsertEpisodes(ctx, changed)
}

// flusher writes one deadline's rows.
type flusher struct {
	c     context.Context
	d     *Dispatcher
	tx    *store.OrgTx
	org   core.OrgID
	g     *store.NotifyGroupRow
	w     time.Time
	now   time.Time
	fence core.Fence
	out   *flushed
	cut   *cut
	// gi is the group's interval; wait the first wait of a group recreated for episodes that
	// start after W.
	gi   time.Duration
	wait func([]Episode) time.Duration
	// rev, when not nil, records each sent member's notify revision (a routed group's rows).
	rev func(Episode) int64
	// routeID is the nflog rows' route id.
	routeID string
	// owner is an owner-of-origin group's deadline (#703): its jobs and coalesced members carry
	// their lineage (lin, set by enqueue).
	owner bool
	lin   *uuid.UUID
}

// row writes the lineage's next nflog row, opening a lineage with a random id when l is nil; it
// returns the lineage and the row's key. A replayed row aborts the transaction.
func (f *flusher) row(l *store.Lineage, receiver uuid.UUID, reason string, firing, resolved, carried []Episode, jobs int) (*store.Lineage, [32]byte, error) {
	if l == nil {
		id, err := uuid.NewRandom()
		if err != nil {
			return nil, [32]byte{}, fmt.Errorf("dispatch: lineage id: %w", err)
		}
		// The Message-ID domain is fixed when the lineage opens (#574): a later server.public_url
		// never changes its emails' thread.
		dom := email.MsgDomain(f.d.o.PublicURL)
		if err := f.tx.CreateLineage(f.ctx(), id, receiver, f.g.Hash, dom); err != nil {
			return nil, [32]byte{}, err
		}
		l = &store.Lineage{ID: id, MsgDomain: dom}
	}
	seq, err := f.tx.BumpLineage(f.ctx(), l.ID)
	if err != nil {
		return nil, [32]byte{}, err
	}
	l.LastSeq = seq
	key := NflogKey(f.org, l.ID, seq)
	rid := f.routeID
	if rid == "" {
		rid = routeID
	}
	err = f.tx.InsertNflog(f.ctx(), store.NflogRow{Lineage: l.ID, Seq: seq, IdemKey: key, RouteID: rid, GroupKey: f.g.GroupKey,
		Firing: sentJSON(firing, f.rev), Resolved: sentJSON(resolved, f.rev), FiringHash: SetHash(membersOf(firing)), ResolvedHash: SetHash(membersOf(resolved)),
		Reason: reason, Jobs: int64(jobs), WindowStart: f.w, SentAt: f.now, Fence: f.fence.Token, Carried: sentJSON(carried, f.rev)})
	if err != nil {
		return nil, [32]byte{}, err
	}
	if err := f.d.hooks.call(f.ctx(), hookFlushAfterNflog, reason); err != nil {
		return nil, [32]byte{}, err
	}
	f.out.rows = append(f.out.rows, reason)
	return l, key, nil
}

// ctx is the transaction's context (the flusher lives inside one Write).
func (f *flusher) ctx() context.Context { return f.c }

// The reasons of a retirement resolve (#754): the lineage was retired by a change of its
// receiver, route or rule (retired), or its group emptied because its alerts moved to other groups
// or ended without a resolved notification (emptied).
const (
	resetRetired = "retired"
	resetEmptied = "emptied"
)

// reset writes a reset row on l and closes it at W. When the lineage's last row still had firing
// or carried members, each enabled ordered integration (notify.Ordered: pagerduty, incidentio) of the
// receiver's current row gets a resolve of the lineage's incident (#754): the group key and
// labels, no alerts, the lineage's thread (so its dedup key), reason why, in the lineage's order
// lane. The reset row counts those jobs; every other kind gets nothing, as before.
func (f *flusher) reset(l store.Lineage, receiver uuid.UUID, why string) error {
	rt, owed, err := f.owedResolves(l, receiver)
	if err != nil {
		return err
	}
	_, key, err := f.row(&l, receiver, "reset", nil, nil, nil, len(owed))
	if err != nil {
		return err
	}
	if err := f.tx.CloseLineage(f.ctx(), l.ID, f.w); err != nil {
		return err
	}
	if len(owed) == 0 {
		return nil
	}
	rid := f.routeID
	if rid == "" {
		rid = routeID
	}
	labels := map[string]string{}
	if len(f.g.GroupLabels) > 0 {
		if err := json.Unmarshal(f.g.GroupLabels, &labels); err != nil {
			return fmt.Errorf("dispatch: group labels: %w", err)
		}
	}
	none := []uuid.UUID{}
	n := notify.Notification{V: 1, GroupKey: f.g.GroupKey, Status: "resolved", RouteID: rid, Reason: why, RoutePath: []string{rid},
		GroupLabels: labels, CommonLabels: map[string]string{}, CommonAnnotations: map[string]string{}, Alerts: []notify.Alert{},
		PauseCheckRules: &none}
	payload, err := f.payload(&l, n)
	if err != nil {
		return err
	}
	first := NflogKey(f.org, l.ID, 1)
	thread := hex.EncodeToString(first[:])
	batch := make([]store.NewDeliveryJob, 0, len(owed))
	for _, idx := range owed {
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("dispatch: job id: %w", err)
		}
		ix := int16(min(idx, 1<<15-1)) // #nosec G115 -- bounded above
		batch = append(batch, store.NewDeliveryJob{ID: id, IdemKey: notify.JobKey(key[:], idx), ContactPointID: receiver, IntegrationUID: rt.uids[idx],
			IntegrationIdx: ix, IntegrationKind: rt.kinds[idx], Kind: "notification", MaxAttempts: rt.maxAttempts, TimeoutMs: rt.timeoutMs,
			Lifetime: f.d.o.JobLifetime, Fencing: f.fence.Token, Payload: payload, OrderKey: notify.OrderKey(receiver, rt.uids[idx], thread)})
	}
	inserted, err := f.tx.EnqueueDeliveryJobs(f.ctx(), batch)
	if err != nil {
		return err
	}
	f.out.jobs += int(inserted)
	return nil
}

// owedResolves reads whether lineage l still holds an incident (its last row's firing or carried
// members) and, if so, the enabled ordered integrations of the receiver's current, live row: the
// route and their indexes. A deleted receiver owes nothing (a deliberate edit, documented).
func (f *flusher) owedResolves(l store.Lineage, receiver uuid.UUID) (route, []int, error) {
	row, found, err := f.tx.LastNflog(f.ctx(), l.ID)
	if err != nil || !found {
		return route{}, nil, err
	}
	firing, err := parseSent(row.Firing)
	if err != nil {
		return route{}, nil, err
	}
	carried, err := parseSent(carriedOf(row))
	if err != nil {
		return route{}, nil, err
	}
	if len(firing) == 0 && len(carried) == 0 {
		return route{}, nil, nil
	}
	cp, err := f.tx.ContactPointByID(f.ctx(), receiver)
	if errors.Is(err, core.ErrNotFound) {
		return route{}, nil, nil
	}
	if err != nil {
		return route{}, nil, err
	}
	rt, err := decodeRoute(store.RouteSnapshot{Found: true, Receiver: receiver, Name: cp.Name, Delivery: cp.Delivery, Integrations: cp.Integrations})
	if err != nil {
		return route{}, nil, err
	}
	var owed []int
	for _, idx := range rt.integ {
		if notify.IsOrdered(rt.kinds[idx]) {
			owed = append(owed, idx)
		}
	}
	return rt, owed, nil
}

// send writes the decision's row and enqueues one job per enabled integration when it notifies
// (firing, or resolved with sendResolved).
func (f *flusher) send(open *store.Lineage, rt route, dec Decision, win Window, eps []Episode, info ruleInfo) (*store.Lineage, error) {
	jobs := 0
	if len(rt.integ) > 0 && (dec.Status == "firing" || rt.sendResolved) {
		jobs = len(rt.integ)
	}
	l, key, err := f.row(open, rt.snap.Receiver, dec.Reason, win.Active, win.Resolved, nil, jobs)
	if err != nil {
		return nil, err
	}
	if jobs == 0 {
		return l, nil
	}
	n := buildNotification(info, dec, win, eps, rt.sendResolved, f.d.o.PublicURL)
	payload, err := f.payload(l, n)
	if err != nil {
		return nil, err
	}
	return f.enqueue(l, key, rt, jobs, &n, payload)
}

// payload is a notification's job payload on the lineage l: every send path sets the lineage's
// thread (its first row's key) and Message-ID domain (#574, ADR-0076) here, so a threaded
// integration's update replies to the lineage's first message at its original domain.
func (f *flusher) payload(l *store.Lineage, n notify.Notification) ([]byte, error) {
	first := NflogKey(f.org, l.ID, 1)
	n.Thread, n.MsgDomain = hex.EncodeToString(first[:]), l.MsgDomain
	b, err := json.Marshal(n)
	if err != nil {
		return nil, fmt.Errorf("dispatch: payload: %w", err)
	}
	return b, nil
}

// sendRouted writes a routed decision's row (firing with H, the resolved members, the carried ones)
// and enqueues the payload n on every enabled integration when it notifies.
func (f *flusher) sendRouted(open *store.Lineage, rt route, dec Decision, firing, resolved, carried []Episode, n notify.Notification) (*store.Lineage, error) {
	// A resolved decision with carried members (an inhibited member still fires, #754 code review
	// r3 #1) is not a resolve of the group's incident: an ordered integration gets nothing, so its
	// incident stays open until no member fires or is carried. The other kinds get the row's
	// resolved members as before.
	if dec.Status == "resolved" && len(carried) > 0 {
		rt.integ = slices.DeleteFunc(slices.Clone(rt.integ), func(idx int) bool { return notify.IsOrdered(rt.kinds[idx]) })
	}
	jobs := 0
	if len(rt.integ) > 0 && (dec.Status == "firing" || rt.sendResolved) {
		jobs = len(rt.integ)
	}
	l, key, err := f.row(open, rt.snap.Receiver, dec.Reason, firing, resolved, carried, jobs)
	if err != nil || jobs == 0 {
		return l, err
	}
	payload, err := f.payload(l, n)
	if err != nil {
		return nil, err
	}
	return f.enqueue(l, key, rt, jobs, &n, payload)
}

// enqueue writes one notification job per enabled integration of rt for the row key, or, while the
// rate limits are active, coalesces the notification n into the integration's digest when its
// admission says so (#633 §4.2).
func (f *flusher) enqueue(l *store.Lineage, key [32]byte, rt route, jobs int, n *notify.Notification, payload []byte) (*store.Lineage, error) {
	active, err := f.tx.LimitsActive(f.ctx())
	if err != nil {
		return nil, err
	}
	f.lin = nil
	if f.owner {
		id := l.ID
		f.lin = &id
	}
	batch := make([]store.NewDeliveryJob, 0, jobs)
	first := NflogKey(f.org, l.ID, 1)
	thread := hex.EncodeToString(first[:])
	for _, idx := range rt.integ {
		// An ordered integration's notification (#754) is never coalesced into a digest: one event
		// carries one incident's state. Every kind's job has an order lane (#772).
		ordered := notify.IsOrdered(rt.kinds[idx])
		if active && !ordered {
			job, err := f.admit(rt, idx, key, n, payload)
			if err != nil {
				return nil, err
			}
			if !job {
				continue
			}
		}
		if !ordered {
			// Older news of the group that waits in a digest goes before this message (#789).
			if err := f.leaveOpen(rt, idx, n.GroupKey); err != nil {
				return nil, err
			}
		}
		id, err := core.NewID()
		if err != nil {
			return nil, fmt.Errorf("dispatch: job id: %w", err)
		}
		ix := int16(min(idx, 1<<15-1)) // #nosec G115 -- bounded above
		batch = append(batch, store.NewDeliveryJob{ID: id, IdemKey: notify.JobKey(key[:], idx), ContactPointID: rt.snap.Receiver,
			IntegrationUID: rt.uids[idx], IntegrationIdx: ix, IntegrationKind: rt.kinds[idx], Kind: "notification", MaxAttempts: rt.maxAttempts,
			TimeoutMs: rt.timeoutMs, Lifetime: f.d.o.JobLifetime, Fencing: f.fence.Token, Payload: payload, LineageID: f.lin,
			OrderKey: notify.JobOrderKey(rt.kinds[idx], rt.snap.Receiver, rt.uids[idx], n.GroupKey, thread)})
	}
	inserted, err := f.tx.EnqueueDeliveryJobs(f.ctx(), batch)
	if err != nil {
		return nil, err
	}
	f.out.jobs += int(inserted)
	return l, nil
}

// cleanup deletes the episodes that ended by W, except the identities the open lineage's latest
// row still holds as firing. A group with nothing active at W and nothing retained closes its
// open lineage (a reset row, closed at W) and is deleted; when episodes starting after W remain,
// a new group is created for them, its first deadline from their earliest origin. Otherwise the
// next deadline is W + GroupInterval, never clamped to now.
func (f *flusher) cleanup(eps []Episode, open *store.Lineage, latest []Member, enabled time.Time) error {
	retained := map[[33]byte]bool{}
	if open != nil {
		for _, m := range latest {
			retained[m.Bytes()] = true
		}
	}
	var drop []store.EpisodeRow
	var future []Episode
	active, kept := false, false
	for _, e := range eps {
		switch {
		case e.End != nil && !e.End.After(f.w) && !retained[e.Bytes()]:
			drop = append(drop, store.EpisodeRow{Key: e.Key, Start: e.Start})
		case e.Start.After(f.w):
			future = append(future, e)
		case e.activeAt(f.w):
			active = true
		default:
			kept = true // an ended identity the latest row still holds
		}
	}
	if err := f.tx.DeleteEpisodes(f.ctx(), f.g.Hash, drop); err != nil {
		return err
	}
	if active || kept {
		f.g.NextFlushAt, f.g.Cutoff, f.g.CutoffHolds = f.w.Add(f.gi), nil, nil
		f.out.again = dueAgain(f.g.NextFlushAt, f.now, f.cut)
		return f.tx.UpdateNotifyGroup(f.ctx(), *f.g)
	}
	if open != nil {
		if err := f.reset(*open, *f.g.Receiver, resetEmptied); err != nil {
			return err
		}
	}
	if err := f.tx.DeleteNotifyGroup(f.ctx(), f.g.Hash); err != nil {
		return err
	}
	if len(future) == 0 {
		return nil
	}
	// The first deadline is the earliest of each future copy's origin + its own wait, then the
	// enablement floor (a short wait on a late copy never shortens an early copy's longer wait).
	first := future[0].Origin.Add(f.wait(future[:1]))
	for i := range future[1:] {
		if at := future[i+1].Origin.Add(f.wait(future[i+1 : i+2])); at.Before(first) {
			first = at
		}
	}
	ng := *f.g
	ng.NextFlushAt, ng.Cutoff, ng.CutoffHolds, ng.CreatedAt, ng.Decided = maxTime(first, enabled), nil, nil, f.now, false
	ng.Receiver, ng.RouteRevision, ng.ReceiverRevision, ng.EffectiveRef, ng.RoutingEntityKey = nil, nil, nil, nil, nil
	if ng.ReceiverRef == nil { // a legacy group keeps its recorded receiver and revisions
		ng.Receiver, ng.RouteRevision = f.g.Receiver, f.g.RouteRevision
	}
	f.out.again = dueAgain(ng.NextFlushAt, f.now, f.cut)
	return f.tx.EnsureNotifyGroup(f.ctx(), ng)
}
