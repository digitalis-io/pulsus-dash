package dispatch

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// delivery is a contact point's delivery settings; absent members take T16-014's defaults.
type delivery struct {
	Retries        *int  `json:"retries"`
	TimeoutSeconds *int  `json:"timeoutSeconds"`
	SendResolved   *bool `json:"sendResolved"`
}

// integration is a contact point integration as the dispatcher needs it: its uid, kind and
// whether it is disabled.
type integration struct {
	UID      string `json:"uid"`
	Kind     string `json:"kind"`
	Disabled bool   `json:"disabled"`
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
}

// flush decides the group's due deadline W in one fenced transaction (#601 §4.3) and reports
// whether the group is due again (its next deadline is also past).
func (d *Dispatcher) flush(ctx context.Context, w writer, org core.OrgID, gh [32]byte) (bool, error) {
	now := d.o.Clock()
	fence := w.Fence()
	var out flushed
	err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		out = flushed{}
		return d.flushTx(ctx, tx, org, gh, now, fence, &out)
	})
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

// flushTx is one deadline's transaction.
func (d *Dispatcher) flushTx(ctx context.Context, tx *store.OrgTx, org core.OrgID, gh [32]byte, now time.Time, fence core.Fence,
	out *flushed) error {
	g, ok, err := tx.LockNotifyGroup(ctx, gh)
	if err != nil || !ok || g.NextFlushAt.After(now) {
		return err
	}
	out.due = true
	wd := g.NextFlushAt
	out.lag = now.Sub(wd)
	g.Fencing = fence.Token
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
		out.again = !g.NextFlushAt.After(now)
		return tx.UpdateNotifyGroup(ctx, g)
	}
	if hold.Holds(wd) {
		return holdDeadline()
	}
	// The ingestion cutoff: the rule's events up to the newest pending one when the deadline was
	// first tried must be folded before it is decided; newer events wait for the next deadline.
	if g.Cutoff == nil {
		c, err := tx.RuleMaxPending(ctx, g.Rule)
		if err != nil {
			return err
		}
		if c != nil {
			g.Cutoff = c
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
	enabled, ok, err := tx.DispatchState(ctx)
	if err != nil {
		return err
	}
	if !ok {
		enabled = now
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
	f := &flusher{c: ctx, d: d, tx: tx, org: org, g: &g, w: wd, now: now, fence: fence, out: out}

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
			if err := f.reset(old, *g.Receiver); err != nil {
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
				l, err := f.send(open, rt, dec, win, info)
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
}

// row writes the lineage's next nflog row, opening a lineage with a random id when l is nil; it
// returns the lineage and the row's key. A replayed row aborts the transaction.
func (f *flusher) row(l *store.Lineage, receiver uuid.UUID, reason string, firing, resolved []Episode, jobs int) (*store.Lineage, [32]byte, error) {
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
	err = f.tx.InsertNflog(f.ctx(), store.NflogRow{Lineage: l.ID, Seq: seq, IdemKey: key, RouteID: routeID, GroupKey: f.g.GroupKey,
		Firing: sentJSON(firing), Resolved: sentJSON(resolved), FiringHash: SetHash(membersOf(firing)), ResolvedHash: SetHash(membersOf(resolved)),
		Reason: reason, Jobs: int64(jobs), WindowStart: f.w, SentAt: f.now, Fence: f.fence.Token})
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

// reset writes a reset row (firing [], no jobs) on l and closes it at W.
func (f *flusher) reset(l store.Lineage, receiver uuid.UUID) error {
	if _, _, err := f.row(&l, receiver, "reset", nil, nil, 0); err != nil {
		return err
	}
	return f.tx.CloseLineage(f.ctx(), l.ID, f.w)
}

// send writes the decision's row and enqueues one job per enabled integration when it notifies
// (firing, or resolved with sendResolved).
func (f *flusher) send(open *store.Lineage, rt route, dec Decision, win Window, info ruleInfo) (*store.Lineage, error) {
	jobs := 0
	if len(rt.integ) > 0 && (dec.Status == "firing" || rt.sendResolved) {
		jobs = len(rt.integ)
	}
	l, key, err := f.row(open, rt.snap.Receiver, dec.Reason, win.Active, win.Resolved, jobs)
	if err != nil {
		return nil, err
	}
	if jobs == 0 {
		return l, nil
	}
	note := buildNotification(info, dec, win, rt.sendResolved, f.d.o.PublicURL)
	// The lineage's thread (its first row's key) and Message-ID domain (#574, ADR-0076).
	first := NflogKey(f.org, l.ID, 1)
	note.Thread, note.MsgDomain = hex.EncodeToString(first[:]), l.MsgDomain
	payload, err := json.Marshal(note)
	if err != nil {
		return nil, fmt.Errorf("dispatch: payload: %w", err)
	}
	batch := make([]store.NewDeliveryJob, 0, jobs)
	for _, idx := range rt.integ {
		id, err := core.NewID()
		if err != nil {
			return nil, fmt.Errorf("dispatch: job id: %w", err)
		}
		ix := int16(min(idx, 1<<15-1)) // #nosec G115 -- bounded above
		batch = append(batch, store.NewDeliveryJob{ID: id, IdemKey: notify.JobKey(key[:], idx), ContactPointID: rt.snap.Receiver,
			IntegrationUID: rt.uids[idx], IntegrationIdx: ix, IntegrationKind: rt.kinds[idx], Kind: "notification", MaxAttempts: rt.maxAttempts,
			TimeoutMs: rt.timeoutMs, Lifetime: f.d.o.JobLifetime, Fencing: f.fence.Token, Payload: payload})
	}
	n, err := f.tx.EnqueueDeliveryJobs(f.ctx(), batch)
	if err != nil {
		return nil, err
	}
	f.out.jobs += int(n)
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
		f.g.NextFlushAt, f.g.Cutoff = f.w.Add(f.d.o.Timing.GroupInterval), nil
		f.out.again = !f.g.NextFlushAt.After(f.now)
		return f.tx.UpdateNotifyGroup(f.ctx(), *f.g)
	}
	if open != nil {
		if err := f.reset(*open, *f.g.Receiver); err != nil {
			return err
		}
	}
	if err := f.tx.DeleteNotifyGroup(f.ctx(), f.g.Hash); err != nil {
		return err
	}
	if len(future) == 0 {
		return nil
	}
	origin := future[0].Origin
	for _, e := range future[1:] {
		if e.Origin.Before(origin) {
			origin = e.Origin
		}
	}
	ng := *f.g
	ng.NextFlushAt, ng.Cutoff, ng.CreatedAt = maxTime(origin.Add(f.d.o.Timing.GroupWait), enabled), nil, f.now
	f.out.again = !ng.NextFlushAt.After(f.now)
	return f.tx.EnsureNotifyGroup(f.ctx(), ng)
}
