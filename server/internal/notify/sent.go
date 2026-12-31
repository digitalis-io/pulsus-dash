package notify

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The one rule of the order (ADR-0086 §10): a receiver never gets news of an alert in a group that is older than what was already sent to it. It is kept here alone, in the transaction that
// marks a send, for every message of a kind whose messages are all sent, in every form: single, digest, the rest of one, short form, retried or not, after a mute or not. What orders the
// messages before (the lane, the claim, the digests) is for speed and for what reads well.

const (
	// sentStatement is the time for each statement of the check. When it runs out the message is put off (stuckPark), never sent unchecked.
	sentStatement = 5 * time.Second
	// sentHoldMax is how long a message waits at most before it asks again whether another of one of its groups is still being sent.
	sentHoldMax = time.Second
)

// errSentUnread marks an error of the check.
var errSentUnread = errors.New("notify: what was sent since could not be read")

// ordered reports whether the job is one of those that the rule is for: the dispatcher's messages in a lane and digests. An Ordered kind sends only the latest of a lane.
func (r *job) ordered() bool {
	return r.j.Kind == "notification" && (r.inOrder() || r.n.Digest != nil)
}

// NewsOf is where a message goes, and when its job was made: Lane and Seq are its lane and its place there, nil and 0 for a digest, whose members have their own.
type NewsOf struct {
	ContactPoint uuid.UUID
	Integration  string
	Lane         []byte
	Seq          int64
	CreatedAt    time.Time
}

// groupLanes are the groups of a digest, each once, and their lanes, in the order in which the lanes are locked.
func groupLanes(of NewsOf, n *Notification) (groups []string, lanes [][]byte) {
	type lane struct {
		group string
		key   []byte
	}
	var ls []lane
	seen := map[string]bool{}
	for _, m := range bodyMembers(n.Digest) {
		if !seen[m.GroupKey] {
			seen[m.GroupKey] = true
			ls = append(ls, lane{m.GroupKey, OrderKey(of.ContactPoint, of.Integration, m.GroupKey)})
		}
	}
	slices.SortFunc(ls, func(a, b lane) int { return bytes.Compare(a.key, b.key) })
	for _, l := range ls {
		groups, lanes = append(groups, l.group), append(lanes, l.key)
	}
	return groups, lanes
}

// bodyMembers are the members that the digest's body has, all of them before it has one.
func bodyMembers(d *model.Digest) []Notification {
	if d.Sent > 0 {
		return d.Members[:min(d.Sent, len(d.Members))]
	}
	return d.Members
}

// said is what one message said of a group, or, if it waits, will say.
type said struct {
	seq   int64
	waits bool
	runs  map[AlertRef]bool // those that fire by it, told or carried
	keys  map[string]bool   // their keys, in whatever state
}

// OldNews are the alerts of n that are older than what was delivered to its integration since, by notification (a digest's members, else n itself) and alert, and whether n has old news:
//
//   - one that fires, if the latest message since then has it neither as firing in the same state from the same start nor as carried: it is over, or goes on in another state or from another
//     start, which that message or one before it told. One that the latest has too is news no longer, but true, and that message may have cut it from its text: it stays;
//   - one that ended, if any message since then has the alert as firing or carried: it goes on, or began anew.
//
// A digest can wait long, and stands in no line with the other messages of its groups. So it also leaves out what isn't true any more by a single message that still waits: that an alert fires which is
// over, or is over which runs again. One that goes on in another state stays: nobody told that yet.
//
// So nothing is left out that nobody else tells, but the end of an alert that began again, and an alert that began and ended without the receiver hearing of it.
//
// It sets n.GroupFires, of a single message with old news: whether the latest message since has any alert of the group as firing or carried. That it did and does no more is old news too, and so is that the group is
// over ("resolved") when that message has one.
func OldNews(ctx context.Context, tx *store.OrgTx, of NewsOf, n *Notification) ([][]bool, bool, error) {
	parts, seqs := []Notification{*n}, []int64{of.Seq}
	var lanes [][]byte
	if d := n.Digest; d != nil {
		parts = bodyMembers(d)
		seqs = make([]int64, len(parts))
		for i, m := range parts {
			seqs[i] = m.Seq
		}
	}
	since, after := of.CreatedAt, map[string]int64{}
	ask := func(group string, seq int64, at time.Time) {
		if at.Before(since) {
			since = at
		}
		if a, ok := after[group]; seq > 0 && (!ok || seq < a) {
			after[group] = seq
		}
	}
	took := map[AlertRef]int64{} // of a single message: the place of the one that told the alert
	for i, p := range parts {
		at := of.CreatedAt
		if p.CollectedAt != nil {
			at = *p.CollectedAt
		}
		ask(p.GroupKey, seqs[i], at)
	}
	for _, t := range n.Took {
		if t.Seq > 0 {
			t.StartsAt = t.StartsAt.UTC()
			took[t.AlertRef] = t.Seq
			ask(n.GroupKey, t.Seq, t.At)
		}
	}
	groups, afters := make([]string, 0, len(after)), make([]int64, 0, len(after))
	for g, a := range after {
		groups, afters = append(groups, g), append(afters, a)
		if of.Lane == nil { // a message in a lane is skipped when a later one of it was delivered
			lanes = append(lanes, OrderKey(of.ContactPoint, of.Integration, g))
		}
	}
	rows, err := tx.SentAfter(ctx, of.ContactPoint, of.Integration, groups, afters, lanes, since, n.Digest != nil)
	if err != nil || len(rows) == 0 {
		return nil, false, err
	}
	sent := make(map[string][]said, len(rows))
	for _, r := range rows {
		s := said{seq: r.Seq, waits: r.Waits, runs: map[AlertRef]bool{}, keys: map[string]bool{}}
		for _, b := range [][]byte{r.Fires, r.Carried} {
			var refs []AlertRef
			if err := json.Unmarshal(b, &refs); err != nil {
				return nil, false, fmt.Errorf("notify: what a group was sent: %w", err)
			}
			for _, a := range refs {
				a.StartsAt = a.StartsAt.UTC()
				s.runs[a], s.keys[a.Key] = true, true
			}
		}
		sent[r.Group] = append(sent[r.Group], s)
	}
	old, found := make([][]bool, len(parts)), false
	for i := range parts {
		old[i] = make([]bool, len(parts[i].Alerts))
		if seqs[i] == 0 {
			continue
		}
		for k := range parts[i].Alerts {
			a := &parts[i].Alerts[k]
			seq := seqs[i]
			if s, ok := took[refOf(a)]; ok {
				seq = s
			}
			old[i][k] = a.Key != "" && isOld(a, seq, sent[parts[i].GroupKey])
			found = found || old[i][k]
		}
	}
	if n.Digest == nil {
		if l := latestSent(sent[n.GroupKey], of.Seq); l != nil && (found || n.GroupFires || n.Status == "resolved") {
			fires := len(l.runs) > 0
			found, n.GroupFires = found || fires != n.GroupFires, fires
		}
	}
	return old, found, nil
}

// latestSent is the latest message of sent that was delivered, if it is later than the place seq.
func latestSent(sent []said, seq int64) (latest *said) {
	for i := range sent {
		if s := &sent[i]; !s.waits && s.seq > seq && (latest == nil || s.seq > latest.seq) {
			latest = s
		}
	}
	return latest
}

// isOld is OldNews for the alert a of a message at the place seq.
func isOld(a *Alert, seq int64, sent []said) bool {
	var latest *said
	for i := range sent {
		s := &sent[i]
		if s.seq <= seq {
			continue
		}
		if a.Status != "firing" && s.keys[a.Key] {
			return true
		}
		if latest == nil || s.seq > latest.seq {
			latest = s
		}
	}
	delivered := latestSent(sent, seq)
	return a.Status == "firing" && (latest != nil && !latest.keys[a.Key] || delivered != nil && !delivered.runs[refOf(a)])
}

// sentSince keeps the rule in the mark's transaction, before anything that waits for a rule or takes a token. The locks of the groups' lanes are held until COMMIT, so of two messages of a
// group that are ready at once the later mark sees the other in flight. It reports how long the job waits for one that is, or else, for each notification of the message, which of its
// alerts are old, if any.
func (r *job) sentSince(ctx context.Context, tx *store.OrgTx) (wait time.Duration, old [][]bool, err error) {
	of := NewsOf{ContactPoint: r.j.ContactPointID, Integration: r.j.IntegrationUID, Lane: r.j.OrderKey, CreatedAt: r.j.CreatedAt}
	groups, lanes := []string{r.n.GroupKey}, [][]byte(nil)
	if r.n.Digest == nil {
		of.Seq = *r.j.OrderSeq // its lane is locked, and what goes on there is known (OrderLaneState)
	} else {
		groups, lanes = groupLanes(of, &r.n)
		for _, l := range lanes {
			if err := tx.LockOrderLane(ctx, l); err != nil {
				return 0, nil, err
			}
		}
	}
	if err := tx.SetStatementTimeout(ctx, sentStatement); err != nil {
		return 0, nil, err
	}
	until, now, err := tx.GroupsInFlight(ctx, r.j.ID, r.j.ContactPointID, r.j.IntegrationUID, groups, lanes)
	if err != nil {
		return 0, nil, fmt.Errorf("%w: %w", errSentUnread, err)
	}
	if until != nil {
		wait = min(sentHoldMax, max(until.Sub(now), laneHoldMin))
	} else if all, found, err := OldNews(ctx, tx, of, &r.n); err != nil {
		return 0, nil, fmt.Errorf("%w: %w", errSentUnread, err)
	} else if found {
		old = all
	}
	return wait, old, tx.DefaultStatementTimeout(ctx)
}

// leaveOut ends the job, whose message has old news, unsent, in the mark's transaction. What is left of the message goes on as a job of its own at the same place, due now, with a key of its own:
// a receiver may drop a second body under the first one's (ADR-0074 §4). It returns the rows of the job's end and the new job's id, a zero one when nothing is left.
func (r *job) leaveOut(ctx context.Context, tx *store.OrgTx, old [][]bool) (int64, uuid.UUID, error) {
	n, left := r.withoutOld(old)
	if left {
		// The insert of a job reads the contact point: before the job's row, as a save has it.
		if err := tx.ShareContactPoint(ctx, r.j.ContactPointID); err != nil {
			return 0, uuid.UUID{}, err
		}
	}
	rows, err := tx.SupersedeByNewer(ctx, r.j.ID, r.j.ClaimToken)
	if err != nil || rows == 0 {
		return 0, uuid.UUID{}, err
	}
	if err := tx.InsertDeliveryDecision(ctx, r.newerDecision()); err != nil || !left {
		return rows, uuid.UUID{}, err
	}
	payload, err := json.Marshal(n)
	if err != nil {
		return 0, uuid.UUID{}, fmt.Errorf("notify: what is left of a message: %w", err)
	}
	next := r.next("left1", "ln1", payload)
	if r.j.OrderKey == nil {
		if !r.short() { // a digest's job stays one, which a rule's resume wakes; its first claim makes the expiry of the lifetime that is left
			next.DigestDue, next.Lifetime = true, max(r.remaining(), time.Second)
		}
		if _, err = tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{next}); err == nil && r.j.Gated {
			err = tx.GateDeliveryJob(ctx, next.ID) // the members' lineages went with the freeze
		}
	} else {
		_, err = tx.EnqueueInLane(ctx, []store.LaneJob{{NewDeliveryJob: next, Seq: *r.j.OrderSeq, CreatedAt: r.j.CreatedAt.Add(time.Microsecond)}})
	}
	return rows, next.ID, err
}

// next is a job that goes on for r's with another payload, under an id and a key made of r's.
func (r *job) next(keyPrefix, idPrefix string, payload []byte) store.NewDeliveryJob {
	return store.NewDeliveryJob{ID: uuidOf(idPrefix, r.j.ID), IdemKey: sha256.Sum256(append([]byte(keyPrefix), r.j.IdemKey[:]...)),
		ContactPointID: r.j.ContactPointID, IntegrationUID: r.j.IntegrationUID, IntegrationIdx: r.j.IntegrationIdx, IntegrationKind: r.j.IntegrationKind,
		Kind: r.j.Kind, MaxAttempts: r.j.MaxAttempts, TimeoutMs: r.j.TimeoutMs, ExpiresAt: r.j.ExpiresAt, Fencing: r.j.Fencing, Payload: payload,
		LineageID: r.j.LineageID, OrderKey: r.j.OrderKey, AfterMute: r.j.AfterMute}
}

// withoutOld is the job's notification without the alerts old, false when nothing is left. A single message then takes nothing over any more: it has what it took. Of a digest these are the
// members that its body has: the others wait in a digest of their own (splitDigest).
func (r *job) withoutOld(old [][]bool) (Notification, bool) {
	n := r.n
	if n.Digest == nil {
		n, left := Without(n, old[0])
		n.Alone = true
		n.Took = slices.DeleteFunc(slices.Clone(n.Took), func(t TookRef) bool {
			t.StartsAt = t.StartsAt.UTC()
			return !slices.ContainsFunc(n.Alerts, func(a Alert) bool { return refOf(&a) == t.AlertRef })
		})
		return n, left
	}
	d := *n.Digest
	d.Members, d.Keys, n.Status = nil, nil, "resolved"
	for i, m := range bodyMembers(n.Digest) {
		m, left := Without(m, old[i])
		if !left {
			continue
		}
		if m.Status == "firing" {
			n.Status = "firing"
		}
		d.Members, d.Keys = append(d.Members, m), append(d.Keys, n.Digest.Keys[i])
	}
	d.Sent = 0
	n.Digest, n.PauseCheckRules = &d, memberRules(d.Members)
	return n, len(d.Members) > 0
}

// Without is n without the alerts out, by index: its status, its common labels and annotations, and the rules whose pause holds it are those of the rest. It reports false when none is left.
func Without(n Notification, out []bool) (Notification, bool) {
	if !slices.Contains(out, true) {
		return n, true
	}
	rest := make([]Alert, 0, len(n.Alerts))
	stay, gone := map[uuid.UUID]bool{}, map[uuid.UUID]bool{} // rules
	n.Status = "resolved"
	for i, a := range n.Alerts {
		if out[i] {
			gone[a.RuleID] = true
			continue
		}
		rest, stay[a.RuleID] = append(rest, a), true
		if a.Status == "firing" {
			n.Status = "firing"
		}
	}
	n.Alerts = rest
	shareAgain(&n)
	if n.PauseCheckRules != nil {
		rules := slices.DeleteFunc(slices.Clone(*n.PauseCheckRules), func(r uuid.UUID) bool { return gone[r] && !stay[r] })
		n.PauseCheckRules = &rules
	}
	return n, len(rest) > 0
}
