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

// movedMark is the mark of a copy whose alert was held back before it came to this group, which has decided nothing about it yet.
const movedMark = "moved"

// askedMark is the mark of a copy that another group, where the alert was held back, waits for (await), and that no decision here found held back. The alert may
// also have ended there and begun anew, so the message that tells it is as good as a new alert's (tellsAfterMute).
const askedMark = "asked"

// cameWith is the mark of a copy in a group that its alert came to from others, whose copies have the marks was (what earlier ones gave) and mark: movedMark, but askedMark when
// that is all that any of them has: the alert still may have begun anew.
func cameWith(was, mark string) string {
	switch {
	case mark == "":
		return was
	case mark == askedMark && (was == "" || was == askedMark):
		return askedMark
	}
	return movedMark
}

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

// orgSilences is what the dispatcher keeps of an organisation's silences: as they were read last, how many of them work and how many can't be read, and
// which of those were logged, with their version.
type orgSilences struct {
	cache  silences.Cache
	active int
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
	if len(bad) != o.bad || len(active) != o.active {
		o.bad, o.active = len(bad), len(active)
		bad, active := 0, 0
		for _, o := range d.silences {
			bad, active = bad+o.bad, active+o.active
		}
		d.m.unreadable.Set(float64(bad))
		d.m.active.Set(float64(active))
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
	// waits are the alerts whose end waits here, because they run in another group that hasn't told them yet: by alert, when that group
	// is asked next, or nil when it has told them.
	waits map[[24]byte]*time.Time
}

// quietAt takes the lock of the silences and reads those in effect now. rules are the heads of the group's rules.
func (d *Dispatcher) quietAt(ctx context.Context, tx *store.OrgTx, org core.OrgID, in *inhibitor, rules map[uuid.UUID]store.SnapshotRule, w time.Time,
	routed bool) (*quietness, error) {
	if err := d.hooks.call(ctx, hookSilencesLock, ""); err != nil {
		return nil, err
	}
	failed := func(err error) (*quietness, error) {
		d.m.silencesFailed.Inc()
		return nil, err
	}
	t, err := tx.LockSilencesShared(ctx)
	if err != nil {
		return failed(err)
	}
	if test := d.testNow(); test != nil {
		t = *test
	}
	q := &quietness{w: w, in: in, t: t, rules: rules, memo: map[[33]byte]*mute{}, other: map[[24]byte]*Episode{}, routed: routed,
		waits: map[[24]byte]*time.Time{}}
	if q.active, err = d.activeSilences(ctx, tx, org, t); err != nil {
		return failed(err)
	}
	if slices.ContainsFunc(q.active, func(s silences.Active) bool { return s.NeedsPlaces() }) {
		if q.places, err = tx.RulePlaces(ctx, slices.Collect(maps.Keys(rules))); err != nil {
			return failed(err)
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

// find reads where the members run at w that don't run here, in the group (runningAt), as far as it matters: when silences are in effect, or
// for one that was held back here (heldBack). The sources of the inhibitions, when there are any, name them already. Of those that were
// held back and that nothing mutes any more it finds out whether they were told where they run (await).
func (q *quietness) find(ctx context.Context, tx *store.OrgTx, group [32]byte, here map[[24]byte]Episode, members []Member, heldBack func(Member) bool,
	testNow *time.Time) error {
	if !q.routed {
		return nil
	}
	var keys [][24]byte
	held := map[[24]byte]bool{}
	for _, m := range members {
		rs, ok := q.rules[ruleOf(m.Key)]
		if _, runs := here[m.Key]; runs || !ok || rs.DeletedAt != nil { // the alerts of a deleted rule are over
			continue
		}
		back := heldBack(m)
		if back && rs.Notify {
			held[m.Key] = true
		}
		if _, asked := q.other[m.Key]; asked || q.in != nil || (len(q.active) == 0 && !back) {
			continue
		}
		q.other[m.Key] = nil
		keys = append(keys, m.Key)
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
	return q.await(ctx, tx, group, held, testNow)
}

// waitTold is how soon a group asks again whether an alert was told where it runs now.
const waitTold = 5 * time.Second

// waitSent is the longest that it waits to ask again whether the message that told it was sent: as long as that one has waited so far, and a second at the least.
const waitSent = 30 * time.Second

// await finds which of the alerts, that run in other groups and that nothing mutes any more, a group there hasn't told. Their end isn't
// told here before (waits): else a contact point would hear that an alert is over which still runs, and nobody that it does. A copy
// there without a mark gets one, and its group a look, so that this doesn't take until its regular deadline. Once one group has told
// the alert, one that has nobody to tell isn't waited for. A group whose message still waits its turn, behind those of new alerts (tellsAfterMute), for a token, for another
// attempt or in a digest, has told nobody yet (WaitingSince): the end here would arrive first.
func (q *quietness) await(ctx context.Context, tx *store.OrgTx, group [32]byte, held map[[24]byte]bool, testNow *time.Time) error {
	var ms []store.RunningMember
	for k := range held {
		if _, asked := q.waits[k]; asked {
			continue
		}
		if run, ok := q.runs(k); ok && !q.suppressed(run) {
			q.waits[k] = nil
			ms = append(ms, store.RunningMember{Key: k, Start: run.Start, Member: sentJSON([]Episode{run}, nil)})
		}
	}
	copies, err := tx.CopiesElsewhere(ctx, group, ms, q.w)
	if err != nil {
		return err
	}
	told, found := map[[24]byte]bool{}, map[[24]byte]bool{}
	for _, c := range copies {
		found[c.Key], told[c.Key] = true, told[c.Key] || c.Told && c.WaitingSince == nil
	}
	wait := func(key [24]byte, at time.Time) {
		if was := q.waits[key]; was == nil || at.Before(*was) {
			q.waits[key] = &at
		}
	}
	var marks []store.CopyRef
	var groups [][32]byte
	for _, c := range copies {
		if c.Told {
			if c.WaitingSince != nil {
				wait(c.Key, q.t.Add(min(max(q.t.Sub(*c.WaitingSince), time.Second), waitSent)))
			}
			continue
		}
		if !c.Marked {
			marks, groups = append(marks, c.CopyRef), append(groups, c.Group)
			c.Due = q.t
		}
		if told[c.Key] && !c.CanTell {
			continue
		}
		at := maxTime(c.Due.Add(time.Second), q.t.Add(waitTold))
		if last := q.t.Add(maxLookWait); at.After(last) {
			at = last
		}
		wait(c.Key, at)
	}
	for _, m := range ms {
		// A leader whose clock is behind the last one's: at w the alert runs in a state that is over by the events, of which no group keeps a copy. Who is to tell the one after it is known at a later w.
		if !found[m.Key] {
			wait(m.Key, q.t.Add(waitTold))
		}
	}
	if err := tx.MarkCopies(ctx, askedMark, marks); err != nil {
		return err
	}
	return tx.LookSoon(ctx, groups, testNow)
}

// carries is whether a told alert that runs as e is kept as sent: nobody may be told of it, or its end waits here.
func (q *quietness) carries(e Episode) bool { return q.suppressed(e) || q.waits[e.Key] != nil }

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
	type end struct {
		key [24]byte
		at  int64
	}
	ended := map[end]int{}
	for i := range eps {
		if e := &eps[i]; e.End != nil && e.End.After(e.Start) && (e.MutedBy != "" || e.UnmutedAt != nil) {
			ended[end{e.Key, e.End.UnixNano()}] = i
		}
	}
	for changed := len(ended) > 0; changed; { // over several changes of the state since the last decision
		changed = false
		for i := range eps {
			e := &eps[i]
			j, ok := ended[end{e.Key, e.Start.UnixNano()}]
			if !ok || e.MutedBy != "" || e.UnmutedAt != nil {
				continue
			}
			e.MutedBy, e.UnmutedAt = eps[j].MutedBy, eps[j].UnmutedAt
			if e.End != nil && e.End.After(e.Start) {
				ended[end{e.Key, e.End.UnixNano()}] = i
				changed = true
			}
		}
	}
}

// runningAt are the episodes that run at w, by alert.
func runningAt(eps []Episode, w time.Time) map[[24]byte]Episode {
	out := make(map[[24]byte]Episode, len(eps))
	for _, e := range eps {
		if e.activeAt(w) {
			out[e.Key] = e
		}
	}
	return out
}

// memberSet are the identities of eps.
func memberSet(eps []Episode) map[[33]byte]bool {
	out := make(map[[33]byte]bool, len(eps))
	for _, e := range eps {
		out[e.Bytes()] = true
	}
	return out
}

// mark records on the group's copies what mutes them, and writes one silenced decision row for each alert that becomes muted. A told
// copy that ended and stays carried is marked too, so that a look finds it. A mark stays until the alert is told.
func (f *flusher) mark(eps []Episode, win RoutedWindow, rules map[uuid.UUID]RuleState, contactPoint uuid.UUID, routePath []string) error {
	carried := memberSet(win.Carried)
	var rows []store.MutedCopy
	var ends []store.CopyRef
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
		} else if run, ok := f.running(e.Key); ok && carried[e.Bytes()] {
			m = f.q.mute(run)
		}
		if m != nil {
			if runs && (e.MutedBy == "" || e.MutedBy == movedMark || e.MutedBy == askedMark) {
				err := f.tx.InsertDeliveryDecision(f.ctx(), store.DeliveryAttempt{Status: "silenced", Reason: m.reason, ContactPointID: contactPoint,
					GroupKey: gk[:], RouteID: f.routeID, RoutePath: routePath, Fencing: f.fence.Token, RuleID: ruleOf(e.Key), LabelsHash: e.Key[16:]})
				if err != nil {
					return err
				}
			}
			if runs && e.End != nil && f.marks[e.Bytes()].MutedBy == "" {
				ends = append(ends, store.CopyRef{Key: e.Key, Start: *e.End})
			}
			e.MutedBy = m.by()
		}
	}
	if err := f.markMoved(ends); err != nil {
		return err
	}
	inherit(eps) // one that follows a copy marked just now, too
	for i := range eps {
		e := &eps[i]
		if rs, ok := rules[ruleOf(e.Key)]; ok && !rs.Notify {
			continue
		}
		if was := f.marks[e.Bytes()]; e.MutedBy != was.MutedBy || (e.UnmutedAt != nil) != (was.UnmutedAt != nil) {
			rows = append(rows, store.MutedCopy{Key: e.Key, Start: e.Start, By: e.MutedBy, UnmutedAt: e.UnmutedAt})
		}
	}
	return f.tx.SetMutedBy(f.ctx(), f.g.Hash, rows)
}

// heldBack is whether a silence held the told member back when the group was decided last: its copy has a mark, or it was moved to
// another group while something was muted here.
func (f *flusher) heldBack(m Member) bool {
	if e, ok := f.marks[m.Bytes()]; ok {
		return e.MutedBy != ""
	}
	return f.looked
}

// running is the alert's episode at w, of the group or of another one.
func (f *flusher) running(key [24]byte) (Episode, bool) {
	if e, ok := f.here[key]; ok {
		return e, true
	}
	return f.q.runs(key)
}

// lookNext sets when the group is looked at next, after its decision. sent: the decision wrote a row, which told the Active alerts; their
// marks go. So does that of a copy which ended and is carried no more. The look is due at the first end of the mutes that
// hold an alert of the group back, or when a group that has yet to tell one is asked, or in 5 minutes when an alert is still marked and
// something else holds it: a pause, an inhibition, a contact point without an integration.
func (f *flusher) lookNext(eps []Episode, win RoutedWindow, rules map[uuid.UUID]RuleState, sent bool) error {
	var told, over []store.MutedCopy
	carried, active := memberSet(win.Carried), memberSet(win.Active)
	var next look
	for i := range eps {
		e := &eps[i]
		rs, ok := rules[ruleOf(e.Key)]
		runs := e.activeAt(f.w)
		switch {
		case ok && !rs.Notify:
		case runs && f.q.mute(*e) != nil:
			next.add(f.q.mute(*e), f.q.t)
		case e.MutedBy == "":
		case e.Start.After(f.w): // it changed its state since: what holds it back now is asked next
			next.due(f.q.t.Add(time.Second))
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
		if run, ok := f.running(e.Key); ok {
			if m := f.q.mute(run); m != nil {
				next.add(m, f.q.t)
			} else if at := f.q.waits[e.Key]; at != nil {
				next.due(*at)
			} else if f.heldBack(e.Member) {
				next.add(nil, f.q.t)
			}
		}
	}
	f.g.LookAt, f.g.MutedBy = next.at, next.by
	f.out.unmuted = len(told)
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

// tellsAfterMute is whether the message of win, after the row last, only tells alerts that come out of a mute: so that it goes after those of new
// alerts. Each alert that it tells for the first time or again must have a mark, and each end in it must be of an alert that goes on in another
// state and comes out of the mute with it. In doubt it isn't.
func tellsAfterMute(last Last, win RoutedWindow) bool {
	if win.Fresh {
		return false
	}
	told := map[[33]byte]bool{}
	for _, m := range latestMembers(last) {
		told[m.Bytes()] = true
	}
	after := map[[24]byte]bool{}
	for _, e := range win.Active {
		switch {
		case e.MutedBy == askedMark, e.MutedBy == "" && !told[e.Bytes()]:
			return false
		case e.MutedBy != "":
			after[e.Key] = true
		}
	}
	for _, e := range win.Resolved {
		if !after[e.Key] {
			return false
		}
	}
	return len(after) > 0
}

// tellAgain sets on the alerts that the message of this transaction tells after a mute when it does: that is what their copies keep
// (lookNext), so each later message has it too.
func (f *flusher) tellAgain(active []Episode) error {
	if !slices.ContainsFunc(active, func(e Episode) bool { return e.MutedBy != "" }) {
		return nil
	}
	now, err := f.tx.Now(f.ctx())
	if err != nil {
		return err
	}
	for i := range active {
		if active[i].MutedBy != "" {
			active[i].UnmutedAt = &now
		}
	}
	return nil
}
