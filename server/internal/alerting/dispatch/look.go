package dispatch

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Looks (ADR-0098): a group with a muted alert is asked, beside its regular deadlines, whether the mute has gone. If it hasn't, only the
// time of the next look is written. If it has, the group is decided at once and its regular deadline stays where it was.

const (
	// maxLooks is the most groups that looks decide in one pass, over all organisations: new alerts come at regular deadlines and
	// must not wait behind the end of a broad silence.
	maxLooks = 20
	// lookOverdue is how late a look may be before the organisation's progress isn't stamped any more.
	lookOverdue = 5 * time.Minute
)

// look is the next look of a group while its mutes are gathered: the time (nil: none) and the silences.
type look struct {
	at *time.Time
	by []uuid.UUID
}

// add counts a mute that holds an alert back now, or with nil something else that does.
func (l *look) add(m *mute, now time.Time) {
	at := now.Add(maxLookWait)
	if m != nil {
		at = lookTime(m.end, now)
		if !slices.Contains(l.by, m.silence) {
			l.by = append(l.by, m.silence)
		}
	}
	l.due(at)
}

// due makes the look at the latest at at.
func (l *look) due(at time.Time) {
	if l.at == nil || at.Before(*l.at) {
		l.at = &at
	}
}

// nextRegular is the group's next regular deadline after a decision, or a hold, at w: the one that a look left in regular_at, else w + gi.
func nextRegular(g *store.NotifyGroupRow, w time.Time, gi time.Duration) time.Time {
	next := w.Add(gi)
	if g.RegularAt != nil && g.RegularAt.After(w) {
		next = *g.RegularAt
	}
	g.RegularAt = nil
	return next
}

// holdLook puts off a look that is due while every rule of the group is paused.
func (d *Dispatcher) holdLook(g *store.NotifyGroupRow) {
	now := d.now()
	if t := d.testNow(); t != nil {
		now = *t
	}
	if g.LookAt != nil && !g.LookAt.After(now) {
		at := now.Add(maxLookWait)
		g.LookAt = &at
	}
}

// looks wakes the groups of the silences that were changed or ended, then looks at the groups that are due, the oldest first, until
// maxLooks of them were decided or a fifth of the budget is spent. A look that failed stands back: in what is left, one per organisation
// and pass is tried again, in turn, and when it works the others after it. While a policy switch is pending there are none. An organisation whose
// looks could not be read is put in failedOrg.
func (d *Dispatcher) looks(ctx context.Context, w writer, order []core.OrgID, failedOrg map[core.OrgID]bool) error {
	end := time.Now().Add(d.o.Budget / 5)
	decided := 0
	var latest time.Duration
	for _, org := range order {
		if err := d.orgLooks(ctx, w, org, end, &decided); err != nil {
			if fatal(ctx, err) {
				return err
			}
			d.failed("look", org, err)
			failedOrg[org] = true
		}
		latest = max(latest, d.lookLate[org])
	}
	d.m.lookOverdue.Set(latest.Seconds())
	return nil
}

func (d *Dispatcher) orgLooks(ctx context.Context, w writer, org core.OrgID, end time.Time, decided *int) error {
	state := func() (wake bool, late time.Duration, err error) {
		err = d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			wake, late, err = tx.LookState(ctx, d.now(), d.testNow())
			return err
		})
		return wake, late, err
	}
	wake, late, err := state()
	if err != nil {
		return err
	}
	d.lookLate[org] = max(late, 0)
	if d.cuts[org] != nil || (!wake && late < 0) {
		return nil
	}
	if wake {
		if err := d.wake(ctx, w, org); err != nil {
			return err
		}
	}
	try := func(gh [32]byte, limit time.Duration) error {
		ref := groupRef{org, gh}
		lctx, cancel := ctx, context.CancelFunc(func() {})
		if limit > 0 {
			lctx, cancel = context.WithTimeout(ctx, limit)
		}
		did, err := d.look(lctx, w, org, gh)
		cancel()
		if err != nil {
			if fatal(ctx, err) {
				return err
			}
			d.failed("look", org, err)
			d.lookTries[ref]++
			return nil
		}
		delete(d.lookTries, ref)
		if did {
			*decided++
		}
		return nil
	}
	stalled := d.failedLooks(org)
	skip := slices.Clone(stalled)
	for *decided < maxLooks && time.Now().Before(end) {
		var due [][32]byte
		err := d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			due, err = tx.DueLooks(ctx, d.now(), d.testNow(), dueBatch, skip)
			return err
		})
		if err != nil {
			return err
		}
		if len(due) == 0 {
			break
		}
		for _, gh := range due {
			if *decided >= maxLooks || !time.Now().Before(end) {
				break
			}
			if err := try(gh, 0); err != nil {
				return err
			}
			skip = append(skip, gh)
		}
	}
	// Those that failed: from the next one after the last that was tried, as long as they work and there is time. Every third time a group
	// gets the normal fenced deadline.
	from := 0
	if cur, ok := d.lookCursor[org]; ok {
		from = max(0, slices.IndexFunc(stalled, func(h [32]byte) bool { return slices.Compare(h[:], cur[:]) > 0 }))
	}
	for i := range stalled {
		left := time.Until(end)
		if *decided >= maxLooks || left <= 0 {
			break
		}
		gh := stalled[(from+i)%len(stalled)]
		ref := groupRef{org, gh}
		d.lookCursor[org] = gh
		if d.lookTries[ref]%3 == 0 {
			left = 0
		}
		if err := try(gh, left); err != nil {
			return err
		}
		if d.lookTries[ref] > 0 { // it failed again
			break
		}
	}
	if _, late, err = state(); err != nil {
		return err
	}
	d.lookLate[org] = max(late, 0)
	return nil
}

// failedLooks are the organisation's groups whose last look failed, by hash.
func (d *Dispatcher) failedLooks(org core.OrgID) [][32]byte {
	var out [][32]byte
	for ref := range d.lookTries {
		if ref.org == org {
			out = append(out, ref.hash)
		}
	}
	slices.SortFunc(out, func(a, b [32]byte) int { return slices.Compare(a[:], b[:]) })
	return out
}

// wake makes the groups of changed silences due for a look, in one fenced transaction with taking back the silences' wish.
func (d *Dispatcher) wake(ctx context.Context, w writer, org core.OrgID) error {
	return w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.MarkDispatcher(ctx); err != nil {
			return err
		}
		if frozen, err := tx.CutFrozen(ctx); err != nil || frozen {
			return err
		}
		if _, err := tx.WakeSilenced(ctx, d.testNow()); err != nil {
			return err
		}
		return d.hooks.call(ctx, hookWakeBeforeCommit, "")
	})
}

// look asks the group whether a mute has gone and, if so, decides it at once, all in one fenced transaction. It reports whether it did.
func (d *Dispatcher) look(ctx context.Context, w writer, org core.OrgID, gh [32]byte) (bool, error) {
	free := false
	_, err := d.decide(ctx, w, org, func(ctx context.Context, tx *store.OrgTx, now time.Time, out *flushed) error {
		var at time.Time
		var err error
		if at, free, err = d.lookTx(ctx, tx, org, gh, now); err != nil || !free {
			return err
		}
		return d.flushTx(ctx, tx, org, gh, at, w.Fence(), nil, out)
	})
	return free, err
}

// lookTx is the question of a look. A copy is free when it was muted, runs, nothing mutes it any more and its rule isn't paused. A
// told alert that runs on in another group only is free when nothing mutes it there and it was told there: its end is due here.
// An alert that ended isn't free: its end waits for the regular deadline. When one is free the group is made due at the time returned, and its regular deadline
// is kept; else only the next look is written.
//
// The time is that of the dispatcher, or of the newest change of the group's alerts when a leader with another clock wrote it:
// so nothing that is known now is still ahead of the decision.
func (d *Dispatcher) lookTx(ctx context.Context, tx *store.OrgTx, org core.OrgID, gh [32]byte, now time.Time) (time.Time, bool, error) {
	none := func(err error) (time.Time, bool, error) { return time.Time{}, false, err }
	if err := tx.MarkDispatcher(ctx); err != nil {
		return none(err)
	}
	if frozen, err := tx.CutFrozen(ctx); err != nil || frozen {
		return none(err)
	}
	g, ok, err := tx.LockNotifyGroup(ctx, gh)
	if err != nil || !ok || g.LookAt == nil || !g.NextFlushAt.After(now) {
		return none(err)
	}
	_, routed, _, err := tx.DispatchState(ctx)
	if err != nil {
		return none(err)
	}
	rows, err := tx.GroupEpisodes(ctx, gh)
	if err != nil {
		return none(err)
	}
	at := now
	eps := make([]Episode, 0, len(rows))
	ruleSet := map[uuid.UUID]bool{}
	for _, r := range rows {
		e, err := episodeFromRow(r)
		if err != nil {
			return none(err)
		}
		at = maxTime(at, e.Start)
		if e.End != nil {
			at = maxTime(at, *e.End)
		}
		eps = append(eps, e)
		ruleSet[ruleOf(e.Key)] = true
	}
	var members []Member
	if g.Receiver != nil {
		if l, ok, err := tx.OpenLineage(ctx, *g.Receiver, gh); err != nil {
			return none(err)
		} else if ok {
			last, err := (&flusher{c: ctx, tx: tx}).last(l)
			if err != nil {
				return none(err)
			}
			members = latestMembers(last)
		}
	}
	for _, m := range members {
		ruleSet[ruleOf(m.Key)] = true
	}
	rules := sortedUUIDs(ruleSet)
	snap, err := tx.RoutedSnapshot(ctx, policy.DefaultRef, rules)
	if err != nil {
		return none(err)
	}
	spans, err := tx.RulePauseHolds(ctx, rules, at)
	if err != nil {
		return none(err)
	}
	var in *inhibitor
	if routed > 0 {
		comp, err := policy.Load(ctx, tx, d.cache, org, routed)
		if err != nil {
			return none(err)
		}
		if comp.HasInhibit() {
			var targets []Episode
			for _, e := range eps {
				if e.activeAt(at) {
					targets = append(targets, e)
				}
			}
			if in, err = d.inhibitorAt(ctx, tx, comp, targets, at); err != nil {
				return none(err)
			}
		}
	}
	inherit(eps)
	copies := map[[33]byte]Episode{}
	for _, e := range eps {
		copies[e.Bytes()] = e
	}
	// A member whose copy was withdrawn counts as held back: that is why the group is looked at.
	heldBack := func(m Member) bool {
		c, ok := copies[m.Bytes()]
		return !ok || c.MutedBy != ""
	}
	q, err := d.quietAt(ctx, tx, org, in, snap.Rules, at, routed > 0)
	if err != nil {
		return none(err)
	}
	here := runningAt(eps, at)
	if err := q.find(ctx, tx, gh, here, members, heldBack, d.testNow()); err != nil {
		return none(err)
	}
	free := false
	var next look
	// ask counts the alert that runs as e and was held back.
	ask := func(e Episode) {
		r := ruleOf(e.Key)
		if rs, ok := snap.Rules[r]; !ok || rs.DeletedAt != nil || !rs.Notify {
			return
		}
		switch m := q.mute(e); {
		case m != nil:
			next.add(m, q.t)
		case q.suppressed(e), snap.Rules[r].Paused || store.PauseHold(spans[r]).Holds(at):
			next.add(nil, q.t)
		default:
			free = true
		}
	}
	for _, e := range eps {
		if e.activeAt(at) && e.MutedBy != "" {
			ask(e)
		}
	}
	for _, m := range members {
		if _, runs := here[m.Key]; runs || !heldBack(m) {
			continue
		}
		run, ok := q.runs(m.Key)
		if !ok {
			continue
		}
		if wait := q.waits[m.Key]; wait != nil {
			next.due(*wait)
			continue
		}
		// One that the policy moved to another group has no copy here. While others run here, nothing is told of its end.
		if _, ok := copies[m.Bytes()]; ok || len(here) == 0 || q.suppressed(run) {
			ask(run)
		}
	}
	if !free {
		return time.Time{}, false, tx.SetLook(ctx, gh, next.at, next.by)
	}
	if err := d.hooks.call(ctx, hookLookFree, g.GroupKey); err != nil {
		return none(err)
	}
	if g.RegularAt == nil {
		regular := g.NextFlushAt
		g.RegularAt = &regular
	}
	g.NextFlushAt = at
	return at, true, tx.UpdateNotifyGroup(ctx, g)
}
