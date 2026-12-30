package dispatch

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Mutes in the dispatcher (ADR-0098): whether a silence covers an alert is asked when its group is decided, on the database's
// clock and under the lock that a save of a silence takes alone. An alert that was told and is muted stays carried, as an
// inhibited one does. Its copy keeps the mark muted_by until a message tells it again.

// maxLookWait is the longest that a group with a muted alert goes without a look: what ends a mute without the silences being
// changed (a label, a folder, a board, the end of a pause) is seen by then.
const maxLookWait = 5 * time.Minute

// lookTime is when a group with a mute until end, asked at now, is looked at next.
func lookTime(end, now time.Time) time.Time {
	at := end.Add(time.Second)
	if last := now.Add(maxLookWait); at.After(last) {
		at = last
	}
	return maxTime(at, now.Add(time.Second))
}

// mute is why nobody is told of an alert now, and until when.
type mute struct {
	silence uuid.UUID
	reason  string // of the decision row
	end     time.Time
}

// by is the mark of the copies that it mutes (notify_alerts.muted_by).
func (m *mute) by() string { return "silence:" + m.silence.String() }

// orgSilences is what the dispatcher keeps of an organisation's silences: as they were read last, how many of them can't be read, and
// which of those were logged, with their version.
type orgSilences struct {
	cache  silences.Cache
	bad    int
	logged map[uuid.UUID]int64
}

// testNow is the tests' time of the database, nil in production.
func (d *Dispatcher) testNow() *time.Time {
	if d.o.TestDBNow == nil {
		return nil
	}
	now := d.o.TestDBNow()
	return &now
}

// activeSilences are the organisation's silences in effect at t. One that this release can't read mutes nothing: it is
// logged once per version and counted, and the others work.
func (d *Dispatcher) activeSilences(ctx context.Context, tx *store.OrgTx, org core.OrgID, t time.Time) ([]silences.Active, error) {
	rows, err := tx.ActiveSilences(ctx, t)
	if err != nil {
		return nil, err
	}
	o := d.silences[org]
	if o == nil {
		o = &orgSilences{}
		d.silences[org] = o
	}
	active, bad := o.cache.Load(rows)
	logged := o.logged
	o.logged = make(map[uuid.UUID]int64, len(bad))
	for _, b := range bad {
		o.logged[b.ID] = b.Etag
		if etag, ok := logged[b.ID]; !ok || etag != b.Etag {
			d.log.Error("alerting_silence_unreadable", "org", org.String(), "silence", b.UID, "etag", b.Etag, "error", b.Err.Error())
		}
	}
	if len(bad) != o.bad {
		o.bad = len(bad)
		n := 0
		for _, o := range d.silences {
			n += o.bad
		}
		d.m.unreadable.Set(float64(n))
	}
	return active, nil
}

// quietness is what a deadline or a look knows of who may not be told at w: the inhibitions at w, the silences at the moment of the
// decision, and where the group's alerts run in other groups.
type quietness struct {
	w      time.Time
	in     *inhibitor
	t      time.Time // the database's time, after the lock
	active []silences.Active
	rules  map[uuid.UUID]store.SnapshotRule // the heads of the group's rules
	places map[uuid.UUID]store.RulePlace
	memo   map[[33]byte]*mute
	// other are the alerts that run at w, by alert, as far as they were asked for (find); routed: other groups can hold them.
	other  map[[24]byte]*Episode
	routed bool
}

// quietAt takes the lock of the silences and reads those in effect now. rules are the heads of the group's rules.
func (d *Dispatcher) quietAt(ctx context.Context, tx *store.OrgTx, org core.OrgID, in *inhibitor, rules map[uuid.UUID]store.SnapshotRule, w time.Time,
	routed bool) (*quietness, error) {
	if err := d.hooks.call(ctx, hookSilencesLock, ""); err != nil {
		return nil, err
	}
	t, err := tx.LockSilencesShared(ctx)
	if err != nil {
		return nil, err
	}
	if test := d.testNow(); test != nil {
		t = *test
	}
	q := &quietness{w: w, in: in, t: t, rules: rules, memo: map[[33]byte]*mute{}, other: map[[24]byte]*Episode{}, routed: routed}
	if q.active, err = d.activeSilences(ctx, tx, org, t); err != nil {
		return nil, err
	}
	if slices.ContainsFunc(q.active, func(s silences.Active) bool { return s.NeedsPlaces() }) {
		if q.places, err = tx.RulePlaces(ctx, slices.Collect(maps.Keys(rules))); err != nil {
			return nil, err
		}
	}
	return q, d.hooks.call(ctx, hookSilencesRead, "")
}

// mute is what mutes the episode now, nil when nothing does.
func (q *quietness) mute(e Episode) *mute {
	if len(q.active) == 0 {
		return nil
	}
	id := e.Bytes()
	if m, ok := q.memo[id]; ok {
		return m
	}
	var m *mute
	r := ruleOf(e.Key)
	if rs, ok := q.rules[r]; ok {
		info, p := ruleInfo{ID: r, UID: rs.UID, Title: rs.Title, Severity: rs.Severity}, q.places[r]
		s, ok := silences.Covering(q.active, silences.Alert{Key: silences.Key(e.Key), RuleUID: info.UID, FolderPath: p.Path, Boards: p.Boards,
			Labels: alertLabels(info, e)})
		if ok {
			m = &mute{silence: s.ID, reason: "silence " + s.UID, end: s.End}
		}
	}
	q.memo[id] = m
	return m
}

// suppressed is whether nobody may be told of the episode: a silence or an inhibition mutes it.
func (q *quietness) suppressed(e Episode) bool { return q.mute(e) != nil || q.in.of(e) != nil }

// find reads where the members run at w that have no running copy among eps. The sources of the inhibitions, when there are any,
// name them already.
func (q *quietness) find(ctx context.Context, tx *store.OrgTx, eps []Episode, members []Member) error {
	if !q.routed || q.in != nil {
		return nil
	}
	var keys [][24]byte
	for _, m := range members {
		if _, asked := q.other[m.Key]; asked || slices.ContainsFunc(eps, func(e Episode) bool { return e.Key == m.Key && e.activeAt(q.w) }) {
			continue
		}
		q.other[m.Key] = nil
		if rs, ok := q.rules[ruleOf(m.Key)]; ok && rs.DeletedAt == nil { // the alerts of a deleted rule are over
			keys = append(keys, m.Key)
		}
	}
	vers, err := tx.SourcesOf(ctx, keys, q.w)
	if err != nil {
		return err
	}
	for _, v := range vers {
		e := Episode{Member: Member{Key: v.Key, State: v.State, Start: v.Start}}
		if err := json.Unmarshal(v.Labels, &e.Labels); err != nil {
			return fmt.Errorf("dispatch: source labels: %w", err)
		}
		q.other[v.Key] = &e
	}
	return nil
}

// runs is the alert's episode running at w in another group, as far as it is known.
func (q *quietness) runs(key [24]byte) (Episode, bool) {
	if e, ok := q.in.runs(key); ok {
		return e, true
	}
	if e := q.other[key]; e != nil {
		return *e, true
	}
	return Episode{}, false
}

// inherit gives each copy that opened where the alert's last one ended what that copy has, once: the alert has changed its
// state, and it is still the one that was muted.
func inherit(eps []Episode) {
	for i := range eps {
		e := &eps[i]
		if e.MutedBy != "" || e.UnmutedAt != nil {
			continue
		}
		for j := range eps {
			if p := &eps[j]; j != i && p.Key == e.Key && p.End != nil && p.End.Equal(e.Start) && p.Start.Before(e.Start) {
				e.MutedBy, e.UnmutedAt = p.MutedBy, p.UnmutedAt
			}
		}
	}
}

// mark records on the group's copies what mutes them, and writes one silenced decision row for each alert that becomes muted. A told
// copy that ended and stays carried is marked too, so that a look finds it. A mark stays until the alert is told.
func (f *flusher) mark(eps []Episode, win RoutedWindow, rules map[uuid.UUID]RuleState, contactPoint uuid.UUID, routePath []string) error {
	carried := map[[33]byte]bool{}
	for _, e := range win.Carried {
		carried[e.Bytes()] = true
	}
	var rows []store.MutedCopy
	gk := sha256.Sum256([]byte(f.g.GroupKey))
	for i := range eps {
		e := &eps[i]
		if rs, ok := rules[ruleOf(e.Key)]; ok && !rs.Notify {
			continue
		}
		var m *mute
		runs := e.activeAt(f.w)
		if runs {
			m = f.q.mute(*e)
		} else if run, ok := f.running(eps, e.Key); ok && carried[e.Bytes()] {
			m = f.q.mute(run)
		}
		if m != nil {
			if runs && e.MutedBy == "" {
				err := f.tx.InsertDeliveryDecision(f.ctx(), store.DeliveryAttempt{Status: "silenced", Reason: m.reason, ContactPointID: contactPoint,
					GroupKey: gk[:], RouteID: f.routeID, RoutePath: routePath, Fencing: f.fence.Token, RuleID: ruleOf(e.Key), LabelsHash: e.Key[16:]})
				if err != nil {
					return err
				}
			}
			e.MutedBy = m.by()
		}
		if was := f.marks[e.Bytes()]; e.MutedBy != was.MutedBy || (e.UnmutedAt != nil) != (was.UnmutedAt != nil) {
			rows = append(rows, store.MutedCopy{Key: e.Key, Start: e.Start, By: e.MutedBy, UnmutedAt: e.UnmutedAt})
		}
	}
	return f.tx.SetMutedBy(f.ctx(), f.g.Hash, rows)
}

// running is the alert's episode at w, of the group or of another one.
func (f *flusher) running(eps []Episode, key [24]byte) (Episode, bool) {
	for _, e := range eps {
		if e.Key == key && e.activeAt(f.w) {
			return e, true
		}
	}
	return f.q.runs(key)
}

// lookNext sets when the group is looked at next, after its decision. sent: the decision wrote a row, which told the Active alerts; their
// marks go. So does that of a copy which ended and is carried no more. The look is due at the first end of the mutes that
// hold an alert of the group back, or in 5 minutes when an alert is still marked and something else holds it: a pause, an
// inhibition, a contact point without an integration.
func (f *flusher) lookNext(eps []Episode, win RoutedWindow, rules map[uuid.UUID]RuleState, sent bool) error {
	var told, over []store.MutedCopy
	carried := map[[33]byte]bool{}
	for _, e := range win.Carried {
		carried[e.Bytes()] = true
	}
	active := map[[33]byte]bool{}
	for _, e := range win.Active {
		active[e.Bytes()] = true
	}
	var next look
	for i := range eps {
		e := &eps[i]
		rs, ok := rules[ruleOf(e.Key)]
		runs := e.activeAt(f.w)
		switch {
		case ok && !rs.Notify:
		case runs && f.q.mute(*e) != nil:
			next.add(f.q.mute(*e), f.q.t)
		case e.MutedBy == "" || e.Start.After(f.w):
		case runs && sent && active[e.Bytes()]:
			told = append(told, store.MutedCopy{Key: e.Key, Start: e.Start})
			e.MutedBy = ""
		case runs, rs.Held:
			next.add(nil, f.q.t)
		case !carried[e.Bytes()]:
			over = append(over, store.MutedCopy{Key: e.Key, Start: e.Start})
			e.MutedBy = ""
		}
	}
	for _, e := range win.Carried {
		if run, ok := f.running(nil, e.Key); ok {
			if m := f.q.mute(run); m != nil {
				next.add(m, f.q.t)
			}
		}
	}
	f.g.LookAt, f.g.MutedBy = next.at, next.by
	if err := f.tx.ToldAfterMute(f.ctx(), f.g.Hash, told); err != nil {
		return err
	}
	return f.tx.SetMutedBy(f.ctx(), f.g.Hash, over)
}

// retirement is what becomes of the recorded lineage when its contact point changed.
type retirement int

const (
	retireNow  retirement = iota // it is closed, and its incident with it
	retireWait                   // it stays: a told alert runs muted, and nobody else would hear of it
	goOn                         // it goes on until an alert has to be told, with the contact point as it is now
)

// retire is the retirement of the lineage whose window is win. same: the contact point is still the same one, and was edited. As long as
// nothing is to be told, the edited one goes on: so all of its integrations hear the end of what they were told.
func retire(win RoutedWindow, same bool) retirement {
	switch {
	case len(win.Active) > 0:
		return retireNow
	case same && len(win.Carried)+len(win.Resolved) > 0:
		return goOn
	case len(win.Carried) > 0:
		return retireWait
	}
	return retireNow
}

// takenOver is what the new lineage of an edited contact point starts with: the told alerts that run muted, whose incident lasts until they
// end, and those that have just ended, whose end its first message tells.
func takenOver(win RoutedWindow, prior Last) Last {
	return Last{Carried: append(membersOf(win.Carried), membersOf(win.Resolved)...), Revs: prior.Revs}
}
