package dispatch

import (
	"context"
	"encoding/json"
	"slices"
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
// switched (by this transaction), due (a deadline before B is left: the cut is dropped).
type switchState struct{ done, switched, due bool }

// trySwitch runs the organisation's switch. It reports whether the cut was dropped because pre-B
// work is left (R4-1): the caller then runs the organisation's normal pass. With events up to E_B
// still pending the cut is kept for the next pass.
func (d *Dispatcher) trySwitch(ctx context.Context, w writer, org core.OrgID) (bool, error) {
	c := d.cuts[org]
	now := d.now()
	token := w.Fence().Token
	var st switchState
	err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		st = switchState{}
		return d.switchTx(ctx, tx, org, c, now, token, &st)
	})
	if err != nil {
		return false, err
	}
	switch {
	case st.done:
		delete(d.cuts, org)
		delete(d.pendingSince, org)
		if st.switched {
			d.m.cutover.WithLabelValues("switched").Inc()
			d.log.Info("alerting_policy_switched", "org", org.String(), "version", c.p)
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
// hash order), re-checks the conditions under the locks, then (a0) ends deleted rules' open copies
// at max(start, deleted_at), keeping their placement (R3-3); (a) places every open episode under P
// in alert-key order (Place: kept copies get P's route ids, R4-2; added copies create or lower
// their groups' deadlines from max(origin, B) + wait; dropped copies are withdrawn); (b) clears
// every cutoff; (d) records P with switched_at = B.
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
	rows, err := tx.OrgOpenEpisodes(ctx)
	if err != nil {
		return err
	}
	// The incident placements of the copies the switch adds (#694): every event up to E_B is
	// folded, so the stamps the grouper has written decide them.
	// A target with an incident node switches once the grouper settled every transition up to E_B
	// of an alert with an open episode, consumed or not (#694 review r1 #1), waiting at most
	// maxHold; past it, the episodes without an incident go to their rules' fallback groups.
	var pl *incidentPlacer
	if comp.HasIncident() {
		st, err := tx.GrouperGate(ctx)
		if err != nil {
			return err
		}
		gt := incidentGate{g: settledPoint(st), gapUntil: st.GapUntil}
		_, visible, ok, err := tx.FirstUnsettledOpen(ctx, gt.g, c.eb)
		if err != nil {
			return err
		}
		if ok && !visible.Before(now.Add(-maxHold)) {
			return nil // waiting for the grouper: the cut is kept for the next pass
		}
		gt.expired = ok
		pl = d.newPlacer(ctx, tx, now, token, gt)
	}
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
	ids := make([]uuid.UUID, 0, len(ruleSet))
	for id := range ruleSet {
		ids = append(ids, id)
	}
	heads, err := tx.RuleHeads(ctx, ids)
	if err != nil {
		return err
	}
	var upserts, drops []store.EpisodeRow
	type placed struct {
		g    groupPlacement
		next time.Time
	}
	groupsAdded := map[[32]byte]placed{}
	for _, oe := range order {
		first := oe.rows[0]
		h, found := heads[first.Rule]
		if found && h.DeletedAt != nil { // (a0)
			end := maxTime(first.Start, h.DeletedAt.UTC())
			for _, r := range oe.rows {
				r.End = &end
				upserts = append(upserts, r)
			}
			continue
		}
		e, err := episodeFromRow(first)
		if err != nil {
			return err
		}
		cur := make([]Copy, 0, len(oe.rows))
		byGroup := map[[32]byte]store.EpisodeRow{}
		for _, r := range oe.rows {
			cur = append(cur, Copy{Group: r.GroupHash, Ref: r.Ref, RouteIDs: r.RouteIDs})
			byGroup[r.GroupHash] = r
		}
		to, groups := placeCopies(comp, infoOf(first.Rule, h), e, placeholderKeyer)
		keep, add, drop := Place(cur, to)
		if pl != nil {
			// The copies added at an incident node join their incident's group (kept ones stay
			// where they are, ADR-0077 §3).
			if add, groups, err = pl.resolve(add, groups, first.Rule, h.UID, e); err != nil {
				return err
			}
		}
		for _, k := range keep {
			if r := byGroup[k.Group]; !slices.Equal(r.RouteIDs, k.RouteIDs) {
				r.RouteIDs = k.RouteIDs
				upserts = append(upserts, r)
			}
		}
		for _, a := range add {
			r := first
			r.GroupHash, r.RouteIDs = a.Group, a.RouteIDs
			upserts = append(upserts, r)
			g := groups[a.Group]
			next := maxTime(maxTime(e.Origin, c.b).Add(g.wait), enabled)
			if p, ok := groupsAdded[a.Group]; !ok || next.Before(p.next) {
				groupsAdded[a.Group] = placed{g: g, next: next}
			}
		}
		for _, x := range drop {
			r := byGroup[x.Group]
			drops = append(drops, r)
		}
	}
	if err := tx.DeleteCopies(ctx, drops); err != nil {
		return err
	}
	if err := tx.UpsertEpisodes(ctx, upserts); err != nil {
		return err
	}
	for h, p := range groupsAdded {
		err := tx.PlaceGroup(ctx, store.PlacedGroup{Hash: h, RouteID: p.g.route, GroupKey: p.g.key, Ref: p.g.ref, GroupLabels: p.g.labels,
			NextFlushAt: p.next, CreatedAt: now, Fencing: token})
		if err != nil {
			return err
		}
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
