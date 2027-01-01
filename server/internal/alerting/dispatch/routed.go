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

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The flush of a group in a routed organisation (#575 §4.3, ADR-0077): a routed group, or a
// legacy group retained at the switch, decided per rule under the routed version.

// routedTiming is a group's timings (N4, R3-1): the shortest interval, repeat and wait over every
// route in every present copy's route ids; a copy without route ids (legacy) or a route the
// version no longer has counts as the root.
func routedTiming(comp *policy.Compiled, rows []store.EpisodeRow) policy.Timing {
	root := comp.Root().Timing
	var t policy.Timing
	seen := false
	merge := func(x policy.Timing) {
		if !seen {
			t, seen = x, true
			return
		}
		t.GroupWait, t.GroupInterval, t.RepeatInterval = min(t.GroupWait, x.GroupWait), min(t.GroupInterval, x.GroupInterval),
			min(t.RepeatInterval, x.RepeatInterval)
	}
	for _, r := range rows {
		if len(r.RouteIDs) == 0 {
			merge(root)
			continue
		}
		for _, id := range r.RouteIDs {
			if n, ok := comp.Node(id); ok {
				merge(n.Timing)
			} else {
				merge(root)
			}
		}
	}
	if !seen {
		return root
	}
	return t
}

// catchUp is the deadline a routed group decides at (R4-3, R5-1): the latest next + k·interval at
// or before now and, while a cut is pending, before B; next itself when it is the only one.
func catchUp(next, now time.Time, gi time.Duration, c *cut) time.Time {
	if gi <= 0 || now.Before(next) {
		return next
	}
	k := int64(now.Sub(next) / gi)
	if c != nil {
		if kb := int64((c.b.Sub(next) - 1) / gi); kb < k {
			k = max(kb, 0)
		}
	}
	return pgTime(next.Add(time.Duration(k) * gi))
}

// allHeld reports whether the group has copies and every rule with a copy is held. A group without
// copies (its members withdrawn) is never held: it goes to cleanup, whatever rules its latest row
// names (#575 review r3).
func allHeld(present, held map[uuid.UUID]bool) bool {
	if len(present) == 0 {
		return false
	}
	for r := range present {
		if !held[r] {
			return false
		}
	}
	return true
}

func sortedUUIDs(m map[uuid.UUID]bool) []uuid.UUID {
	out := make([]uuid.UUID, 0, len(m))
	for id := range m {
		out = append(out, id)
	}
	slices.SortFunc(out, func(a, b uuid.UUID) int { return slices.Compare(a[:], b[:]) })
	return out
}

// flushRouted decides a group of a routed organisation at W* (§4.3), in the caller's transaction
// with the group locked and due:
//  1. W* is the latest due deadline (catch-up, decided once); the contributing rules are those of
//     the group's copies and of the latest row's members.
//  2. Held are the contributing rules whose pause spans hold W*; all held: no decision, the next
//     deadline is W* + interval and the cutoff is cleared.
//  3. The cutoff: the organisation's newest pending event (a legacy group: its rule's), at most E_B
//     while a cut is pending, stored with the held rules and re-taken when they differ; while an
//     event up to it is pending the deadline is deferred.
//  4. One RoutedSnapshot; the snapshot's paused rules are held too; a deleted rule's open
//     episodes end at max(start, deleted_at) (a rule gone at W*) and stay eligible.
//  5. The recorded receiver's lineage is retired when the contact point or its revision changed
//     (@default: the route revision; an explicit uid: its receiver revision). An owner-of-origin
//     group (#703, ownerReceiver) resolves its receiver first and compares the receiver pair; the
//     retired lineage is also superseded, which the send gate refuses. It waits while a told alert runs
//     muted and nothing else is active (retire).
//  6. to 9. WindowRouted and DecideRouted with the shortest repeat, over the inhibitions at W* and the silences now
//     (quietAt); a sending row records each member's rule revision; the marks and the next look; cleanup; decided.
func (d *Dispatcher) flushRouted(ctx context.Context, tx *store.OrgTx, org core.OrgID, g store.NotifyGroupRow, now time.Time, fence core.Fence,
	c *cut, enabled time.Time, routed int64, out *flushed) error {
	ref := policy.DefaultRef
	if g.ReceiverRef != nil {
		ref = *g.ReceiverRef
	}
	base, owner := policy.SplitRef(ref)
	if owner {
		d.ownerOrgs[org] = true
		if _, ok := d.views[org]; !ok {
			return errNeedOwnerView // read outside the transaction, then decided again
		}
	}
	comp, err := policy.Load(ctx, tx, d.cache, org, routed)
	if err != nil {
		return err
	}
	d.ownerOrgs[org] = owner || comp.HasOwner()
	rows, err := tx.GroupEpisodes(ctx, g.Hash)
	if err != nil {
		return err
	}
	eps := make([]Episode, 0, len(rows))
	routesOf := map[[33]byte][]string{}
	for _, r := range rows {
		e, err := episodeFromRow(r)
		if err != nil {
			return err
		}
		eps = append(eps, e)
		routesOf[e.Bytes()] = r.RouteIDs
	}
	tm := routedTiming(comp, rows)
	w := catchUp(g.NextFlushAt, now, tm.GroupInterval, c)
	if g.Cutoff != nil && g.CutoffDeadline != nil {
		if d := g.CutoffDeadline.UTC(); !d.After(now) && (c == nil || d.Before(c.b)) {
			// A deadline deferred for its cutoff is decided first, by this leader or the next: the
			// catch-up never skips past it while its cutoff is pending (#575 review r3).
			w = d
		} else {
			// Not due here, or at or past this cut's B (another leader's clock): the stale cutoff
			// and its deadline are dropped and the bounded deadline's cutoff is taken afresh.
			g.Cutoff, g.CutoffHolds, g.CutoffDeadline = nil, nil, nil
		}
	}
	out.lag = now.Sub(w)
	contributing := map[uuid.UUID]bool{}
	present := map[uuid.UUID]bool{} // the rules of the group's copies
	for _, e := range eps {
		contributing[ruleOf(e.Key)] = true
		present[ruleOf(e.Key)] = true
	}
	if g.Receiver != nil {
		if l, ok, err := tx.OpenLineage(ctx, *g.Receiver, g.Hash); err != nil {
			return err
		} else if ok {
			row, found, err := tx.LastNflog(ctx, l.ID)
			if err != nil {
				return err
			}
			if found {
				ms, err := parseSent(row.Firing)
				if err != nil {
					return err
				}
				cs, err := parseSent(carriedOf(row))
				if err != nil {
					return err
				}
				for _, m := range append(ms, cs...) {
					contributing[ruleOf(m.Key)] = true
				}
			}
		}
	}
	rules := sortedUUIDs(contributing)
	hold := func() error {
		g.NextFlushAt, g.Cutoff, g.CutoffHolds = nextRegular(&g, w, tm.GroupInterval), nil, nil
		d.holdLook(&g)
		out.again = dueAgain(g.NextFlushAt, now, c)
		return tx.UpdateNotifyGroup(ctx, g)
	}
	spans, err := tx.RulePauseHolds(ctx, rules, w)
	if err != nil {
		return err
	}
	held := map[uuid.UUID]bool{}
	for _, r := range rules {
		if store.PauseHold(spans[r]).Holds(w) {
			held[r] = true
		}
	}
	if allHeld(present, held) {
		return hold()
	}
	heldList := sortedUUIDs(held)
	if g.Cutoff != nil && !slices.Equal(g.CutoffHolds, heldList) {
		g.Cutoff = nil // the held rules changed: re-take the cutoff
	}
	// With inhibition every group, a legacy one too, takes the organisation-wide cutoff: every
	// source event up to W is folded before W is decided (#635 §4.2 step 1).
	orgWide := g.Rule == uuid.Nil || comp.HasInhibit()
	if g.Cutoff == nil {
		var max *int64
		if orgWide {
			max, err = tx.OrgMaxPending(ctx)
		} else {
			max, err = tx.RuleMaxPending(ctx, g.Rule)
		}
		if err != nil {
			return err
		}
		if max != nil && c != nil && *max > c.eb {
			eb := c.eb
			max = &eb
		}
		if max != nil {
			g.Cutoff, g.CutoffHolds, g.CutoffDeadline = max, heldList, &w
			if err := tx.UpdateNotifyGroup(ctx, g); err != nil {
				return err
			}
		}
	}
	if g.Cutoff != nil {
		var pending bool
		if orgWide {
			pending, err = tx.OrgPendingThrough(ctx, *g.Cutoff)
		} else {
			pending, err = tx.RulePendingThrough(ctx, g.Rule, *g.Cutoff)
		}
		if err != nil {
			return err
		}
		if pending {
			out.deferred = true
			return nil
		}
	}
	if err := d.hooks.call(ctx, hookFlushBeforeSnapshot, g.GroupKey); err != nil {
		return err
	}
	var own ownerPick
	var snap store.RoutedSnapshot
	if owner {
		own, snap, err = d.ownerReceiver(ctx, tx, org, g, base, eps, w, rules)
	} else {
		snap, err = tx.RoutedSnapshot(ctx, ref, rules)
	}
	if err != nil {
		return err
	}
	for _, r := range rules {
		if rs, ok := snap.Rules[r]; ok && rs.DeletedAt == nil && rs.Paused {
			held[r] = true
		}
	}
	if allHeld(present, held) {
		return hold()
	}
	out.ownerSource = own.source
	// A deleted (or gone) rule's open episodes end at max(start, deleted_at) (W* when gone).
	var ended []store.EpisodeRow
	var ran []store.EpisodeRow // those of them that were open
	for i := range eps {
		rs, ok := snap.Rules[ruleOf(eps[i].Key)]
		if ok && rs.DeletedAt == nil {
			continue
		}
		at := w
		if ok {
			at = rs.DeletedAt.UTC()
		}
		runs := eps[i].End == nil
		if !endDeleted(&eps[i], at) {
			continue
		}
		r, err := episodeRow(g.Hash, ruleOf(eps[i].Key), eps[i])
		if err != nil {
			return err
		}
		r.RouteIDs = routesOf[eps[i].Bytes()]
		ended = append(ended, r)
		if runs {
			ran = append(ran, r)
		}
	}
	if err := tx.UpsertEpisodes(ctx, ended); err != nil {
		return err
	}
	if err := closeSources(ctx, tx, ran); err != nil {
		return err
	}
	rt, err := decodeRoute(store.RouteSnapshot{Found: snap.Found, Receiver: snap.Receiver, Name: snap.Name, Delivery: snap.Delivery,
		Integrations: snap.Integrations})
	if err != nil {
		return err
	}
	states := map[uuid.UUID]RuleState{}
	for _, r := range rules {
		if rs, ok := snap.Rules[r]; ok {
			states[r] = RuleState{Revision: rs.NotifyRevision, Notify: rs.Notify, Held: held[r]}
		}
	}
	h := payloadHead{groupKey: g.GroupKey, routeID: routeID, routePath: []string{routeID}, groupLabels: map[string]string{}, eps: eps}
	fp := routedFingerprint
	if g.ReceiverRef == nil { // a legacy group keeps its payload's group fields and fingerprints
		h.groupLabels = map[string]string{"alertname": snap.Rules[g.Rule].Title}
		fp = legacyFingerprint
	} else if len(g.GroupLabels) > 0 {
		if err := json.Unmarshal(g.GroupLabels, &h.groupLabels); err != nil {
			return fmt.Errorf("dispatch: group labels: %w", err)
		}
	}
	for _, r := range rows {
		if len(r.RouteIDs) > 0 {
			if n, ok := comp.Node(r.RouteIDs[0]); ok {
				h.routeID, h.routePath = n.ID, n.Path
			}
			break
		}
	}
	f := &flusher{c: ctx, d: d, tx: tx, org: org, g: &g, w: w, now: now, fence: fence, out: out, cut: c, gi: tm.GroupInterval,
		looked: g.LookAt != nil, routeID: h.routeID, rev: func(e Episode) int64 { return states[ruleOf(e.Key)].Revision },
		wait: func(future []Episode) time.Duration {
			var fr []store.EpisodeRow
			for _, e := range future {
				fr = append(fr, store.EpisodeRow{RouteIDs: routesOf[e.Bytes()]})
			}
			return routedTiming(comp, fr).GroupWait
		}, owner: owner}

	explicit := ref != policy.DefaultRef
	cur, rec := snap.RouteRevision, g.RouteRevision
	if explicit {
		cur, rec = snap.ReceiverRevision, g.ReceiverRevision
	}
	legacyRev := int64(0)
	if g.NotifyRevision != nil {
		legacyRev = *g.NotifyRevision
	}
	// The recorded receiver's lineage, and the current one's, are locked before the rules' rows.
	var old store.Lineage
	changed := false
	if g.Receiver != nil {
		l, ok, err := tx.OpenLineage(ctx, *g.Receiver, g.Hash)
		if err != nil {
			return err
		}
		old, changed = l, ok && (!snap.Found || snap.Receiver != *g.Receiver || rec == nil || *rec != cur)
	}
	if snap.Found && (g.Receiver == nil || *g.Receiver != snap.Receiver) {
		if _, _, err := tx.OpenLineage(ctx, snap.Receiver, g.Hash); err != nil {
			return err
		}
	}
	// The deadline's inhibition (#635 §4.2 step 1a), after the group's and the lineages' locks:
	// the sources in effect at W, their rules' rows held FOR SHARE.
	var in *inhibitor
	if comp.HasInhibit() {
		var targets []Episode
		for _, e := range eps {
			if e.activeAt(w) {
				targets = append(targets, e)
			}
		}
		if in, err = d.inhibitorAt(ctx, tx, comp, targets, w); err != nil {
			return err
		}
	}
	// Then who else may not be told (ADR-0098): the silences, read under their lock on the database's clock, not at W.
	if f.q, err = d.quietAt(ctx, tx, org, in, snap.Rules, w, true); err != nil {
		return err
	}
	f.marksOf(eps)
	window := func(last Last) (RoutedWindow, error) {
		if err := f.q.find(ctx, tx, g.Hash, f.here, latestMembers(last), f.heldBack, d.testNow()); err != nil {
			return RoutedWindow{}, err
		}
		return WindowRouted(eps, last, w, states, legacyRev, f.q.carries, f.q.runs), nil
	}
	prevInhibited := map[[33]byte]string{}
	for _, r := range rows {
		if r.InhibitedBy != "" {
			e := Episode{Member: Member{Key: r.Key, State: r.State, Start: r.Start.UTC()}}
			prevInhibited[e.Bytes()] = r.InhibitedBy
		}
	}
	// eligible are the latest members still to be resolved or kept without a new row: of a rule that still
	// notifies at the revision the member was sent with (a held member qualifies too). A disabled or
	// revision-stale identity never keeps a group alive.
	eligible := func(last Last) []Member {
		var out []Member
		for _, m := range latestMembers(last) {
			rs, ok := states[ruleOf(m.Key)]
			n, has := last.Revs[m.Bytes()]
			if !has {
				n = legacyRev
			}
			if !ok || (rs.Notify && n == rs.Revision) {
				out = append(out, m)
			}
		}
		return out
	}

	// Retire the recorded receiver's lineage when the contact point or its revision changed. An
	// owner group compares the receiver pair (contact point, receiver revision) whatever its
	// reference, and its retired lineage is superseded in this transaction (§4.8.2). A retirement
	// resolves the incident, so while nothing is active it waits as long as a told alert runs muted: nobody
	// would hear of that alert. A contact point that was only edited goes on with the lineage meanwhile, so that all of it hears
	// the ends. With something active it takes the muted members over as carried, so its new incident lasts until they end
	// too, and those that ended, to tell their end.
	last := Last{}
	keep := false
	if changed {
		prior, err := f.last(old)
		if err != nil {
			return err
		}
		win, err := window(prior)
		if err != nil {
			return err
		}
		same := snap.Found && snap.Receiver == *g.Receiver
		switch retire(win, same) {
		case goOn:
			keep = true
		case retireWait:
			if err := f.markInhibited(in, eps, prevInhibited, *g.Receiver, h.routePath); err != nil {
				return err
			}
			if err := f.mark(eps, win, states, *g.Receiver, h.routePath); err != nil {
				return err
			}
			if err := f.lookNext(eps, win, states, false); err != nil {
				return err
			}
			g.Decided = true
			return f.cleanup(eps, &old, eligible(prior), win, enabled)
		default:
			if err := f.reset(old, *g.Receiver, retiredAs(win, same)); err != nil {
				return err
			}
			if owner {
				if err := tx.SupersedeLineage(ctx, old.ID, w); err != nil {
					return err
				}
			}
			if same {
				last = takenOver(win, prior)
			}
		}
	}
	if !keep {
		g.Receiver = nil
		if snap.Found {
			g.Receiver = &snap.Receiver
		}
		if explicit {
			g.ReceiverRevision = &cur
		} else {
			g.RouteRevision = &cur
		}
	}
	if owner {
		g.EffectiveRef = nil
		if snap.Found {
			uid := snap.UID
			g.EffectiveRef = &uid
		}
	}
	cp := uuid.Nil
	if snap.Found {
		cp = snap.Receiver
	}
	if err := f.markInhibited(in, eps, prevInhibited, cp, h.routePath); err != nil {
		return err
	}
	var open *store.Lineage
	var latest []Member
	var win RoutedWindow
	sent := false
	if snap.Found {
		l, ok, err := tx.OpenLineage(ctx, snap.Receiver, g.Hash)
		if err != nil {
			return err
		}
		if ok {
			open = &l
			if last, err = f.last(l); err != nil {
				return err
			}
		}
		latest = eligible(last)
		if win, err = window(last); err != nil {
			return err
		}
		if err := f.mark(eps, win, states, cp, h.routePath); err != nil {
			return err
		}
		dec := DecideRouted(last, win, w, tm.RepeatInterval, rt.sendResolved)
		if dec.Send {
			if len(rt.integ) > 0 || dec.Reason == "all_resolved" {
				if err := f.tellAgain(win.Active); err != nil {
					return err
				}
				firing := append(slices.Clone(win.Active), win.Held...)
				infoOf := func(e Episode) ruleInfo {
					r := ruleOf(e.Key)
					rs := snap.Rules[r]
					return ruleInfo{ID: r, UID: rs.UID, Title: rs.Title, Severity: rs.Severity, Annotations: rs.Annotations}
				}
				n := buildPayload(h, dec, firing, win.Resolved, rt.sendResolved, d.o.PublicURL, infoOf, fp)
				// An incident group's notification names its incident (#694 §3.5), fail closed.
				if n.Incident, err = payloadIncident(ctx, tx, g.GroupKey, rows, n); err != nil {
					return err
				}
				// The worker pause-checks only the rules of the eligible alerts the payload carries
				// (after the sendResolved filter): a held member (H) listed as firing, or a resolved
				// member left out, does not hold back the others' notification.
				check := []uuid.UUID{}
				included := slices.Clone(win.Active) // the eligible alerts the payload carries
				if rt.sendResolved {
					included = append(included, win.Resolved...)
				}
				for _, e := range included {
					if r := ruleOf(e.Key); !slices.Contains(check, r) {
						check = append(check, r)
					}
				}
				n.PauseCheckRules = &check
				n.Carried = carriedRefs(win.Carried)
				// The held members follow the eligible firing ones: their rule moves to heldRuleId, so
				// a worker of an earlier release (which checks ruleId) does not hold the job back.
				for i := len(win.Active); i < len(firing) && i < len(n.Alerts); i++ {
					r := n.Alerts[i].RuleID
					n.Alerts[i].HeldRuleID, n.Alerts[i].RuleID = &r, uuid.UUID{}
				}
				l, err := f.sendRouted(open, rt, dec, firing, win.Resolved, win.Carried, n, !f.retired && tellsAfterMute(last, win))
				if err != nil {
					return err
				}
				sent = true
				open, latest = l, append(membersOf(firing), membersOf(win.Carried)...)
				if owner && g.RoutingEntityKey == nil && dec.Reason == "first" {
					// The first page fixes the entity (T16-042: later origins and merges move nothing).
					e := own.entity
					g.RoutingEntityKey = &e
				}
			} else {
				out.skipped = "no_integration"
			}
		}
	} else {
		if win, err = window(Last{}); err != nil {
			return err
		}
		if err := f.mark(eps, win, states, cp, h.routePath); err != nil {
			return err
		}
		if len(win.Active) > 0 {
			out.skipped = "no_receiver"
		}
	}
	if err := f.lookNext(eps, win, states, sent); err != nil {
		return err
	}
	g.Decided = true
	return f.cleanup(eps, open, latest, win, enabled)
}

// last is the lineage's latest row as a decision reads it (Found false without one).
func (f *flusher) last(l store.Lineage) (Last, error) {
	row, found, err := f.tx.LastNflog(f.ctx(), l.ID)
	if err != nil || !found {
		return Last{}, err
	}
	ms, revs, err := parseSentRevs(row.Firing)
	if err != nil {
		return Last{}, err
	}
	cs, crevs, err := parseSentRevs(carriedOf(row))
	if err != nil {
		return Last{}, err
	}
	maps.Copy(revs, crevs)
	return Last{Found: true, Seq: row.Seq, Firing: ms, SentAt: row.SentAt, Revs: revs, Carried: cs}, nil
}

// errNeedOwnerView rolls back an owner group's deadline whose organisation has no ownership view
// for this pass yet: it is read outside the transaction, then the deadline is decided again.
var errNeedOwnerView = errors.New("dispatch: the ownership view is read before the deadline")

// ownerPick is an owner group's receiver choice at a deadline: its source (the metric's label) and
// the entity a first page fixes ("" none).
type ownerPick struct {
	source, entity string
}

// ownerReceiver resolves an owner group's receiver at W (§4.8.2) and returns its RoutedSnapshot.
// The entities are the one fixed at the first page, or before it the incident's origin entity and
// the alert entity. Without a view the recorded contact point is kept (else base); with one, the
// first entity whose owner's contact point is live pages it, else base. At most three snapshots.
func (d *Dispatcher) ownerReceiver(ctx context.Context, tx *store.OrgTx, org core.OrgID, g store.NotifyGroupRow, base string, eps []Episode,
	w time.Time, rules []uuid.UUID) (ownerPick, store.RoutedSnapshot, error) {
	var entities []string
	frozen := g.RoutingEntityKey != nil
	origin := ""
	if frozen {
		entities = []string{*g.RoutingEntityKey}
	} else {
		if inc, ok := policy.ParseIncidentKey(g.GroupKey); ok {
			var err error
			if origin, err = tx.IncidentOriginEntity(ctx, inc); err != nil {
				return ownerPick{}, store.RoutedSnapshot{}, err
			}
		}
		entities = []string{origin, alertEntityOf(eps, w)}
	}
	fallback := ownerPick{source: sourceRoute}
	for _, e := range entities {
		if e != "" {
			fallback.entity = e
			break
		}
	}
	pv := d.views[org]
	if !pv.ok {
		if g.EffectiveRef != nil {
			snap, err := tx.RoutedSnapshot(ctx, *g.EffectiveRef, rules)
			if err != nil || snap.Found {
				return ownerPick{source: sourceKept, entity: fallback.entity}, snap, err
			}
		}
		snap, err := tx.RoutedSnapshot(ctx, base, rules)
		return fallback, snap, err
	}
	rest := entities
	for {
		uid, _, ent, ok := resolveOwner(pv.v, rest)
		if !ok {
			break
		}
		snap, err := tx.RoutedSnapshot(ctx, uid, rules)
		if err != nil {
			return ownerPick{}, store.RoutedSnapshot{}, err
		}
		if snap.Found {
			src := sourceAlert
			switch {
			case frozen:
				src = sourceFrozen
			case ent == origin:
				src = sourceOrigin
			}
			return ownerPick{source: src, entity: ent}, snap, nil
		}
		rest = rest[slices.Index(rest, ent)+1:] // the owner's contact point is not live: the next entity
	}
	snap, err := tx.RoutedSnapshot(ctx, base, rules)
	return fallback, snap, err
}

// pgTime is t at the precision Postgres stores (microseconds, UTC). Every Go-side instant compared
// with a stored timestamp (now, B, deadlines) goes through it, so an instant falls on the same side
// of a boundary in Go as in SQL (#575 review r10).
func pgTime(t time.Time) time.Time { return t.UTC().Truncate(time.Microsecond) }

// carriedOf is a latest row's carried members ([] before #635).
func carriedOf(row store.LastNflog) []byte {
	if len(row.Carried) == 0 {
		return []byte("[]")
	}
	return row.Carried
}
