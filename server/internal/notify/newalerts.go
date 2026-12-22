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
		var ask, ended []store.ToldAlert
		var firing []*Alert // by index of ask
		runs := runStarts(ns)
		for _, n := range ns {
			as, fs, rs := newCandidates(n, runs)
			ask, firing, ended = append(ask, as...), append(firing, fs...), append(ended, rs...)
		}
		if len(ask) == 0 {
			// Nothing can be new, but the lookup is done all the same and its answer dropped: a resolved
			// message that skipped it would overtake its group's firing one whenever both are waiting. It
			// does not order them (only an ordered integration has a lane), it gives neither a head start.
			r.toldAlerts(ctx, ended)
		} else {
			for i, told := range r.toldAlerts(ctx, ask) {
				firing[i].New = !told
			}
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

// episodeID names one alert in one state: its key and start.
type episodeID struct {
	key   string
	start int64 // Unix nanoseconds
}

// runStarts are the run starts that the alerts of ns carry, by episode. The dispatcher forgets an alert's
// earlier episode once the message about its change of state is queued, so in a digest only the member
// that announced the change has the episode's RunStart, and the later members take it from here.
func runStarts(ns []*Notification) map[episodeID]time.Time {
	runs := map[episodeID]time.Time{}
	for _, n := range ns {
		for i := range n.Alerts {
			a := &n.Alerts[i]
			if a.RunStart == nil || !a.RunStart.Before(a.StartsAt) {
				continue
			}
			id := episodeID{a.Key, a.StartsAt.UnixNano()}
			if at, ok := runs[id]; !ok || a.RunStart.Before(at) {
				runs[id] = *a.RunStart
			}
		}
	}
	return runs
}

// runStartOf is the start of a's run: its episode's in runs, followed back while that start is itself an
// episode with an earlier one. An alert that resolved and fired again has no such link, so it stays a run
// of its own.
func runStartOf(a *Alert, runs map[episodeID]time.Time) time.Time {
	start := a.StartsAt
	for {
		earlier, ok := runs[episodeID{a.Key, start.UnixNano()}]
		if !ok {
			return start
		}
		start = earlier // strictly earlier (runStarts), so this ends
	}
}

// newCandidates are the alerts of n that can be new, the firing ones that are not held, as the history
// is asked for them, and apart from them the resolved ones; none when any alert of n has no well-formed
// key.
func newCandidates(n *Notification, runs map[episodeID]time.Time) (ask []store.ToldAlert, firing []*Alert, ended []store.ToldAlert) {
	for i := range n.Alerts {
		a := &n.Alerts[i]
		key, err := hex.DecodeString(a.Key)
		if err != nil || len(key) != alertKeyLen {
			return nil, nil, nil
		}
		t := store.ToldAlert{Rule: uuid.UUID(key[:16]), LabelsHash: [8]byte(key[16:]), RunStart: runStartOf(a, runs)}
		switch {
		case a.Status != "firing":
			ended = append(ended, t)
		case a.HeldRuleID == nil:
			ask, firing = append(ask, t), append(firing, a)
		}
	}
	return ask, firing, ended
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
