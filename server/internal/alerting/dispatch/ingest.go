package dispatch

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// ingest folds one batch of the organisation's outbox, the events with id at most E_B while a cut
// is pending, into episodes in one fenced transaction (#601 §4.2): under the interim
// route at policy version 0, else placed by the routed version (#575 §4.2). With plan, it first
// reads the organisation's policy state and assigns or ends its cut (assignCut). The first ingest of an
// organisation records its enablement. A group gaining an episode is created with its first
// deadline at max(visible + GroupWait, enabled_at); an existing group keeps its deadline (an
// undecided routed group's is lowered, N4). Every event read is consumed, heartbeat and meta
// events too. The transaction is bounded by left (what remains of the pass's ingest share): a
// batch that misses it is rolled back and the organisation's next batch is halved; a quick one
// doubles it back.
func (d *Dispatcher) ingest(ctx context.Context, w writer, org core.OrgID, left time.Duration, plan bool) error {
	now := d.now()
	fence := w.Fence()
	folded := 0
	size := d.batch[org]
	if size == 0 {
		size = ingestBatch
	}
	ictx, cancel := context.WithTimeout(ctx, left)
	defer cancel()
	began := time.Now()
	termStamp := !d.termStamped[org]
	err := w.Write(ictx, org, func(ctx context.Context, tx *store.OrgTx) error {
		folded = 0
		if err := tx.MarkDispatcher(ctx); err != nil {
			return err
		}
		enabled, routed, ok, err := tx.DispatchState(ctx)
		if err != nil {
			return err
		}
		if !ok {
			enabled = now
			if err := tx.CreateDispatchState(ctx, now); err != nil {
				return err
			}
		}
		if plan {
			if err := d.assignCut(ctx, tx, org); err != nil {
				return err
			}
		}
		// The upgrade's backfill (#635 §4.1): a routed organisation's first ingest of this release,
		// before any of its deadlines is decided.
		if routed > 0 {
			if err := d.backfillSources(ctx, tx, org, now); err != nil {
				return err
			}
		}
		// The term's first fenced write for the organisation: the progress stamp's capability and
		// the term's token (#577). An older leader never writes it, so its rows are never judged.
		if termStamp {
			if err := tx.StampFlushTerm(ctx, fence.Token); err != nil {
				return err
			}
		}
		if c := d.cuts[org]; c != nil && c.chunked {
			// A chunked switch freezes the organisation's ingest until it completes (#635 §4.4); its
			// heartbeat is scheduled still (ADR-0079, A1-4): the ticks are routed and consumed.
			return d.frozenHeartbeat(ctx, tx, org, now, fence.Token)
		}
		// The incident gate (#694 §4.1): an organisation with an incident node ingests only what
		// the grouper has settled, waiting at most maxHold.
		through := d.through(org)
		gt, err := d.gate(ctx, tx, org, routed, now)
		if err != nil {
			return err
		}
		if gt.hold {
			through = min(through, gt.through)
		}
		evs, err := tx.PendingEvents(ctx, size, through)
		if err != nil || len(evs) == 0 {
			return err
		}
		ids := make([]int64, 0, len(evs))
		var parsed []Event
		rules := map[[24]byte]uuid.UUID{}
		for _, e := range evs {
			ids = append(ids, e.ID)
			ev, ok, err := parseEvent(e)
			if err != nil {
				// A body this release cannot read is consumed, not retried forever.
				d.failed("decode", org, err)
				continue
			}
			if ok {
				parsed = append(parsed, ev)
				rules[ev.Key] = e.Rule
			}
		}
		fold := d.fold
		if routed > 0 {
			fold = func(ctx context.Context, tx *store.OrgTx, evs []Event, rules map[[24]byte]uuid.UUID, enabled, now time.Time, token int64) error {
				return d.foldRouted(ctx, tx, org, routed, evs, enabled, now, token, gt)
			}
		}
		if err := fold(ctx, tx, parsed, rules, enabled, now, fence.Token); err != nil {
			return err
		}
		// The heartbeat's schedule (#645 §4.2), before the batch is consumed.
		if err := d.heartbeat(ctx, tx, org, evs, fence.Token); err != nil {
			return err
		}
		if err := tx.ConsumeEvents(ctx, ids, now); err != nil {
			return err
		}
		if err := d.hooks.call(ctx, hookIngestBeforeCommit, strconv.Itoa(len(evs))); err != nil {
			return err
		}
		folded = len(evs)
		return nil
	})
	if err != nil {
		if c := d.cuts[org]; termStamp && c != nil && !c.chunked {
			// The term's stamp is not stored, so nothing tells others of this aim: the next pass takes a
			// fresh one (#771: a contact point that only the old target names may be deleted meanwhile).
			delete(d.cuts, org)
		}
		if ictx.Err() != nil && ctx.Err() == nil {
			d.batch[org] = max(size/2, minIngestBatch)
			return fmt.Errorf("dispatch: ingest of %d events missed its share of the pass (%v): %w", size, left, err)
		}
		return err
	}
	if termStamp {
		d.termStamped[org] = true
	}
	if time.Since(began) < left/2 {
		d.batch[org] = min(size*2, ingestBatch)
	}
	if folded > 0 {
		if o := d.marks[org]; o != nil {
			o.folded = true
		}
		_ = d.hooks.call(ctx, hookIngestCommitted, "")
	}
	return nil
}

// fold applies the events in id order to their fingerprints' episodes and writes the result.
func (d *Dispatcher) fold(ctx context.Context, tx *store.OrgTx, evs []Event, rules map[[24]byte]uuid.UUID, enabled, now time.Time,
	token int64) error {
	if len(evs) == 0 {
		return nil
	}
	keys := make([]store.EpisodeKey, 0, len(rules))
	for k, rule := range rules {
		keys = append(keys, store.EpisodeKey{GroupHash: groupHash(rule), Key: k})
	}
	rows, err := tx.Episodes(ctx, keys)
	if err != nil {
		return err
	}
	eps := map[[24]byte][]Episode{}
	for _, r := range rows {
		e, err := episodeFromRow(r)
		if err != nil {
			return err
		}
		eps[r.Key] = append(eps[r.Key], e)
	}
	first := map[uuid.UUID]time.Time{} // a group gaining an episode: its first deadline
	var looks [][32]byte               // the groups of silenced alerts that changed their state
	for _, ev := range evs {
		before := eps[ev.Key]
		after := Fold(before, ev)
		if opened(before, after) {
			rule := rules[ev.Key]
			if _, seen := first[rule]; !seen {
				first[rule] = maxTime(ev.Visible.Add(d.o.Timing.GroupWait), enabled)
			}
			if n := len(before); n > 0 && len(after) > n && before[n-1].MutedBy != "" && after[n-1].End.Equal(after[n].Start) {
				after[n].MutedBy = before[n-1].MutedBy // stored with it, as heldCopies does
				looks = append(looks, groupHash(rule))
			}
		}
		eps[ev.Key] = after
	}
	var out []store.EpisodeRow
	for k, list := range eps {
		gh := groupHash(rules[k])
		for _, e := range list {
			r, err := episodeRow(gh, rules[k], e)
			if err != nil {
				return err
			}
			r.MutedBy = e.MutedBy // of a new one; a stored one keeps its own
			out = append(out, r)
		}
	}
	if err := tx.DeleteCopies(ctx, takenOut(rows, func(k [24]byte) []Episode { return eps[k] })); err != nil {
		return err
	}
	if err := tx.UpsertEpisodes(ctx, out); err != nil {
		return err
	}
	for rule, next := range first {
		g := store.NotifyGroupRow{Hash: groupHash(rule), RouteID: routeID, GroupKey: GroupKey(rule), Rule: rule, NextFlushAt: next,
			CreatedAt: now, Fencing: token}
		if err := tx.EnsureNotifyGroup(ctx, g); err != nil {
			return err
		}
	}
	return tx.LookSoon(ctx, looks, d.testNow())
}

// opened reports whether a fold that made after of before opened an episode.
func opened(before, after []Episode) bool {
	n, m := len(before), len(after)
	return m > 0 && (n == 0 || !after[m-1].Start.Equal(before[n-1].Start)) && after[m-1].End == nil
}

// takenOut are the stored copies whose episode a fold took out, since its alert ended without a message (Fold). eps are the
// alert's episodes now.
func takenOut(rows []store.EpisodeRow, eps func([24]byte) []Episode) []store.EpisodeRow {
	var out []store.EpisodeRow
	for _, r := range rows {
		if !slices.ContainsFunc(eps(r.Key), func(e Episode) bool { return e.Start.Equal(r.Start) }) {
			out = append(out, r)
		}
	}
	return out
}

// foldRouted folds the events into the fingerprints' placed episodes (§4.2): every copy of an
// episode takes the fold's result; an episode the fold opens joins every match of the routed
// version for its routing labels (alertLabels of its rule's head), one copy per group with all the
// routes placing it there; a new group gets next_flush_at = max(visible + the shortest wait of
// its routes, enabled_at) and decided = false, an undecided group is lowered to that, a decided
// one keeps its deadline. A copy takes over the mark of a silenced alert (heldCopies). At an incident node the group is the episode's incident's (#694 §4.4).
func (d *Dispatcher) foldRouted(ctx context.Context, tx *store.OrgTx, org core.OrgID, routed int64, evs []Event, enabled, now time.Time,
	token int64, gt incidentGate) error {
	if len(evs) == 0 {
		return nil
	}
	comp, err := policy.Load(ctx, tx, d.cache, org, routed)
	if err != nil {
		return err
	}
	pl := d.newPlacer(ctx, tx, now, token, gt)
	var keys [][24]byte
	ruleSet := map[uuid.UUID]bool{}
	for _, ev := range evs {
		if !slices.Contains(keys, ev.Key) {
			keys = append(keys, ev.Key)
		}
		ruleSet[ruleOf(ev.Key)] = true
	}
	rows, err := tx.EpisodesByAlertKeys(ctx, keys)
	if err != nil {
		return err
	}
	placed := map[[24]byte][]Placed{}
	marks := map[store.CopyRef]string{} // of the stored copies
	for _, r := range rows {
		marks[store.CopyRef{Group: r.GroupHash, Key: r.Key, Start: r.Start.UTC()}] = r.MutedBy
		list := placed[r.Key]
		if n := len(list); n > 0 && list[n-1].Start.Equal(r.Start) {
			list[n-1].Copies = append(list[n-1].Copies, Copy{Group: r.GroupHash, Ref: r.Ref, RouteIDs: r.RouteIDs})
			continue
		}
		e, err := episodeFromRow(r)
		if err != nil {
			return err
		}
		placed[r.Key] = append(list, Placed{Episode: e, Copies: []Copy{{Group: r.GroupHash, Ref: r.Ref, RouteIDs: r.RouteIDs}}})
	}
	ids := make([]uuid.UUID, 0, len(ruleSet))
	for id := range ruleSet {
		ids = append(ids, id)
	}
	heads, err := tx.RuleHeads(ctx, ids)
	if err != nil {
		return err
	}
	open, err := tx.OpenSourceVersions(ctx, keys)
	if err != nil {
		return err
	}
	sources := newSourceModel(open)
	var placedAt []store.RuleRoute
	groups := map[[32]byte]groupPlacement{}
	first := map[[32]byte]time.Time{}
	for _, ev := range evs {
		rule := ruleOf(ev.Key)
		info := infoOf(rule, heads[rule])
		before := placed[ev.Key]
		// An alert that ended unseen and is back goes on in the groups where it was told, as one that runs does when the policy changes (Place).
		left := leftCopies(before)
		pl.left = left
		placed[ev.Key] = FoldPlaced(before, ev, func(e Episode) []Copy {
			cs, gp := placeCopies(comp, info, e, pl.keyer(rule, info.UID))
			if len(left) > 0 {
				keep, add, _ := Place(left, cs)
				cs = slices.Concat(keep, add)
				maps.DeleteFunc(gp, func(h [32]byte, _ groupPlacement) bool {
					return !slices.ContainsFunc(cs, func(c Copy) bool { return c.Group == h })
				})
			}
			for _, c := range cs {
				for _, id := range c.RouteIDs {
					placedAt = append(placedAt, store.RuleRoute{Rule: rule, Route: id})
				}
			}
			for h, g := range gp {
				next := maxTime(e.Origin.Add(g.wait), enabled)
				if cur, ok := first[h]; !ok || next.Before(cur) {
					first[h] = next
				}
				groups[h] = g
			}
			return cs
		})
		sources.apply(ev, plainOf(before), plainOf(placed[ev.Key]))
	}
	if pl.err != nil {
		return pl.err
	}
	if err := tx.WriteInhibitSources(ctx, sources.writes()); err != nil {
		return err
	}
	if err := tx.UpsertRuleRoutes(ctx, placedAt, now); err != nil {
		return err
	}
	var out []store.EpisodeRow
	var looks [][32]byte
	for k, list := range placed {
		held := heldCopies(list, marks)
		for _, p := range list {
			for _, c := range p.Copies {
				r, err := episodeRow(c.Group, ruleOf(k), p.Episode)
				if err != nil {
					return err
				}
				r.RouteIDs = c.RouteIDs
				if mark, ok := held[store.CopyRef{Group: c.Group, Key: k, Start: p.Start}]; ok {
					looks, r.MutedBy = append(looks, c.Group), mark
				}
				out = append(out, r)
			}
		}
	}
	if err := tx.DeleteCopies(ctx, takenOut(rows, func(k [24]byte) []Episode { return plainOf(placed[k]) })); err != nil {
		return err
	}
	if err := tx.UpsertEpisodes(ctx, out); err != nil {
		return err
	}
	for h, next := range first {
		g := groups[h]
		err := tx.PlaceGroup(ctx, store.PlacedGroup{Hash: h, RouteID: g.route, GroupKey: g.key, Ref: g.ref, GroupLabels: g.labels,
			NextFlushAt: next, CreatedAt: now, Fencing: token})
		if err != nil {
			return err
		}
	}
	return tx.LookSoon(ctx, looks, d.testNow())
}

// heldCopies are the new copies of an alert, whose episodes are list, that changed its state while a silence held it back, each with the mark
// that it starts with. Their groups are asked at once whether, or until when, the alert is held back in its new state, and not only when they
// would have been asked about the old one. In a group that has its last episode the copy takes that one's mark, in another it is that of an alert that came from elsewhere (cameWith). It is
// stored with the copy, so the next change finds it there, however soon it comes. marks are those of the stored copies.
func heldCopies(list []Placed, marks map[store.CopyRef]string) map[store.CopyRef]string {
	out := map[store.CopyRef]string{}
	var last map[[32]byte]string // the marks of the last episode's copies, by group
	held := ""                   // what a copy in another group gets, "" when none of them has a mark
	for i, p := range list {
		cur := make(map[[32]byte]string, len(p.Copies))
		stored := false
		for _, c := range p.Copies {
			if mark, ok := marks[store.CopyRef{Group: c.Group, Key: p.Key, Start: p.Start}]; ok {
				stored, cur[c.Group] = true, mark
			}
		}
		if !stored && held != "" && list[i-1].End != nil && list[i-1].End.Equal(p.Start) {
			for _, c := range p.Copies {
				mark, ok := last[c.Group]
				if !ok {
					mark = held
				}
				cur[c.Group] = mark
				out[store.CopyRef{Group: c.Group, Key: p.Key, Start: p.Start}] = mark
			}
		}
		last, held = cur, ""
		for _, mark := range cur {
			held = cameWith(held, mark)
		}
	}
	return out
}

func episodeFromRow(r store.EpisodeRow) (Episode, error) {
	e := Episode{Member: Member{Key: r.Key, State: r.State, Start: r.Start.UTC()}, End: r.End, EventID: r.EventID, Origin: r.Origin,
		MutedBy: r.MutedBy, UnmutedAt: r.UnmutedAt, Unseen: r.Unseen}
	if e.End != nil {
		end := e.End.UTC()
		e.End = &end
	}
	if err := json.Unmarshal(r.Labels, &e.Labels); err != nil {
		return Episode{}, fmt.Errorf("dispatch: episode labels: %w", err)
	}
	return e, nil
}

func episodeRow(gh [32]byte, rule uuid.UUID, e Episode) (store.EpisodeRow, error) {
	labels := e.Labels
	if labels == nil {
		labels = map[string]string{}
	}
	b, err := json.Marshal(maps.Clone(labels))
	if err != nil {
		return store.EpisodeRow{}, fmt.Errorf("dispatch: episode labels: %w", err)
	}
	return store.EpisodeRow{GroupHash: gh, Key: e.Key, Start: e.Start, State: e.State, Rule: rule, Labels: b, End: e.End, EventID: e.EventID,
		Origin: e.Origin, Unseen: e.Unseen}, nil
}

// plainOf is the placed episodes without their copies.
func plainOf(ps []Placed) []Episode {
	out := make([]Episode, len(ps))
	for i := range ps {
		out[i] = ps[i].Episode
	}
	return out
}

// backfillSources writes, once per organisation (until sources_ready), a version of every episode
// open or ended at or after the prune floor whose key has none: the episodes an earlier release
// folded without inhibition sources (#635 §4.1 "Upgrade").
func (d *Dispatcher) backfillSources(ctx context.Context, tx *store.OrgTx, org core.OrgID, now time.Time) error {
	c, err := tx.DispatchCut(ctx)
	if err != nil || c.SourcesReady {
		return err
	}
	floor, err := tx.SourcesFloor(ctx, now)
	if err != nil {
		return err
	}
	n, err := tx.BackfillInhibitSources(ctx, floor)
	if err != nil {
		return err
	}
	d.log.Info("alerting_inhibit_sources_backfilled", "org", org.String(), "versions", n)
	return nil
}
