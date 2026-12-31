package dispatch

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The switch (§4.1 step 4): once every event up to E_B is folded and no deadline before B is left,
// one fenced transaction re-places every open episode under P and records P as the routed version
// with switched_at = B.

// groupPlacement is what creating a routed group needs: its key, reference, labels, the first
// route placing a copy there, and the shortest wait of the routes placing it. incident marks a
// group of an incident node (#694).
type groupPlacement struct {
	key, ref, route string
	labels          []byte
	wait            time.Duration
	incident        bool
	// incidentID and fallback are an incident node's resolved placement (resolve): its incident,
	// or its rule's fallback group.
	incidentID *uuid.UUID
	fallback   bool
}

// placeCopies routes an episode through c (its routing labels are alertLabels of its rule's head):
// one copy per group, with every route placing it there (R3-1), and each group's placement. An
// incident node's match is keyed by inc (#694).
func placeCopies(c *policy.Compiled, info ruleInfo, e Episode, inc keyer) ([]Copy, map[[32]byte]groupPlacement) {
	tr := c.Route(alertLabels(info, e))
	var out []Copy
	groups := map[[32]byte]groupPlacement{}
	idx := map[[32]byte]int{}
	for _, m := range tr.Matches {
		key, gl := m.GroupKey, m.GroupLabels
		hash := m.GroupHash
		if m.Incident {
			key, gl = inc(m, e)
			hash = policy.GroupHash(key)
		}
		if i, ok := idx[hash]; ok {
			if !slices.Contains(out[i].RouteIDs, m.Node.ID) {
				out[i].RouteIDs = append(out[i].RouteIDs, m.Node.ID)
			}
			g := groups[hash]
			g.wait = min(g.wait, m.Node.Timing.GroupWait)
			groups[hash] = g
			continue
		}
		idx[hash] = len(out)
		out = append(out, Copy{Group: hash, Ref: m.Ref, RouteIDs: []string{m.Node.ID}})
		labels, err := json.Marshal(gl)
		if err != nil { // a map of strings always marshals
			labels = []byte("{}")
		}
		groups[hash] = groupPlacement{key: key, ref: m.Ref, route: m.Node.ID, labels: labels, wait: m.Node.Timing.GroupWait, incident: m.Incident}
	}
	return out, groups
}

// infoOf is a rule head as a payload and routing labels need it.
func infoOf(id uuid.UUID, h store.RoutingRuleHead) ruleInfo {
	return ruleInfo{ID: id, UID: h.UID, Title: h.Title, Severity: h.Sev}
}

// switchState is a switch transaction's outcome: done (switched now, or found switched),
// switched (by this transaction), due (a deadline before B is left: the cut is dropped), started
// (a chunked cut was recorded), and chunk (a chunk's number, for the hooks).
type switchState struct {
	done, switched, due, started bool
	chunk                        int
}

// maxChunkPass bounds the chunks of a cut one pass runs, as a multiple of the pass budget: the
// organisation is frozen while its cut runs, so the pass finishes it when it can.
const maxChunkPass = 10

// planBatch is the most plan rows one fenced transaction writes.
const planBatch = 5000

// trySwitch runs the organisation's switch. It reports whether the cut was dropped because pre-B
// work is left (R4-1): the caller then runs the organisation's normal pass. With events up to E_B
// still pending the cut is kept for the next pass. Over cutChunk open keys the switch is a chunked
// cut (#635 §4.4, A1-3): it is recorded, its plan written from one snapshot, then applied chunk by
// chunk until it completes or the pass's chunk time is spent, each step in its own fenced
// transaction; a failed step leaves the durable cut for the next pass or term.
func (d *Dispatcher) trySwitch(ctx context.Context, w writer, org core.OrgID) (bool, error) {
	c := d.cuts[org]
	token := w.Fence().Token
	started := time.Now()
	failed := func(err error) (bool, error) {
		// The durable cut stays: the next pass (or term) resumes it from its row.
		delete(d.cuts, org)
		d.m.cutover.WithLabelValues("failed").Inc()
		d.failed("cutover", org, err)
		if fatal(ctx, err) {
			return false, err
		}
		return false, nil
	}
	if !c.chunked {
		if err := d.hooks.call(ctx, hookPlanStep, "begin"); err != nil {
			return false, err
		}
		now := d.now()
		var st switchState
		err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			st = switchState{}
			return d.switchTx(ctx, tx, org, c, now, token, &st)
		})
		if err != nil {
			return false, err
		}
		if !st.started {
			return d.switchOutcome(ctx, org, c, st)
		}
		if err := d.hooks.call(ctx, hookPlanStep, "recorded"); err != nil {
			return false, err
		}
		c.chunked = true
	}
	for {
		if !c.planned {
			if err := d.planCut(ctx, w, org, c); err != nil {
				return failed(err)
			}
			c.planned = true
		}
		now := d.now()
		var st switchState
		err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			st = switchState{chunk: c.chunks + 1}
			return d.chunkTx(ctx, tx, org, c, now, token, &st)
		})
		if err != nil {
			return failed(err)
		}
		if st.chunk > c.chunks {
			c.chunks = st.chunk
			d.m.chunks.Inc()
			d.m.frozen.Set(now.Sub(c.b).Seconds())
			if err := d.hooks.call(ctx, hookChunkCommitted, strconv.Itoa(st.chunk)); err != nil {
				delete(d.cuts, org)
				return false, err
			}
		}
		if st.done {
			d.m.frozen.Set(0)
			return d.switchOutcome(ctx, org, c, st)
		}
		if time.Since(started) >= maxChunkPass*d.o.Budget {
			return false, nil
		}
	}
}

// switchOutcome records a switch's outcome (done, due or waiting).
func (d *Dispatcher) switchOutcome(ctx context.Context, org core.OrgID, c *cut, st switchState) (bool, error) {
	switch {
	case st.done:
		delete(d.cuts, org)
		delete(d.pendingSince, org)
		if st.switched {
			d.m.cutover.WithLabelValues("switched").Inc()
			d.log.Info("alerting_policy_switched", "org", org.String(), "version", c.p, "chunks", c.chunks)
			if err := d.hooks.call(ctx, hookSwitchCommitted, org.String()); err != nil {
				return false, err
			}
		}
		return false, nil
	case st.due:
		delete(d.cuts, org)
		d.m.deferCut.Inc()
		d.m.cutover.WithLabelValues("deferred").Inc()
		d.log.Warn("alerting_policy_cutover_deferred", "org", org.String(), "version", c.p)
		return true, nil
	default:
		d.m.cutover.WithLabelValues("waiting").Inc()
		return false, nil
	}
}

// openEpisode is one open episode's copies at the switch.
type openEpisode struct {
	rows []store.EpisodeRow
}

// switchTx is the switch's transaction (§4.1 step 4): it locks dispatch_state and every group (in
// hash order) and re-checks the conditions under the locks. Over cutChunk open keys it records the
// durable cut (P, B, E_B: #635 §4.4) and stops: the plan and its chunks follow. Otherwise it plans
// and applies the switch at once: (a0) a deleted rule's open copies end at max(start,
// deleted_at), keeping their placement (R3-3); (a) every open episode is placed under P in
// alert-key order (Place: kept copies get P's route ids, R4-2; added copies create or lower their
// groups' deadlines from max(origin, B) + wait; dropped copies are withdrawn); (b) every cutoff is
// cleared; (d) P is recorded with switched_at = B.
func (d *Dispatcher) switchTx(ctx context.Context, tx *store.OrgTx, org core.OrgID, c *cut, now time.Time, token int64, st *switchState) error {
	if err := tx.MarkDispatcher(ctx); err != nil {
		return err
	}
	enabled, routed, ok, err := tx.LockDispatchState(ctx)
	if err != nil {
		return err
	}
	if ok && routed >= c.p {
		st.done = true
		return nil
	}
	if !ok {
		enabled = now
	}
	dc, err := tx.DispatchCut(ctx)
	if err != nil {
		return err
	}
	if dc.Active {
		if dc.Target != c.p || !dc.B.Equal(c.b) || dc.EB != c.eb {
			return fmt.Errorf("dispatch: the stored cut (%d at %v) is not this one (%d at %v)", dc.Target, dc.B, c.p, c.b)
		}
		st.started = true
		return nil
	}
	if _, err := tx.LockOrgGroups(ctx); err != nil {
		return err
	}
	if due, err := tx.OrgDueBefore(ctx, c.b); err != nil || due {
		st.due = due
		return err
	}
	if pending, err := tx.OrgPendingThrough(ctx, c.eb); err != nil || pending {
		return err
	}
	comp, err := policy.Load(ctx, tx, d.cache, org, c.p)
	if err != nil {
		return err
	}
	// A target with an incident node switches once the grouper settled every transition up to E_B
	// of an alert with an open episode, consumed or not (#694 review r1 #1), waiting at most
	// maxHold; past it, the episodes without an incident go to their rules' fallback groups.
	gt, wait, err := d.cutGate(ctx, tx, comp, c, now, true)
	if err != nil || wait {
		return err
	}
	// A v0 organisation's first switch backfills the inhibition sources (#635 §4.1).
	if routed == 0 && !dc.SourcesReady {
		floor, err := tx.SourcesFloor(ctx, now)
		if err != nil {
			return err
		}
		if _, err := tx.BackfillInhibitSources(ctx, floor); err != nil {
			return err
		}
	}
	n, err := tx.OrgOpenKeyCount(ctx)
	if err != nil {
		return err
	}
	if n > int64(d.cutChunk) {
		st.started = true
		return tx.StartCut(ctx, c.p, c.b, c.eb)
	}
	rows, err := tx.OrgOpenEpisodes(ctx)
	if err != nil {
		return err
	}
	var pl *incidentPlacer
	if comp.HasIncident() {
		pl = d.newPlanPlacer(ctx, tx, now, gt)
	}
	plan, err := d.planRows(ctx, tx, comp, c, rows, pl, enabled)
	if err != nil {
		return err
	}
	if err := d.applyPlan(ctx, tx, plan, rows, now, token); err != nil {
		return err
	}
	if err := tx.ClearCutoffs(ctx); err != nil {
		return err
	}
	if err := tx.SwitchPolicy(ctx, c.p, c.b, enabled); err != nil {
		return err
	}
	if err := d.hooks.call(ctx, hookSwitchBeforeCommit, org.String()); err != nil {
		return err
	}
	st.done, st.switched = true, true
	return nil
}

// cutGate is the incident gate of a switch to comp (#694): the grouper's settled point; wait when
// an open episode's transition up to E_B is not yet settled within maxHold (never for a recorded
// cut, frozen: canWait false).
func (d *Dispatcher) cutGate(ctx context.Context, tx *store.OrgTx, comp *policy.Compiled, c *cut, now time.Time, canWait bool) (incidentGate, bool, error) {
	if !comp.HasIncident() {
		return incidentGate{}, false, nil
	}
	gs, err := tx.GrouperGate(ctx)
	if err != nil {
		return incidentGate{}, false, err
	}
	gt := incidentGate{g: settledPoint(gs), gapUntil: gs.GapUntil}
	_, visible, ok, err := tx.FirstUnsettledOpen(ctx, gt.g, c.eb)
	if err != nil {
		return incidentGate{}, false, err
	}
	if canWait && ok && !visible.Before(now.Add(-maxHold)) {
		return gt, true, nil // waiting for the grouper: the cut is kept for the next pass
	}
	gt.expired = ok
	return gt, false, nil
}

// planCut writes the recorded cut's plan (#635 A1-3) unless it is written: a partial plan (a
// takeover before cut_planned) is deleted, the plan is computed from one repeatable-read snapshot
// (placement, incident resolution, grouper gate and rule heads), then written in fenced batches,
// the last setting cut_planned.
func (d *Dispatcher) planCut(ctx context.Context, w writer, org core.OrgID, c *cut) error {
	planned := false
	check := func(ctx context.Context, tx *store.OrgTx) (store.DispatchCut, error) {
		if err := tx.MarkDispatcher(ctx); err != nil {
			return store.DispatchCut{}, err
		}
		if _, _, _, err := tx.LockDispatchState(ctx); err != nil {
			return store.DispatchCut{}, err
		}
		dc, err := tx.DispatchCut(ctx)
		if err != nil {
			return dc, err
		}
		if !dc.Active || dc.Target != c.p || !dc.B.Equal(c.b) || dc.EB != c.eb {
			return dc, fmt.Errorf("dispatch: the stored cut is not this one (%d at %v)", c.p, c.b)
		}
		return dc, nil
	}
	err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		dc, err := check(ctx, tx)
		if err != nil {
			return err
		}
		if planned = dc.Planned; planned {
			return nil
		}
		return tx.DeleteCutPlan(ctx)
	})
	if err != nil || planned {
		return err
	}
	if err := d.hooks.call(ctx, hookPlanStep, "cleaned"); err != nil {
		return err
	}
	now := d.now()
	var plan []store.PlanRow
	err = d.o.DB.TxWith(ctx, org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		enabled, _, ok, err := tx.DispatchState(ctx)
		if err != nil {
			return err
		}
		if !ok {
			enabled = now
		}
		comp, err := policy.Load(ctx, tx, d.cache, org, c.p)
		if err != nil {
			return err
		}
		rows, err := tx.OrgOpenEpisodesRead(ctx)
		if err != nil {
			return err
		}
		gt, _, err := d.cutGate(ctx, tx, comp, c, now, false)
		if err != nil {
			return err
		}
		var pl *incidentPlacer
		if comp.HasIncident() {
			pl = d.newPlanPlacer(ctx, tx, now, gt)
		}
		plan, err = d.planRows(ctx, tx, comp, c, rows, pl, enabled)
		return err
	})
	if err != nil {
		return err
	}
	if err := d.hooks.call(ctx, hookPlanStep, "snapshot"); err != nil {
		return err
	}
	for i := 0; i == 0 || i < len(plan); i += planBatch {
		batch := plan[i:min(i+planBatch, len(plan))]
		last := i+planBatch >= len(plan)
		err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			dc, err := check(ctx, tx)
			if err != nil {
				return err
			}
			if dc.Planned {
				return fmt.Errorf("dispatch: the cut to %d is already planned", c.p)
			}
			if err := tx.InsertCutPlan(ctx, c.p, batch); err != nil {
				return err
			}
			if last {
				return tx.SetCutPlanned(ctx)
			}
			return nil
		})
		if err != nil {
			return err
		}
		if err := d.hooks.call(ctx, hookPlanStep, "batch"); err != nil {
			return err
		}
	}
	return nil
}

// chunkTx applies the plan rows of the cut's next cutChunk alert keys (#635 §4.4, A1-3), in one
// fenced transaction holding the dispatch state FOR UPDATE: the stored cut must be this one and
// planned. Fewer keys than cutChunk is the last chunk: (b) the cutoffs are cleared, (d) P is
// recorded with switched_at = B and the cut ends.
func (d *Dispatcher) chunkTx(ctx context.Context, tx *store.OrgTx, org core.OrgID, c *cut, now time.Time, token int64, st *switchState) error {
	if err := tx.MarkDispatcher(ctx); err != nil {
		return err
	}
	enabled, routed, ok, err := tx.LockDispatchState(ctx)
	if err != nil {
		return err
	}
	if ok && routed >= c.p {
		st.done = true
		return nil
	}
	dc, err := tx.DispatchCut(ctx)
	if err != nil {
		return err
	}
	if !dc.Active || !dc.Planned || dc.Target != c.p || !dc.B.Equal(c.b) || dc.EB != c.eb {
		return fmt.Errorf("dispatch: the stored cut is not this planned one (%d at %v)", c.p, c.b)
	}
	plan, keys, err := tx.CutPlanChunk(ctx, c.p, dc.Cursor, d.cutChunk)
	if err != nil {
		return err
	}
	if len(plan) > 0 {
		hi := plan[len(plan)-1].Key
		rows, err := tx.OrgOpenEpisodesBetween(ctx, dc.Cursor, hi[:])
		if err != nil {
			return err
		}
		if err := d.applyPlan(ctx, tx, plan, rows, now, token); err != nil {
			return err
		}
		if keys >= d.cutChunk {
			if err := tx.AdvanceCut(ctx, hi); err != nil {
				return err
			}
			return d.hooks.call(ctx, hookChunkBeforeCommit, strconv.Itoa(st.chunk))
		}
	}
	if err := tx.ClearCutoffs(ctx); err != nil {
		return err
	}
	if err := tx.SwitchPolicy(ctx, c.p, c.b, enabled); err != nil {
		return err
	}
	if err := tx.EndCut(ctx); err != nil {
		return err
	}
	if err := d.hooks.call(ctx, hookChunkBeforeCommit, strconv.Itoa(st.chunk)); err != nil {
		return err
	}
	if err := d.hooks.call(ctx, hookSwitchBeforeCommit, org.String()); err != nil {
		return err
	}
	st.done, st.switched = true, true
	return nil
}

// planRows plans the open copies rows (in alert-key order) under comp (§4.1 (a0), (a)) with the
// rules' heads as tx reads them: per copy, kept (with P's route ids), added (with its group, its
// first deadline and, at an incident node, its incident or its rule fallback from pl), dropped, or
// ended (a deleted rule's). Nothing is written.
func (d *Dispatcher) planRows(ctx context.Context, tx *store.OrgTx, comp *policy.Compiled, c *cut, rows []store.EpisodeRow, pl *incidentPlacer,
	enabled time.Time) ([]store.PlanRow, error) {
	var order []openEpisode
	ruleSet := map[uuid.UUID]bool{}
	for _, r := range rows {
		ruleSet[r.Rule] = true
		n := len(order)
		if n > 0 && order[n-1].rows[0].Key == r.Key && order[n-1].rows[0].Start.Equal(r.Start) {
			order[n-1].rows = append(order[n-1].rows, r)
			continue
		}
		order = append(order, openEpisode{rows: []store.EpisodeRow{r}})
	}
	heads, err := tx.RuleHeads(ctx, sortedUUIDs(ruleSet))
	if err != nil {
		return nil, err
	}
	var plan []store.PlanRow
	for _, oe := range order {
		first := oe.rows[0]
		h, found := heads[first.Rule]
		if found && h.DeletedAt != nil { // (a0)
			end := maxTime(first.Start, h.DeletedAt.UTC())
			for _, r := range oe.rows {
				plan = append(plan, store.PlanRow{Key: r.Key, Start: r.Start, Group: r.GroupHash, Op: "end", EndsAt: &end})
			}
			continue
		}
		e, err := episodeFromRow(first)
		if err != nil {
			return nil, err
		}
		cur := make([]Copy, 0, len(oe.rows))
		for _, r := range oe.rows {
			cur = append(cur, Copy{Group: r.GroupHash, Ref: r.Ref, RouteIDs: r.RouteIDs})
		}
		to, groups := placeCopies(comp, infoOf(first.Rule, h), e, placeholderKeyer)
		keep, add, drop := Place(cur, to)
		if pl != nil {
			// The copies added at an incident node join their incident's group (kept ones stay
			// where they are, ADR-0077 §3).
			if add, groups, err = pl.resolve(add, groups, first.Rule, h.UID, e); err != nil {
				return nil, err
			}
		}
		for _, k := range keep {
			plan = append(plan, store.PlanRow{Key: first.Key, Start: first.Start, Group: k.Group, Op: "keep", RouteIDs: k.RouteIDs})
		}
		for _, a := range add {
			g := groups[a.Group]
			next := maxTime(maxTime(e.Origin, c.b).Add(g.wait), enabled)
			plan = append(plan, store.PlanRow{Key: first.Key, Start: first.Start, Group: a.Group, Op: "add", RouteIDs: a.RouteIDs, GroupKey: g.key,
				Ref: g.ref, GroupLabels: g.labels, NextFlushAt: &next, Incident: g.incidentID, Fallback: g.incident && g.fallback})
		}
		for _, x := range drop {
			plan = append(plan, store.PlanRow{Key: first.Key, Start: first.Start, Group: x.Group, Op: "drop"})
		}
	}
	return plan, nil
}

// applyPlan applies plan rows to the open copies rows of their alert keys: the ended copies end
// (with their sources), the kept ones take their route ids, the added ones join their groups
// (created or lowered to their first deadline, the incident routes and rule fallbacks recorded as
// planned), with the mark of an alert that a silence held back; the dropped ones are withdrawn; every kept or added copy's routes are recorded.
func (d *Dispatcher) applyPlan(ctx context.Context, tx *store.OrgTx, plan []store.PlanRow, rows []store.EpisodeRow, now time.Time, token int64) error {
	type copyKey struct {
		key   [24]byte
		start int64
		group [32]byte
	}
	type epKey struct {
		key   [24]byte
		start int64
	}
	byCopy := make(map[copyKey]store.EpisodeRow, len(rows))
	byEpisode := make(map[epKey]store.EpisodeRow, len(rows))
	held := map[epKey]string{} // the mark that a copy in another group gets of one that a silence held back
	for _, r := range rows {
		if k := (epKey{r.Key, r.Start.UnixNano()}); r.MutedBy != "" {
			held[k] = cameWith(held[k], r.MutedBy)
		}
		byCopy[copyKey{r.Key, r.Start.UnixNano(), r.GroupHash}] = r
		if _, ok := byEpisode[epKey{r.Key, r.Start.UnixNano()}]; !ok {
			byEpisode[epKey{r.Key, r.Start.UnixNano()}] = r
		}
	}
	var upserts, drops, ended []store.EpisodeRow
	var placedAt []store.RuleRoute
	groups := map[[32]byte]store.PlacedGroup{}
	var looks [][32]byte
	for _, p := range plan {
		r, ok := byCopy[copyKey{p.Key, p.Start.UnixNano(), p.Group}]
		rule := ruleOf(p.Key)
		switch p.Op {
		case "end":
			if !ok {
				continue
			}
			end := *p.EndsAt
			r.End = &end
			upserts, ended = append(upserts, r), append(ended, r)
		case "keep":
			if !ok {
				continue
			}
			for _, id := range p.RouteIDs {
				placedAt = append(placedAt, store.RuleRoute{Rule: rule, Route: id})
			}
			if !slices.Equal(r.RouteIDs, p.RouteIDs) {
				r.RouteIDs = p.RouteIDs
				upserts = append(upserts, r)
			}
		case "drop":
			if ok {
				drops = append(drops, r)
			}
		case "add":
			base, ok := byEpisode[epKey{p.Key, p.Start.UnixNano()}]
			if !ok {
				continue
			}
			for _, id := range p.RouteIDs {
				placedAt = append(placedAt, store.RuleRoute{Rule: rule, Route: id})
			}
			base.GroupHash, base.RouteIDs, base.MutedBy = p.Group, p.RouteIDs, ""
			if mark := held[epKey{p.Key, p.Start.UnixNano()}]; mark != "" {
				base.MutedBy = mark // the new group is asked at once whether it may tell the alert
				looks = append(looks, p.Group)
			}
			upserts = append(upserts, base)
			route := ""
			if len(p.RouteIDs) > 0 {
				route = p.RouteIDs[0]
			}
			if g, ok := groups[p.Group]; !ok || p.NextFlushAt.Before(g.NextFlushAt) {
				groups[p.Group] = store.PlacedGroup{Hash: p.Group, RouteID: route, GroupKey: p.GroupKey, Ref: p.Ref, GroupLabels: p.GroupLabels,
					NextFlushAt: *p.NextFlushAt, CreatedAt: now, Fencing: token}
			}
			var hash [8]byte
			copy(hash[:], p.Key[16:])
			switch {
			case p.Incident != nil:
				if err := tx.InsertIncidentRoute(ctx, *p.Incident, p.Ref, p.GroupKey, now, token); err != nil {
					return err
				}
			case p.Fallback:
				fb := store.RouteFallback{Rule: rule, LabelsHash: hash, Start: p.Start, GroupKey: p.GroupKey}
				if err := tx.InsertRouteFallback(ctx, fb, p.Ref, now); err != nil {
					return err
				}
				d.m.incFallback.WithLabelValues(fallbackNoIncident).Inc()
			}
		}
	}
	if err := tx.DeleteCopies(ctx, drops); err != nil {
		return err
	}
	if err := tx.UpsertEpisodes(ctx, upserts); err != nil {
		return err
	}
	if err := closeSources(ctx, tx, ended); err != nil {
		return err
	}
	hashes := make([][32]byte, 0, len(groups))
	for h := range groups {
		hashes = append(hashes, h)
	}
	slices.SortFunc(hashes, func(a, b [32]byte) int { return bytes.Compare(a[:], b[:]) })
	for _, h := range hashes {
		if err := tx.PlaceGroup(ctx, groups[h]); err != nil {
			return err
		}
	}
	if err := tx.LookSoon(ctx, looks, d.testNow()); err != nil {
		return err
	}
	return tx.UpsertRuleRoutes(ctx, placedAt, now)
}
