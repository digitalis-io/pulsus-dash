package dispatch

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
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

// The digest causes and the coalesced rows' reasons.
const (
	causeRateLimit = "rate_limit"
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
// due when the tokens return.
func (f *flusher) admit(rt route, idx int, key [32]byte, n *notify.Notification, payload []byte) (bool, error) {
	ctx, tx := f.ctx(), f.tx
	cp, uid := rt.snap.Receiver, rt.uids[idx]
	if dg := rt.digests[idx]; dg != nil && scheduleMatch(n, dg.Severities) {
		return false, f.coalesce(rt, idx, key, n, payload, causeSchedule, causeSchedule, "", f.now.Add(time.Duration(dg.IntervalSeconds)*time.Second))
	}
	host := ""
	if len(f.d.o.HostLimits) > 0 {
		h, ok, err := tx.IntegrationHost(ctx, cp, uid)
		if err != nil {
			return false, err
		}
		if !ok {
			f.out.hostUnknown++
			f.d.log.Warn("alerting_host_unknown", "org", f.org.String(), "contact_point", cp.String(), "integration", uid)
			return false, f.coalesce(rt, idx, key, n, payload, causeRateLimit, reasonUnknown, "", f.now)
		}
		host = h
	}
	lim := notify.Limits("a", cp, uid, rt.rateLimit, host, f.d.o.HostLimits)
	if len(lim) == 0 {
		return true, nil
	}
	_, maxDue, err := tx.PendingDigests(ctx, cp, uid, host)
	if err != nil {
		return false, err
	}
	if maxDue != nil {
		_, due, err := notify.TakeAll(ctx, tx, lim, f.now, f.fence.Token, true)
		if err != nil {
			return false, err
		}
		return false, f.coalesce(rt, idx, key, n, payload, causeRateLimit, causeRateLimit, host, maxTime(*maxDue, due))
	}
	ok, due, err := notify.TakeAll(ctx, tx, lim, f.now, f.fence.Token, false)
	if err != nil || ok {
		return ok, err
	}
	return false, f.coalesce(rt, idx, key, n, payload, causeRateLimit, causeRateLimit, host, due)
}

// coalesce adds the notification to the integration's open digest of cause, opening one due at
// due (no earlier than its sealed digests) when there is none, and records a coalesced row naming
// the digest's job. A key already a member adds nothing.
func (f *flusher) coalesce(rt route, idx int, key [32]byte, n *notify.Notification, payload []byte, cause, reason, host string, due time.Time) error {
	ctx, tx := f.ctx(), f.tx
	cp, uid := rt.snap.Receiver, rt.uids[idx]
	ix := int16(min(idx, 1<<15-1)) // #nosec G115 -- bounded above
	dg, ok, err := tx.OpenDigest(ctx, cp, uid, cause)
	if err != nil {
		return err
	}
	if !ok {
		sealed, err := tx.SealedDigestsDue(ctx, cp, uid, cause)
		if err != nil {
			return err
		}
		if sealed != nil {
			due = maxTime(due, *sealed)
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("dispatch: digest id: %w", err)
		}
		job, err := core.NewID()
		if err != nil {
			return fmt.Errorf("dispatch: digest job id: %w", err)
		}
		dg = store.Digest{ID: id, JobID: job, ContactPointID: cp, IntegrationUID: uid, IntegrationIdx: ix, IntegrationKind: rt.kinds[idx], Cause: cause,
			Host: host, State: "open", OpenedAt: f.now, DueAt: due}
		if err := tx.CreateDigest(ctx, dg, f.fence.Token); err != nil {
			return err
		}
	}
	// Its place in the group's order, under the group's lock (#789). The payload has more than n: the thread.
	var placed notify.Notification
	if err := json.Unmarshal(payload, &placed); err != nil {
		return fmt.Errorf("dispatch: digest member: %w", err)
	}
	if placed.OrderSeq, err = tx.NextOrderSeq(ctx); err != nil {
		return err
	}
	if payload, err = json.Marshal(placed); err != nil {
		return fmt.Errorf("dispatch: digest member: %w", err)
	}
	jk := notify.JobKey(key[:], idx)
	seq, err := tx.AddDigestMemberOf(ctx, dg.ID, jk[:], payload, f.now, f.lin)
	if err != nil || seq == 0 {
		return err
	}
	gk := sha256.Sum256([]byte(n.GroupKey))
	if err := tx.InsertDeliveryDecision(ctx, store.DeliveryAttempt{JobID: dg.JobID, Status: "coalesced", Reason: reason, ContactPointID: cp,
		IntegrationIdx: ix, IntegrationKind: rt.kinds[idx], GroupKey: gk[:], RouteID: n.RouteID, RoutePath: n.RoutePath, Fencing: f.fence.Token}); err != nil {
		return err
	}
	if f.out.coalesced == nil {
		f.out.coalesced = map[string]int{}
	}
	f.out.coalesced[cause]++
	return nil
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
		if i == 0 {
			d.From = m.CoalescedAt.UTC()
		}
		d.To = m.CoalescedAt.UTC()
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
			var out flushedDigest
			err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
				out = flushedDigest{}
				return d.flushDigest(ctx, tx, org, id, d.now(), w.Fence(), &out)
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

// flushDigest is one digest's flush transaction (§4.3). Once it is due, the groups with an earlier single message
// under way leave it (#789), and a digest without members is deleted. While the limits are active a digest with
// limits waits for its due time and for a token of every admission log (else it moves to the
// tokens' return); then its job is enqueued (invisible to a schema-21 claim) with the members'
// payload, and the digest is marked sending: pending until the job's body is frozen.
func (d *Dispatcher) flushDigest(ctx context.Context, tx *store.OrgTx, org core.OrgID, id uuid.UUID, now time.Time, fence core.Fence,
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
		if dg.DueAt.After(now) && (len(lim) > 0 || (dg.Cause == causeSchedule && scheduled)) {
			return nil
		}
	}
	ms, err := tx.DigestMembers(ctx, dg.ID)
	if err != nil {
		return err
	}
	if ms, err = d.leaveBehindEarlier(ctx, tx, dg, rt, ms, fence.Token); err != nil {
		return err
	}
	if len(ms) == 0 {
		return tx.DeleteDigest(ctx, dg.ID) // every group left it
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
		DigestDue: true}}); err != nil {
		return err
	}
	if err := tx.MarkDigestSending(ctx, dg.ID, fence.Token); err != nil {
		return err
	}
	*out = flushedDigest{enqueued: true, cause: dg.Cause, members: len(ms), dg: dg}
	return nil
}

// The order of a digest and the single messages of its groups (#789, ADR-0086 §8): a group leaves an open digest
// when a single message of it is queued (leaveOpen), and when the digest is built while an earlier one is
// under way (leaveBehindEarlier). It leaves as one message, whatever the number of its members.
const (
	// leaveWait is the shortest wait of the news that a new single message overtakes: longer than the 20 s
	// for which a message waits for an earlier one (#772), so the new one passes it.
	leaveWait  = time.Minute
	reasonLeft = "digest_left"
)

// leaveOpen takes the group's collected news out of the integration's open digests, before a newer single message
// of the group is queued: it waits as a single message until its digest's time. The newer one passes it and
// tells its ends (#772), and it is then skipped; if the newer one fails for good, it is sent.
func (f *flusher) leaveOpen(rt route, idx int, groupKey string) error {
	cp, uid := rt.snap.Receiver, rt.uids[idx]
	open, err := f.tx.TakeOpenMembers(f.ctx(), cp, uid, groupKey)
	if err != nil || len(open) == 0 {
		return err
	}
	ms, due := make([]store.DigestMember, 0, len(open)), f.now
	for _, m := range open {
		ms, due = append(ms, m.DigestMember), maxTime(due, m.DueAt)
	}
	ix := int16(min(idx, 1<<15-1)) // #nosec G115 -- bounded above
	dg := store.Digest{ContactPointID: cp, IntegrationUID: uid, IntegrationIdx: ix, IntegrationKind: rt.kinds[idx]}
	return leave(f.ctx(), f.tx, dg, rt, ms, max(due.Sub(f.now), leaveWait), f.d.o.JobLifetime, f.fence.Token)
}

// leaveBehindEarlier takes each group that has an earlier single message under way out of the locked, due digest, and
// returns the members that stay. A group with a member that has no place (an older dispatcher's) stays.
func (d *Dispatcher) leaveBehindEarlier(ctx context.Context, tx *store.OrgTx, dg store.Digest, rt route, ms []store.DigestMember,
	fence int64) ([]store.DigestMember, error) {
	type group struct {
		first int64 // its first place, 0 when a member has none
		ms    []store.DigestMember
	}
	var groups []*group
	var lanes [][]byte
	byLane := map[string]*group{}
	for _, m := range ms {
		n, lane, err := memberLane(dg, m)
		if err != nil {
			return nil, err
		}
		g := byLane[string(lane)]
		if g == nil {
			g = &group{first: n.OrderSeq}
			byLane[string(lane)], groups, lanes = g, append(groups, g), append(lanes, lane)
		}
		g.first, g.ms = min(g.first, n.OrderSeq), append(g.ms, m)
	}
	seqs := make([]int64, 0, len(groups))
	for _, g := range groups {
		seqs = append(seqs, g.first)
	}
	earlier, err := tx.EarlierInLane(ctx, lanes, seqs)
	if err != nil {
		return nil, err
	}
	var gone []int64
	for i, g := range groups {
		if !earlier[i] {
			continue
		}
		if err := leave(ctx, tx, dg, rt, g.ms, 0, d.o.JobLifetime, fence); err != nil {
			return nil, err
		}
		for _, m := range g.ms {
			gone = append(gone, m.Seq)
		}
	}
	if len(gone) == 0 {
		return ms, nil
	}
	if err := tx.DeleteDigestMembers(ctx, dg.ID, gone); err != nil {
		return nil, err
	}
	return slices.DeleteFunc(ms, func(m store.DigestMember) bool { return slices.Contains(gone, m.Seq) }), nil
}

// memberLane is a digest member's notification and its group's order lane.
func memberLane(dg store.Digest, m store.DigestMember) (notify.Notification, []byte, error) {
	var n notify.Notification
	if err := json.Unmarshal(m.Payload, &n); err != nil {
		return n, nil, fmt.Errorf("dispatch: digest member %d: %w", m.Seq, err)
	}
	return n, notify.JobOrderKey(dg.IntegrationKind, dg.ContactPointID, dg.IntegrationUID, n.GroupKey, n.Thread), nil
}

// leave queues one group's members, all with a place, as single messages in the group's lane, each at its place and
// under its own key. The last is due after wait. The earlier ones are stored as superseded, so they are never
// sent: the last, or a newer message that passes it, takes over their ends. The last gets a digest_left row,
// the earlier ones the decision row of a skipped message.
func leave(ctx context.Context, tx *store.OrgTx, dg store.Digest, rt route, ms []store.DigestMember, wait, lifetime time.Duration, fence int64) error {
	type placed struct {
		store.DigestMember
		n    notify.Notification
		lane []byte
	}
	all := make([]placed, 0, len(ms))
	for _, m := range ms {
		n, lane, err := memberLane(dg, m)
		if err != nil {
			return err
		}
		if len(m.IdemKey) != 32 {
			return fmt.Errorf("dispatch: digest member %d: a key of %d bytes", m.Seq, len(m.IdemKey))
		}
		all = append(all, placed{m, n, lane})
	}
	slices.SortFunc(all, func(a, b placed) int { return cmp.Compare(a.n.OrderSeq, b.n.OrderSeq) })
	jobs := make([]store.LaneJob, 0, len(all))
	for i, m := range all {
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("dispatch: job id: %w", err)
		}
		last := i == len(all)-1
		jobs = append(jobs, store.LaneJob{Seq: m.n.OrderSeq, CreatedAt: m.CoalescedAt, Wait: wait, Superseded: !last, NewDeliveryJob: store.NewDeliveryJob{ID: id,
			IdemKey: [32]byte(m.IdemKey), ContactPointID: dg.ContactPointID, IntegrationUID: dg.IntegrationUID, IntegrationIdx: dg.IntegrationIdx,
			IntegrationKind: dg.IntegrationKind, Kind: "notification", MaxAttempts: rt.maxAttempts, TimeoutMs: rt.timeoutMs, Lifetime: lifetime,
			Fencing: fence, Payload: m.Payload, LineageID: m.Lineage, OrderKey: m.lane}})
		gk := sha256.Sum256([]byte(m.n.GroupKey))
		row := store.DeliveryAttempt{JobID: id, Status: "coalesced", Reason: reasonLeft, ContactPointID: dg.ContactPointID, IntegrationIdx: dg.IntegrationIdx,
			IntegrationKind: dg.IntegrationKind, GroupKey: gk[:], RouteID: m.n.RouteID, RoutePath: m.n.RoutePath, Fencing: fence}
		if !last {
			row.Status, row.Reason, row.Error = "expired", "superseded", "superseded: newer notification"
		}
		if err := tx.InsertDeliveryDecision(ctx, row); err != nil {
			return err
		}
	}
	_, err := tx.EnqueueInLane(ctx, jobs)
	return err
}
