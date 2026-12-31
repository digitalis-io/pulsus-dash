package dispatch

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The dispatcher's side of the rate limits and digests (#633, T16-015): admission at enqueue
// (§4.2), the digest flush phase (§4.3) and a digest job's payload (§3.4).

// The digest causes and the coalesced rows' reasons. causeAfterMute is the rate limit's for messages that only tell alerts after a mute
// (ADR-0098); their rows' reason is the rate limit too.
const (
	causeRateLimit = "rate_limit"
	causeAfterMute = "after_mute"
	causeSchedule  = "schedule"
	reasonUnknown  = "host_unknown"
)

// digestBatch is the most due digests read per organisation and pass.
const digestBatch = 32

// hostKeys are the configured host limits' hosts, sorted.
func (d *Dispatcher) hostKeys() []string {
	out := make([]string, 0, len(d.o.HostLimits))
	for h := range d.o.HostLimits {
		out = append(out, h)
	}
	slices.Sort(out)
	return out
}

// admit is one integration's admission of a notification while the limits are active (§4.2): it
// reports whether the notification becomes a job, else it was coalesced into the integration's
// digest (a member and a coalesced row; nothing is dropped). The first matching row applies: an
// email digest mode taking every alert's severity (schedule); an unknown host with host limits set
// (rate_limit, due now); no limit (a job); a pending digest of the integration or its host (rate
// limit, due no earlier than it, no token taken); a token of every log (a job); else coalesced,
// due when the tokens return. A notification afterMute has half of each limit and a digest of its own, for which no other waits.
//
// The group's order comes first (ADR-0098): one that isn't afterMute takes the group's members out of the digest of those that are, and goes with them into one of rate_limit,
// behind them. inLane: a message of the group waits in the lane for its turn or a token, so this one becomes a job too, behind it; the worker keeps the limit.
func (f *flusher) admit(rt route, idx int, key [32]byte, n *notify.Notification, payload []byte, afterMute, inLane bool) (bool, error) {
	ctx, tx := f.ctx(), f.tx
	cause := causeRateLimit
	if afterMute {
		cause = causeAfterMute
	}
	cp, uid := rt.snap.Receiver, rt.uids[idx]
	if dg := rt.digests[idx]; dg != nil && scheduleMatch(n, dg.Severities) {
		return false, f.coalesce(rt, idx, key, n, payload, causeSchedule, causeSchedule, "", f.now.Add(time.Duration(dg.IntervalSeconds)*time.Second), nil)
	}
	var before []store.DigestMember
	if !afterMute {
		var err error
		if before, err = tx.TakeAfterMute(ctx, cp, uid, n.GroupKey); err != nil {
			return false, err
		}
	}
	inLane = inLane && len(before) == 0
	host := ""
	if len(f.d.o.HostLimits) > 0 {
		h, ok, err := tx.IntegrationHost(ctx, cp, uid)
		if err != nil {
			return false, err
		}
		if !ok && !inLane {
			f.out.hostUnknown++
			f.d.log.Warn("alerting_host_unknown", "org", f.org.String(), "contact_point", cp.String(), "integration", uid)
			return false, f.coalesce(rt, idx, key, n, payload, cause, reasonUnknown, "", f.now, before)
		}
		host = h
	}
	lim := notify.Limits("a", cp, uid, rt.rateLimit, host, f.d.o.HostLimits)
	if afterMute {
		lim = notify.AfterMuteLimits(lim)
	}
	if len(lim) == 0 && len(before) == 0 {
		return true, nil
	}
	if inLane {
		_, _, err := notify.TakeAll(ctx, tx, lim, f.now, f.fence.Token, false)
		return err == nil, err
	}
	_, maxDue, err := tx.PendingDigests(ctx, cp, uid, host, afterMute)
	if err != nil {
		return false, err
	}
	if maxDue != nil || len(before) > 0 {
		_, due, err := notify.TakeAll(ctx, tx, lim, f.now, f.fence.Token, true)
		if err != nil {
			return false, err
		}
		if maxDue != nil {
			due = maxTime(*maxDue, due)
		}
		return false, f.coalesce(rt, idx, key, n, payload, cause, causeRateLimit, host, due, before)
	}
	ok, due, err := notify.TakeAll(ctx, tx, lim, f.now, f.fence.Token, false)
	if err != nil || ok {
		return ok, err
	}
	return false, f.coalesce(rt, idx, key, n, payload, cause, causeRateLimit, host, due, nil)
}

// coalesce adds the notification to the integration's open digest of cause (join), after the members before, which come from another digest.
func (f *flusher) coalesce(rt route, idx int, key [32]byte, n *notify.Notification, payload []byte, cause, reason, host string, due time.Time, before []store.DigestMember) error {
	for _, m := range before {
		if _, err := f.join(rt, idx, m, cause, reason, host, due); err != nil {
			return err
		}
	}
	// The database's time, as the created_at of a later job is, under the group's lock (#789). The payload has more
	// than n: the thread.
	var placed notify.Notification
	if err := json.Unmarshal(payload, &placed); err != nil {
		return fmt.Errorf("dispatch: digest member: %w", err)
	}
	at, err := f.tx.ClockNow(f.ctx())
	if err != nil {
		return err
	}
	placed.CollectedAt = &at
	if payload, err = json.Marshal(placed); err != nil {
		return fmt.Errorf("dispatch: digest member: %w", err)
	}
	jk := notify.JobKey(key[:], idx)
	added, err := f.join(rt, idx, store.DigestMember{IdemKey: jk[:], Payload: payload, CoalescedAt: f.now, Lineage: f.lin}, cause, reason, host, due)
	if err != nil || !added {
		return err
	}
	if f.out.coalesced == nil {
		f.out.coalesced = map[string]int{}
	}
	f.out.coalesced[cause]++
	return nil
}

// join adds the member to the integration's open digest of cause, opening one due at
// due (no earlier than its sealed digests) when there is none, and records a coalesced row naming
// the digest's job. A key already a member adds nothing.
func (f *flusher) join(rt route, idx int, m store.DigestMember, cause, reason, host string, due time.Time) (bool, error) {
	ctx, tx := f.ctx(), f.tx
	cp, uid := rt.snap.Receiver, rt.uids[idx]
	ix := int16(min(idx, 1<<15-1)) // #nosec G115 -- bounded above
	var n notify.Notification
	if err := json.Unmarshal(m.Payload, &n); err != nil {
		return false, fmt.Errorf("dispatch: digest member: %w", err)
	}
	dg, ok, err := tx.OpenDigest(ctx, cp, uid, cause)
	if err != nil {
		return false, err
	}
	if !ok {
		sealed, err := tx.SealedDigestsDue(ctx, cp, uid, cause)
		if err != nil {
			return false, err
		}
		if sealed != nil {
			due = maxTime(due, *sealed)
		}
		id, err := core.NewID()
		if err != nil {
			return false, fmt.Errorf("dispatch: digest id: %w", err)
		}
		job, err := core.NewID()
		if err != nil {
			return false, fmt.Errorf("dispatch: digest job id: %w", err)
		}
		dg = store.Digest{ID: id, JobID: job, ContactPointID: cp, IntegrationUID: uid, IntegrationIdx: ix, IntegrationKind: rt.kinds[idx], Cause: cause,
			Host: host, State: "open", OpenedAt: f.now, DueAt: due}
		if err := tx.CreateDigest(ctx, dg, f.fence.Token); err != nil {
			return false, err
		}
	}
	seq, err := tx.AddDigestMemberOf(ctx, dg.ID, m.IdemKey, m.Payload, m.CoalescedAt, m.Lineage)
	if err != nil || seq == 0 {
		return false, err
	}
	gk := sha256.Sum256([]byte(n.GroupKey))
	return true, tx.InsertDeliveryDecision(ctx, store.DeliveryAttempt{JobID: dg.JobID, Status: "coalesced", Reason: reason, ContactPointID: cp,
		IntegrationIdx: ix, IntegrationKind: rt.kinds[idx], GroupKey: gk[:], RouteID: n.RouteID, RoutePath: n.RoutePath, Fencing: f.fence.Token})
}

// scheduleMatch reports whether an email digest of severities sev takes n: it has an alert and
// every alert's severity label is one of sev.
func scheduleMatch(n *notify.Notification, sev []string) bool {
	if n == nil || len(n.Alerts) == 0 {
		return false
	}
	for _, a := range n.Alerts {
		s, ok := a.Labels["severity"]
		if !ok || !slices.Contains(sev, s) {
			return false
		}
	}
	return true
}

// DigestKey is a digest's key: SHA-256("dg1" ‖ org ‖ digest id). Its job's key is
// notify.JobKey(DigestKey, integration index).
func DigestKey(org core.OrgID, digest uuid.UUID) [32]byte {
	b := make([]byte, 0, 3+16+16)
	b = append(b, "dg1"...)
	b = append(b, org[:]...)
	b = append(b, digest[:]...)
	return sha256.Sum256(b)
}

// buildDigest is a digest job's payload (§3.4): the @digest group of its integration, firing when
// any member fires, unthreaded, with the members' full payloads and keys by seq, the union of
// their pause rules (or of their alerts' rules), and from/to the first and last coalescing time.
func buildDigest(dg store.Digest, ms []store.DigestMember) (notify.Notification, error) {
	d := &model.Digest{Cause: dg.Cause, Host: dg.Host}
	status := "resolved"
	rules := []uuid.UUID{}
	for i, m := range ms {
		var n notify.Notification
		if err := json.Unmarshal(m.Payload, &n); err != nil {
			return notify.Notification{}, fmt.Errorf("dispatch: digest member %d: %w", m.Seq, err)
		}
		n.Digest = nil // never nested
		// The first and the last time: members that came from another digest are not in their order.
		if at := m.CoalescedAt.UTC(); i == 0 {
			d.From, d.To = at, at
		} else if at.Before(d.From) {
			d.From = at
		} else {
			d.To = maxTime(d.To, at)
		}
		if n.Status == "firing" {
			status = "firing"
		}
		if n.PauseCheckRules != nil {
			rules = append(rules, *n.PauseCheckRules...)
		} else {
			for _, a := range n.Alerts {
				if a.RuleID != uuid.Nil {
					rules = append(rules, a.RuleID)
				}
			}
		}
		d.Members = append(d.Members, n)
		d.Keys = append(d.Keys, hex.EncodeToString(m.IdemKey))
	}
	slices.SortFunc(rules, func(a, b uuid.UUID) int { return bytes.Compare(a[:], b[:]) })
	rules = slices.Compact(rules)
	return notify.Notification{V: 1, GroupKey: model.DigestGroupKeyPrefix + dg.ContactPointID.String() + "|" + dg.IntegrationUID, Status: status,
		RouteID: "digest", Reason: "digest", RoutePath: []string{"digest"}, GroupLabels: map[string]string{}, CommonLabels: map[string]string{},
		CommonAnnotations: map[string]string{}, Alerts: []notify.Alert{}, PauseCheckRules: &rules, Digest: d}, nil
}

// flushedDigest is what one committed digest flush did.
type flushedDigest struct {
	enqueued bool
	cause    string
	members  int
	dg       store.Digest
}

// flushDigests is the digest phase of a pass (§4.3): each organisation's due digests (every open
// one while the limits are not active, and those whose limits are gone), each in its own fenced
// transaction until end. A fenced or ended term, or a cancelled pass, is returned.
func (d *Dispatcher) flushDigests(ctx context.Context, w writer, order []core.OrgID, end time.Time) error {
	hosts := d.hostKeys()
	// Once the alert history could not be read in time, the pass's other digests go out whole without waiting
	// for it (#789).
	readable := true
	for _, org := range order {
		if !time.Now().Before(end) {
			return nil
		}
		now := d.now()
		var ids []uuid.UUID
		err := d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			active, err := tx.LimitsActive(ctx)
			if err != nil {
				return err
			}
			ids, err = tx.DueDigests(ctx, now, digestBatch, !active, hosts)
			return err
		})
		if err != nil {
			if fatal(ctx, err) {
				return err
			}
			d.failed("digest", org, err)
			continue
		}
		for _, id := range ids {
			if !time.Now().Before(end) {
				return nil
			}
			var told toldAlerts
			if readable {
				told, readable = d.toldSince(ctx, org, id)
			}
			var out flushedDigest
			err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
				out = flushedDigest{}
				return d.flushDigest(ctx, tx, org, id, told, d.now(), w.Fence(), &out)
			})
			if err != nil {
				if fatal(ctx, err) {
					return err
				}
				d.failed("digest", org, err)
				continue
			}
			if out.enqueued {
				d.m.digestJobs.WithLabelValues(out.cause).Inc()
				d.log.Info("alerting_digest_flushed", "org", org.String(), "contact_point", out.dg.ContactPointID.String(),
					"integration", out.dg.IntegrationUID, "cause", out.cause, "members", out.members)
			}
		}
	}
	return nil
}

// errNoDigestMember is an open digest without members (never written by this release).
var errNoDigestMember = errors.New("dispatch: a digest without members")

// flushDigest is one digest's flush transaction (§4.3): while the limits are active a digest with
// limits waits for its due time and for a token of every admission log (else it moves to the
// tokens' return), without what its groups were told since (#789): one with nothing left is deleted; then its job is enqueued (invisible to a schema-21 claim) with the members'
// payload, and the digest is marked sending: pending until the job's body is frozen.
func (d *Dispatcher) flushDigest(ctx context.Context, tx *store.OrgTx, org core.OrgID, id uuid.UUID, told toldAlerts, now time.Time, fence core.Fence,
	out *flushedDigest) error {
	if err := tx.MarkDispatcher(ctx); err != nil {
		return err
	}
	active, err := tx.LimitsActive(ctx)
	if err != nil {
		return err
	}
	dg, ok, err := tx.LockDigest(ctx, id)
	if err != nil || !ok || dg.State != "open" {
		return err
	}
	// The contact point's delivery settings; a deleted one takes T16-014's defaults and no limit
	// (its job then fails "contact point deleted").
	rt := route{maxAttempts: 6, timeoutMs: 10000}
	scheduled := false
	cp, err := tx.ContactPointByID(ctx, dg.ContactPointID)
	switch {
	case errors.Is(err, core.ErrNotFound):
	case err != nil:
		return err
	default:
		if rt, err = decodeRoute(store.RouteSnapshot{Found: true, Receiver: cp.ID, Delivery: cp.Delivery, Integrations: cp.Integrations}); err != nil {
			return err
		}
		if i := slices.Index(rt.uids, dg.IntegrationUID); i >= 0 {
			scheduled = rt.digests[i] != nil
		}
	}
	host := dg.Host
	if host == "" && len(d.o.HostLimits) > 0 {
		if host, _, err = tx.IntegrationHost(ctx, dg.ContactPointID, dg.IntegrationUID); err != nil {
			return err
		}
	}
	var lim map[string]RateLimit
	if active {
		lim = notify.Limits("a", dg.ContactPointID, dg.IntegrationUID, rt.rateLimit, host, d.o.HostLimits)
		if dg.Cause == causeAfterMute {
			lim = notify.AfterMuteLimits(lim)
		}
		if dg.DueAt.After(now) && (len(lim) > 0 || (dg.Cause == causeSchedule && scheduled)) {
			return nil
		}
	}
	ms, err := tx.DigestMembers(ctx, dg.ID)
	if err != nil {
		return err
	}
	if len(ms) == 0 {
		return errNoDigestMember
	}
	if ms, err = dropTold(ms, told, cp.Version); err != nil {
		return err
	}
	if len(ms) == 0 {
		return tx.DeleteDigest(ctx, dg.ID)
	}
	ok, due, err := notify.TakeAll(ctx, tx, lim, now, fence.Token, false)
	if err != nil {
		return err
	}
	if !ok {
		return tx.MoveDigest(ctx, dg.ID, due, fence.Token)
	}
	n, err := buildDigest(dg, ms)
	if err != nil {
		return err
	}
	payload, err := json.Marshal(n)
	if err != nil {
		return fmt.Errorf("dispatch: digest payload: %w", err)
	}
	key := DigestKey(org, dg.ID)
	if _, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: dg.JobID, IdemKey: notify.JobKey(key[:], int(dg.IntegrationIdx)),
		ContactPointID: dg.ContactPointID, IntegrationUID: dg.IntegrationUID, IntegrationIdx: dg.IntegrationIdx, IntegrationKind: dg.IntegrationKind,
		Kind: "notification", MaxAttempts: rt.maxAttempts, TimeoutMs: rt.timeoutMs, Lifetime: d.o.JobLifetime, Fencing: fence.Token, Payload: payload,
		DigestDue: true, AfterMute: dg.Cause == causeAfterMute}}); err != nil {
		return err
	}
	if err := tx.MarkDigestSending(ctx, dg.ID, fence.Token); err != nil {
		return err
	}
	*out = flushedDigest{enqueued: true, cause: dg.Cause, members: len(ms), dg: dg}
	return nil
}

// What a digest's groups were told since (#789, ADR-0086 §8). A digest has no place in its groups' order, so when it is
// built it leaves out the alerts that a later message of the group told. The read is bounded, as that of the new
// alerts is (#783), and has a transaction of its own before the flush's, which an error would abort.
const (
	toldLimit     = time.Second            // all of the read, the wait for a connection included
	toldStatement = 900 * time.Millisecond // its statement
	toldCleanup   = 100 * time.Millisecond // the rollback of one that ran out of time
)

// toldAlerts is what a digest's groups were told since: by member key and index of its alert, as read for one version of
// the contact point. The zero value leaves nothing out.
type toldAlerts struct {
	version int64
	alerts  map[string][]bool
}

// toldSince reads which alerts of the digest a later message told. Any doubt keeps an alert: a member without its time of
// collection (an older dispatcher's) keeps the whole digest, since another member's news may be what makes its own
// out of date; an alert without a key; a message queued before the contact point's last change, which may have
// gone elsewhere or named less; and a read that fails, which is logged and reported as false.
func (d *Dispatcher) toldSince(ctx context.Context, org core.OrgID, id uuid.UUID) (toldAlerts, bool) {
	lctx, cancel := context.WithTimeout(ctx, toldLimit)
	defer cancel()
	var out toldAlerts
	err := d.o.DB.TxWith(lctx, org, store.TxOptions{RollbackLimit: toldCleanup}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, toldStatement); err != nil {
			return err
		}
		dg, ok, err := tx.LockDigest(ctx, id)
		if err != nil || !ok {
			return err
		}
		cp, err := tx.ContactPointByID(ctx, dg.ContactPointID)
		if errors.Is(err, core.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		ms, err := tx.DigestMembers(ctx, id)
		if err != nil {
			return err
		}
		var ask []store.CollectedAlert
		var flags []*bool // by index of ask
		alerts := make(map[string][]bool, len(ms))
		for _, m := range ms {
			var n notify.Notification
			if err := json.Unmarshal(m.Payload, &n); err != nil {
				return fmt.Errorf("dispatch: digest member %d: %w", m.Seq, err)
			}
			if n.CollectedAt == nil {
				return nil
			}
			told := make([]bool, len(n.Alerts))
			alerts[string(m.IdemKey)] = told
			for i, a := range n.Alerts {
				key, err := hex.DecodeString(a.Key)
				if err != nil || len(key) != 24 {
					continue
				}
				ask = append(ask, store.CollectedAlert{Rule: uuid.UUID(key[:16]), LabelsHash: [8]byte(key[16:]), State: a.Labels["pulsus_state"], StartsAt: a.StartsAt,
					Ended: a.Status != "firing", Group: sha256.Sum256([]byte(n.GroupKey)), Since: maxTime(*n.CollectedAt, cp.UpdatedAt)})
				flags = append(flags, &told[i])
			}
		}
		res, err := tx.ToldSince(ctx, cp.ID, dg.IntegrationUID, namedAlerts(dg.IntegrationKind, cp.Templates), ask)
		if err != nil {
			return err
		}
		for i := range res {
			*flags[i] = res[i]
		}
		out = toldAlerts{version: cp.Version, alerts: alerts}
		return nil
	})
	if err != nil {
		d.log.Warn("alerting_digest_told_failed", "org", org.String(), "digest", id.String(), "error", err.Error())
		return toldAlerts{}, false
	}
	return out, true
}

// dropTold takes the alerts in told out of the members, and the members that have none left. A contact point that was
// saved since the read keeps everything.
func dropTold(ms []store.DigestMember, told toldAlerts, version int64) ([]store.DigestMember, error) {
	if told.version != version {
		return ms, nil
	}
	out := make([]store.DigestMember, 0, len(ms))
	for _, m := range ms {
		if gone := told.alerts[string(m.IdemKey)]; slices.Contains(gone, true) {
			var n notify.Notification
			if err := json.Unmarshal(m.Payload, &n); err != nil {
				return nil, fmt.Errorf("dispatch: digest member %d: %w", m.Seq, err)
			}
			rest, left := withoutTold(n, gone)
			if !left {
				continue
			}
			var err error
			if m.Payload, err = json.Marshal(rest); err != nil {
				return nil, fmt.Errorf("dispatch: digest member %d: %w", m.Seq, err)
			}
		}
		out = append(out, m)
	}
	return out, nil
}

// withoutTold is n without the alerts that were told, by index: its status, its common labels and annotations, and the rules
// whose pause holds it are those of the rest. It reports false when every alert was told.
func withoutTold(n notify.Notification, told []bool) (notify.Notification, bool) {
	if !slices.Contains(told, true) {
		return n, true
	}
	rest := make([]notify.Alert, 0, len(n.Alerts))
	stay, gone := map[uuid.UUID]bool{}, map[uuid.UUID]bool{} // rules
	n.Status = "resolved"
	for i, a := range n.Alerts {
		if told[i] {
			gone[a.RuleID] = true
			continue
		}
		rest, stay[a.RuleID] = append(rest, a), true
		if a.Status == "firing" {
			n.Status = "firing"
		}
	}
	n.Alerts = rest
	n.CommonLabels = common(rest, func(a notify.Alert) map[string]string { return a.Labels })
	n.CommonAnnotations = common(rest, func(a notify.Alert) map[string]string { return a.Annotations })
	if n.PauseCheckRules != nil {
		rules := slices.DeleteFunc(slices.Clone(*n.PauseCheckRules), func(r uuid.UUID) bool { return gone[r] && !stay[r] })
		n.PauseCheckRules = &rules
	}
	return n, len(rest) > 0
}

// namedAlerts is how many alerts a message of kind can have for each to be named in it. A webhook's body has them all; the
// default texts list ten and count the rest; a push names one; what an own text (templates) names is not known.
func namedAlerts(kind string, templates []byte) int64 {
	if kind == "webhook" {
		return math.MaxInt64
	}
	var own core.ContactPointTemplates
	if len(templates) > 0 && json.Unmarshal(templates, &own) != nil || own.Text != nil {
		return 1
	}
	switch kind {
	case "email", "slack", "teams":
		return 10
	}
	return 1
}
