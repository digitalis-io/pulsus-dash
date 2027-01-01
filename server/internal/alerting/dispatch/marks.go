package dispatch

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The marks of silenced alerts (ADR-0098, silenced_alerts): which alert which silence mutes, from when to when, for people to see. No decision
// reads them. After the ingest of each pass the alerts that run are compared with the silences in effect, and what differs from the open marks is
// written, in transactions of its own: a failure delays what people see, never a message.

const (
	// marksBatch is the most marks that one transaction writes.
	marksBatch = 1000
	// marksEvery is how often they are compared when no silence changed and no event came: a rule can be deleted, or a folder moved.
	marksEvery = 30 * time.Second
	// marksRetry is how long an organisation whose marks could not be written stands back, so that a fault doesn't take a part of every pass.
	marksRetry = 10 * time.Second
)

// orgMarks is what the dispatcher keeps of an organisation's marks for its term.
type orgMarks struct {
	// folded: events came since the last comparison, which was at at, by the dispatcher's clock (zero: none in this term). After a failure there
	// is none before retry.
	folded    bool
	at, retry time.Time
	late      bool // the last attempt ran out of time
	// known are the silences as they were compared last, seen the runs of the alerts then: one of these that is found muted now, by a silence
	// that hasn't changed, wasn't muted before.
	known map[uuid.UUID]silenceAs
	seen  map[markedRun]bool
	open  int // the marks without an end
	muted int // the alerts that they are about
}

// silenceAs is a silence in effect as it was compared: its version and the end of its window.
type silenceAs struct {
	etag int64
	end  time.Time
}

// markedRun is a run of an alert in one state, as a mark names it.
type markedRun = [33]byte

// markSilenced brings the marks of the organisations up to date, within a third of the pass's budget. One that ran out of time with nothing written
// gets a whole budget next, once every marksRetry, so that a slow database doesn't keep it from ever getting on. A fenced or ended term, or a cancelled
// pass, is returned; any other failure is counted and left for a later pass.
func (d *Dispatcher) markSilenced(ctx context.Context, w writer, order []core.OrgID) error {
	end := time.Now().Add(d.o.Budget / 3)
	for _, org := range order {
		left := time.Until(end)
		if left <= 0 {
			break
		}
		o := d.marks[org]
		if o == nil {
			o = &orgMarks{}
			d.marks[org] = o
		}
		now := d.now()
		if now.Before(o.retry) {
			continue
		}
		if o.late {
			left = d.o.Budget
		}
		octx, cancel := context.WithTimeout(ctx, left)
		err := d.markOrg(octx, w, org, o, now)
		late := octx.Err() != nil
		cancel()
		if err != nil {
			if fatal(ctx, err) {
				return err
			}
			if errors.Is(err, errMarksLeft) {
				continue
			}
			o.late = late
			d.m.marksFailed.Inc()
			d.failed("marks", org, err)
			o.retry = now.Add(marksRetry)
		}
	}
	n := 0
	for _, o := range d.marks {
		n += o.muted
	}
	d.m.muted.WithLabelValues("silence").Set(float64(n))
	return nil
}

// errMarksLeft: there was time for a part of the marks only. The next pass compares again and goes on with the rest.
var errMarksLeft = errors.New("dispatch: marks are left for the next pass")

func (d *Dispatcher) markOrg(ctx context.Context, w writer, org core.OrgID, o *orgMarks, now time.Time) error {
	var c markComparison
	due := false
	err := d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if c.t, err = tx.SilenceClock(ctx); err != nil {
			return err
		}
		if test := d.testNow(); test != nil {
			c.t = *test
		}
		if c.active, err = d.activeSilences(ctx, tx, org, c.t); err != nil {
			return err
		}
		known := asKnown(c.active)
		switch {
		case o.at.IsZero(), !maps.Equal(known, o.known):
			due = true
		case len(c.active)+o.open > 0:
			due = o.folded || now.Before(o.at) || now.Sub(o.at) >= marksEvery
		}
		if !due {
			return nil
		}
		return c.read(ctx, tx)
	})
	if err != nil || !due {
		return err
	}
	closed, opened, muted, open := c.compare(o)
	written := 0
	write := func(ms []store.SilenceMark, fn func(*store.OrgTx, context.Context, []store.SilenceMark) error) error {
		for batch := range slices.Chunk(ms, marksBatch) {
			err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
				if err := fn(tx, ctx, batch); err != nil {
					return err
				}
				return d.hooks.call(ctx, hookMarksBeforeCommit, "")
			})
			if err != nil && written > 0 && ctx.Err() != nil {
				return errMarksLeft
			}
			if err != nil {
				return err
			}
			written++
		}
		return nil
	}
	if err := write(closed, (*store.OrgTx).CloseMarks); err != nil {
		return err
	}
	if err := write(opened, (*store.OrgTx).OpenNewMarks); err != nil {
		return err
	}
	*o = orgMarks{at: now, known: asKnown(c.active), seen: c.runs, open: open, muted: muted}
	return d.hooks.call(ctx, hookMarksWritten, "")
}

func asKnown(active []silences.Active) map[uuid.UUID]silenceAs {
	out := make(map[uuid.UUID]silenceAs, len(active))
	for _, s := range active {
		out[s.ID] = silenceAs{etag: s.Etag, end: s.End}
	}
	return out
}

// markComparison is what the marks are compared with, at the database's time t.
type markComparison struct {
	t      time.Time
	active []silences.Active
	marks  []store.SilenceMark // the open ones
	eps    []Episode           // the alerts that run; not read while no silence is in effect
	runs   map[markedRun]bool
	rules  map[uuid.UUID]store.RoutingRuleHead // of the alerts and of the marks
	places map[uuid.UUID]store.RulePlace
}

func (c *markComparison) read(ctx context.Context, tx *store.OrgTx) error {
	var err error
	if c.marks, err = tx.OpenMarks(ctx); err != nil {
		return err
	}
	ids := map[uuid.UUID]bool{}
	for _, m := range c.marks {
		ids[ruleOf(m.Key)] = true
	}
	if len(c.active) > 0 {
		rows, err := tx.OpenEpisodes(ctx)
		if err != nil {
			return err
		}
		c.eps, c.runs = make([]Episode, 0, len(rows)), make(map[markedRun]bool, len(rows))
		for _, r := range rows {
			e := Episode{Member: Member(r.EpisodeRef)}
			if err := json.Unmarshal(r.Labels, &e.Labels); err != nil {
				return fmt.Errorf("dispatch: episode labels: %w", err)
			}
			c.eps, c.runs[e.Bytes()], ids[ruleOf(e.Key)] = append(c.eps, e), true, true
		}
	}
	rules := slices.Collect(maps.Keys(ids))
	if c.rules, err = tx.RuleHeads(ctx, rules); err != nil {
		return err
	}
	if slices.ContainsFunc(c.active, func(s silences.Active) bool { return s.NeedsPlaces() }) {
		c.places, err = tx.RulePlaces(ctx, rules)
	}
	return err
}

// compare returns the marks to end and those to begin, and how many alerts are muted and how many marks are open then. An alert has a mark for each silence that covers it,
// as the dispatcher compares them (quietness.mute), while its rule is there and tells somebody; a pause doesn't matter. o is what was compared last.
func (c *markComparison) compare(o *orgMarks) (closed, opened []store.SilenceMark, muted, open int) {
	type key struct {
		run     markedRun
		silence uuid.UUID
	}
	want := map[key]store.SilenceMark{}
	mayCover := map[uuid.UUID][]*silences.Active{} // by rule, the silences that cover any of its alerts
	for _, e := range c.eps {
		id := ruleOf(e.Key)
		rule, ok := c.rules[id]
		if !ok || rule.DeletedAt != nil || !rule.Notify {
			continue
		}
		p := c.places[id]
		a := silences.Alert{Key: silences.Key(e.Key), RuleUID: rule.UID, FolderPath: p.Path, Boards: p.Boards}
		some, ok := mayCover[id]
		if !ok {
			for i := range c.active {
				if s := &c.active[i]; s.MayCoverRule(id, a) {
					some = append(some, s)
				}
			}
			mayCover[id] = some
		}
		if len(some) == 0 {
			continue
		}
		a.Labels = alertLabels(infoOf(id, rule), e)
		found := false
		for _, s := range some {
			if !s.Match(a) {
				continue
			}
			found = true
			from := maxTime(e.Start, s.Since)
			if o.seen[e.Bytes()] && o.known[s.ID] == (silenceAs{etag: s.Etag, end: s.End}) {
				from = c.t // it came into the scope since: by a label, its folder, a board
			}
			want[key{e.Bytes(), s.ID}] = store.SilenceMark{EpisodeRef: store.EpisodeRef(e.Member), Silence: s.ID, From: from}
		}
		if found {
			muted++
		}
	}
	open = len(want)
	for _, m := range c.marks {
		k := key{Member(m.EpisodeRef).Bytes(), m.Silence}
		over := m.WindowEnd != nil && !m.WindowEnd.After(c.t)
		if _, ok := want[k]; ok && !over {
			delete(want, k)
			continue
		}
		m.To = c.t
		if over {
			m.To = *m.WindowEnd
		}
		if del := c.rules[ruleOf(m.Key)].DeletedAt; del != nil && del.Before(m.To) {
			m.To = del.UTC()
		}
		closed = append(closed, m)
	}
	return closed, slices.Collect(maps.Values(want)), muted, open
}

// markMoved marks the copies, in other groups, of alerts of this group that changed their state after W, which ends are, and that this
// decision found silenced for the first time: the pass that decides W took the change in too, so their new copies were made without a mark
// (heldCopies). Their groups are looked at at once. One that a group has told already stays as it is.
func (f *flusher) markMoved(ends []store.CopyRef) error {
	if len(ends) == 0 || !f.q.routed {
		return nil
	}
	next, err := f.tx.NextEpisodes(f.ctx(), ends)
	if err != nil {
		return err
	}
	ms := make([]store.RunningMember, 0, len(next))
	for _, e := range next {
		ms = append(ms, store.RunningMember{Key: e.Key, Start: e.Start, Member: sentJSON([]Episode{{Member: Member(e)}}, nil)})
	}
	copies, err := f.tx.CopiesElsewhere(f.ctx(), f.g.Hash, ms, f.w)
	if err != nil {
		return err
	}
	var refs []store.CopyRef
	var groups [][32]byte
	for _, c := range copies {
		if !c.Marked && !c.Told {
			refs, groups = append(refs, c.CopyRef), append(groups, c.Group)
		}
	}
	if err := f.tx.MarkCopies(f.ctx(), movedMark, refs); err != nil {
		return err
	}
	return f.tx.LookSoon(f.ctx(), groups, f.d.testNow())
}
