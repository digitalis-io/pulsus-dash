package notify

import (
	"context"
	"encoding/hex"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The lookup of a message's new alerts (#783): newLookupLimit bounds all of it, the wait for a
// connection included, newLookupStatement its statement, and newLookupCleanup the rollback of one that
// ran out of time.
const (
	newLookupLimit     = time.Second
	newLookupStatement = 900 * time.Millisecond
	newLookupCleanup   = 100 * time.Millisecond
)

// markNew sets Alert.New on every alert of the job's notification, a digest's members included: true on a
// firing alert that no delivered message to the integration has carried as firing in its current run (the
// alert history, #576, says which did). A held alert is never new. A test job, a watchdog notification
// and a heartbeat have no marks, nor has a notification with an alert the history does not record (an
// older dispatcher's, without its key).
//
// It is wording only, so it runs in its own transaction before the freeze's, under none of the
// organisation's locks, and gives up after newLookupLimit: the alerts are then unmarked, and the message
// goes out as if nothing were new.
//
// It reports whether any mark differs from the payload as claimed, so that the freeze stores the payload
// with the body and a preview of the job repeats the marks. Once true it stays true for the job's run: a
// second pass of loadRender finds the first one's marks in memory, not yet stored.
func (r *job) markNew(ctx context.Context) (changed bool) {
	ns := []*Notification{&r.n}
	// The digest as claimed: a pass of the freeze narrows r.n.Digest, to members that share these alerts.
	d := r.n.Digest
	if r.origDigest != nil {
		d = r.origDigest
	}
	if d != nil {
		for i := range d.Members {
			ns = append(ns, &d.Members[i])
		}
	}
	var was []bool
	for _, n := range ns {
		for i := range n.Alerts {
			was = append(was, n.Alerts[i].New)
			n.Alerts[i].New = false
		}
	}
	if r.j.Kind != "test" && r.n.GroupKey != MetaGroupKey && r.n.GroupKey != model.HeartbeatGroupKey {
		var ask []store.ToldAlert
		var firing []*Alert // by index of ask
		for _, n := range ns {
			as, fs := newCandidates(n)
			ask, firing = append(ask, as...), append(firing, fs...)
		}
		for i, told := range r.toldAlerts(ctx, ask) {
			firing[i].New = !told
		}
	}
	k := 0
	for _, n := range ns {
		for i := range n.Alerts {
			r.newChanged = r.newChanged || n.Alerts[i].New != was[k]
			k++
		}
	}
	return r.newChanged
}

// newCandidates are the alerts of n that can be new, the firing ones that are not held, as the history
// is asked for them; none when any alert of n has no well-formed key.
func newCandidates(n *Notification) (ask []store.ToldAlert, firing []*Alert) {
	for i := range n.Alerts {
		a := &n.Alerts[i]
		key, err := hex.DecodeString(a.Key)
		if err != nil || len(key) != alertKeyLen {
			return nil, nil
		}
		if a.Status != "firing" || a.HeldRuleID != nil {
			continue
		}
		t := store.ToldAlert{Rule: uuid.UUID(key[:16]), LabelsHash: [8]byte(key[16:]), RunStart: a.StartsAt}
		if a.RunStart != nil {
			t.RunStart = *a.RunStart
		}
		ask, firing = append(ask, t), append(firing, a)
	}
	return ask, firing
}

// toldAlerts asks the history which of as the job's integration was told, by index; nil when there is
// nothing to ask or the lookup failed, which is logged and counted.
func (r *job) toldAlerts(ctx context.Context, as []store.ToldAlert) []bool {
	if len(as) == 0 {
		return nil
	}
	lctx, cancel := context.WithTimeout(ctx, newLookupLimit)
	defer cancel()
	var told []bool
	err := r.w.o.DB.TxWith(lctx, r.org, store.TxOptions{RollbackLimit: newLookupCleanup}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, newLookupStatement); err != nil {
			return err
		}
		r.w.at(hookNewLookup, r.info)
		var err error
		told, err = tx.ToldAlerts(ctx, r.j.ContactPointID, r.j.IntegrationUID, as)
		return err
	})
	if err != nil {
		r.w.m.newLookupFailed.Inc()
		r.w.logger.Warn("alerting_new_lookup_failed", "org", r.org.String(), "job", r.j.ID.String(), "error", err.Error())
		return nil
	}
	return told
}
