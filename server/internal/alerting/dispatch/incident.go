package dispatch

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Incident routing (#694, T16 §4.8.1, ADR-0080): an episode placed at a node grouping by incident
// joins its incident's group at the node's receiver reference. The incident comes from the
// grouper's stamps (or, after a recovery, the instance's mapping); the group key is decided once
// per incident and reference (incident_routes). An episode without an incident goes to its rule's
// fallback group, recorded so its incident can adopt it later. The ingest of an organisation with
// an incident node waits for the grouper, at most maxHold.

// maxHold bounds the ingest gate's wait for the grouper: L plus a query timeout (30 s).
const maxHold = incidents.Lateness + 30*time.Second

// The reasons of dash_alerting_incident_route_fallback_total.
const (
	fallbackNoIncident  = "no_incident"
	fallbackHoldExpired = "hold_expired"
)

// incidentGate is the ingest gate of one organisation's ingest (§4.1), the zero value when neither
// the routed version nor the pending cut's target has an incident node; g is the grouper's settled point (every
// transition event at or below it is folded). While the first unconsumed transition event above g
// is held, the ingest stops just before it (through): the events before it are folded transitions
// or events the grouper never folds (heartbeat, meta, flag), which need not wait. With the hold
// expired the events above g are ingested anyway (their episodes without an incident are placed as
// hold_expired).
type incidentGate struct {
	g        int64
	hold     bool
	through  int64
	expired  bool
	gapUntil *time.Time
}

// gate decides the organisation's ingest gate at now in the ingest transaction.
func (d *Dispatcher) gate(ctx context.Context, tx *store.OrgTx, org core.OrgID, routed int64, now time.Time) (incidentGate, error) {
	on := false
	for _, v := range []int64{routed, d.cutTarget(org)} {
		if v <= 0 || on {
			continue
		}
		c, err := policy.Load(ctx, tx, d.cache, org, v)
		if err != nil {
			return incidentGate{}, err
		}
		on = c.HasIncident()
	}
	if !on {
		d.endHold(org, now)
		return incidentGate{}, nil
	}
	st, err := tx.GrouperGate(ctx)
	if err != nil {
		return incidentGate{}, err
	}
	gt := incidentGate{g: settledPoint(st), gapUntil: st.GapUntil}
	first, visible, ok, err := tx.FirstVisibleAbove(ctx, gt.g)
	switch {
	case err != nil:
		return incidentGate{}, err
	case !ok:
		d.endHold(org, now)
	case !visible.Before(now.Add(-maxHold)):
		gt.hold, gt.through = true, first-1
		if _, held := d.holdFrom[org]; !held {
			d.holdFrom[org] = visible
		}
	default:
		gt.expired = true
		d.endHold(org, now)
	}
	return gt, nil
}

// settledPoint is G (§4.1): every transition event at or below it is folded by the grouper; 0
// before its first visit, its cursor, or just below its lowest held event.
func settledPoint(st store.GrouperGate) int64 {
	if !st.Found {
		return 0
	}
	if st.MinPending > 0 {
		return min(st.AfterID, st.MinPending-1)
	}
	return st.AfterID
}

// cutTarget is the pending cut's target version (0: none).
func (d *Dispatcher) cutTarget(org core.OrgID) int64 {
	if c := d.cuts[org]; c != nil {
		return c.p
	}
	return 0
}

// endHold records the end of the organisation's wait for the grouper, if it waited.
func (d *Dispatcher) endHold(org core.OrgID, now time.Time) {
	if from, ok := d.holdFrom[org]; ok {
		d.m.incHold.Observe(max(now.Sub(from), 0).Seconds())
		delete(d.holdFrom, org)
	}
}

// keyer gives an incident node's match of an episode its group key and group labels.
type keyer func(m policy.Match, e Episode) (string, map[string]string)

// placeholderKeyer keys every incident match by its reference only: the switch's first pass,
// which decides what is kept before any incident group is resolved.
func placeholderKeyer(m policy.Match, _ Episode) (string, map[string]string) {
	return "r1|" + m.Ref + "|@incident", map[string]string{}
}

// incidentPlacer resolves incident placements in one fenced ingest or switch transaction (§4.4).
// The first error is kept in err; the caller checks it after the fold.
type incidentPlacer struct {
	ctx      context.Context
	tx       *store.OrgTx
	m        *metrics
	now      time.Time
	fence    int64
	gapUntil *time.Time
	// expiredAbove: an episode opened by an event above it was ingested past an expired hold.
	expiredAbove int64
	err          error
	// left are the copies of the alert that is placed, if it ended unseen: what is open outside for it is used again.
	left []Copy
	// dry is a cut plan's placer (#635 A1-3): it writes nothing; the incident routes and rule
	// fallbacks it decides are kept in routes and planned, and read by its later placements.
	dry     bool
	routes  map[incRef]string
	planned []plannedFallback
}

// incRef is an incident's route at a receiver reference.
type incRef struct {
	inc uuid.UUID
	ref string
}

// plannedFallback is a rule fallback a dry placer decided.
type plannedFallback struct {
	store.RouteFallback
	ref string
}

// placed is an incident node's placement of an episode: its group key and labels, and its
// incident (nil: none, the rule's fallback group).
type placed struct {
	key      string
	labels   map[string]string
	incident *uuid.UUID
}

func (d *Dispatcher) newPlacer(ctx context.Context, tx *store.OrgTx, now time.Time, fence int64, gt incidentGate) *incidentPlacer {
	above := noLimit
	if gt.expired {
		above = gt.g
	}
	return &incidentPlacer{ctx: ctx, tx: tx, m: d.m, now: now, fence: fence, gapUntil: gt.gapUntil, expiredAbove: above}
}

// newPlanPlacer is a cut plan's dry placer (A1-3), reading in tx.
func (d *Dispatcher) newPlanPlacer(ctx context.Context, tx *store.OrgTx, now time.Time, gt incidentGate) *incidentPlacer {
	p := d.newPlacer(ctx, tx, now, 0, gt)
	p.dry, p.routes = true, map[incRef]string{}
	return p
}

// keyer is the placer's keyer for the episodes of rule (uid its rule's uid).
func (p *incidentPlacer) keyer(rule uuid.UUID, uid string) keyer {
	return func(m policy.Match, e Episode) (string, map[string]string) {
		pl, err := p.place(m.Ref, rule, uid, e)
		if err != nil && p.err == nil {
			p.err = err
		}
		return pl.key, pl.labels
	}
}

// place is the group of episode e of rule at an incident node of reference ref (§4.4): its
// incident's recorded group at ref, else the earliest fallback group of a member episode of that
// incident at ref, else the incident's own group, recorded once; without an incident, the rule's
// fallback group, recorded and counted. The group where the alert ended unseen (left) comes before the last two. A dry placer records nothing: it keeps its decisions for
// its later placements.
func (p *incidentPlacer) place(ref string, rule uuid.UUID, uid string, e Episode) (placed, error) {
	var hash [8]byte
	copy(hash[:], e.Key[16:])
	inc, ok, err := p.incidentOf(rule, hash, e.Start)
	if err != nil {
		return placed{}, err
	}
	was := ""
	for _, c := range p.left {
		if c.Ref == ref {
			if was, err = p.tx.GroupKeyOf(p.ctx, c.Group); err != nil {
				return placed{}, err
			}
			break
		}
	}
	if !ok {
		key := policy.RuleKey(ref, rule)
		if was != "" {
			key = was
		}
		fb := store.RouteFallback{Rule: rule, LabelsHash: hash, Start: e.Start, GroupKey: key}
		if p.dry {
			p.planned = append(p.planned, plannedFallback{RouteFallback: fb, ref: ref})
		} else {
			if err := p.tx.InsertRouteFallback(p.ctx, fb, ref, p.now); err != nil {
				return placed{}, err
			}
			reason := fallbackNoIncident
			if e.EventID > p.expiredAbove {
				reason = fallbackHoldExpired
			}
			p.m.incFallback.WithLabelValues(reason).Inc()
		}
		labels := map[string]string{"pulsus_rule_uid": uid}
		if was != "" {
			labels, err = p.labelsOf(key)
		}
		return placed{key: key, labels: labels}, err
	}
	k := incRef{inc, ref}
	key, found := p.routes[k]
	if !found {
		if key, found, err = p.tx.IncidentRoute(p.ctx, inc, ref); err != nil {
			return placed{}, err
		}
	}
	if !found && was != "" {
		key = was
	} else if !found {
		key = policy.IncidentKey(ref, inc)
		fbs, err := p.tx.MemberFallbacks(p.ctx, inc, ref)
		if err != nil {
			return placed{}, err
		}
		for _, pf := range p.planned {
			if pf.ref == ref {
				fbs = append(fbs, pf.RouteFallback)
			}
		}
		slices.SortStableFunc(fbs, func(a, b store.RouteFallback) int {
			if c := a.Start.Compare(b.Start); c != 0 {
				return c
			}
			if c := bytes.Compare(a.Rule[:], b.Rule[:]); c != 0 {
				return c
			}
			return bytes.Compare(a.LabelsHash[:], b.LabelsHash[:])
		})
		for _, fb := range fbs {
			if i, ok, err := p.incidentOf(fb.Rule, fb.LabelsHash, fb.Start); err != nil {
				return placed{}, err
			} else if ok && i == inc {
				key = fb.GroupKey
				break
			}
		}
	}
	if !found && !p.dry {
		if err := p.tx.InsertIncidentRoute(p.ctx, inc, ref, key, p.now, p.fence); err != nil {
			return placed{}, err
		}
		if key, found, err = p.tx.IncidentRoute(p.ctx, inc, ref); err != nil {
			return placed{}, err
		} else if !found {
			return placed{}, errIncidentRoute
		}
	}
	if p.dry {
		p.routes[k] = key
	}
	labels, err := p.labelsOf(key)
	return placed{key: key, labels: labels, incident: &inc}, err
}

// errIncidentRoute is an incident route that was recorded and not read back.
var errIncidentRoute = errors.New("dispatch: the incident route just recorded is not readable")

// labelsOf is a recorded key's group labels: {incident: INC-n} for an incident group,
// {pulsus_rule_uid: uid} for a rule fallback group, none when unreadable.
func (p *incidentPlacer) labelsOf(key string) (map[string]string, error) {
	if inc, ok := policy.ParseIncidentKey(key); ok {
		n, found, err := p.tx.IncidentNumber(p.ctx, inc)
		if err != nil || !found {
			return map[string]string{}, err
		}
		return map[string]string{"incident": incidentName(n)}, nil
	}
	if rule, ok := policy.ParseRuleKey(key); ok {
		heads, err := p.tx.RuleHeads(p.ctx, []uuid.UUID{rule})
		if err != nil {
			return nil, err
		}
		if h, ok := heads[rule]; ok {
			return map[string]string{"pulsus_rule_uid": h.UID}, nil
		}
	}
	return map[string]string{}, nil
}

// incidentName is an incident's number as shown: INC-n.
func incidentName(n int64) string { return "INC-" + strconv.FormatInt(n, 10) }

// incidentOf is the incident of the episode of (rule, hash) starting at start (§4.3): the newest
// stamp at or before its start when it is at or after gap_until (none for a Leave). Without such a
// stamp (a recovery's gap, or a transition a previous release folded unstamped), only a membership
// valid for this episode decides (#694 review r2): the one incident whose membership of the alert
// covers the start (joined at or before it, not left before it). None, or more than one (a
// recovery re-entered the alert at its episode's start), is no incident: the rule's fallback.
func (p *incidentPlacer) incidentOf(rule uuid.UUID, hash [8]byte, start time.Time) (uuid.UUID, bool, error) {
	rows, err := p.tx.IncidentsAt(p.ctx, []store.EpisodeStart{{Rule: rule, LabelsHash: hash, Start: start}})
	if err != nil {
		return uuid.UUID{}, false, err
	}
	a := rows[0]
	if a.Stamped && (p.gapUntil == nil || !a.StampAt.Before(*p.gapUntil)) {
		return a.Incident, enters(a.ToState), nil
	}
	if a.Member != nil {
		return *a.Member, true, nil
	}
	return uuid.UUID{}, false, nil
}

// enters reports whether a stamped state is an Enter (firing, or pending at SEV1 or SEV2: a
// stamped pending row was one).
func enters(state string) bool { return state == stateFiring || state == "pending" }

// payloadIncident is a routed notification's incident (§3.5, fail closed): set only when the
// group's key is an incident key, the incident is the organisation's (read in its org-bound
// transaction), and every alert of the payload is an episode of the group.
func payloadIncident(ctx context.Context, tx *store.OrgTx, groupKey string, rows []store.EpisodeRow, n notify.Notification) (*notify.IncidentRef, error) {
	inc, ok := policy.ParseIncidentKey(groupKey)
	if !ok {
		return nil, nil
	}
	num, found, err := tx.IncidentNumber(ctx, inc)
	if err != nil || !found {
		return nil, err
	}
	keys := make(map[string]bool, len(rows))
	for _, r := range rows {
		keys[hex.EncodeToString(r.Key[:])] = true
	}
	for _, a := range n.Alerts {
		if !keys[a.Key] {
			return nil, nil
		}
	}
	return &notify.IncidentRef{ID: incidentName(num)}, nil
}

// resolve keys the added copies of incident groups (placed by placeholderKeyer) by their
// incidents: each such copy moves to its incident's group (or its rule's fallback group).
func (p *incidentPlacer) resolve(add []Copy, groups map[[32]byte]groupPlacement, rule uuid.UUID, uid string,
	e Episode) ([]Copy, map[[32]byte]groupPlacement, error) {
	out := make(map[[32]byte]groupPlacement, len(groups))
	for h, g := range groups {
		if !g.incident {
			out[h] = g
		}
	}
	for i, a := range add {
		g := groups[a.Group]
		if !g.incident {
			continue
		}
		pl, err := p.place(g.ref, rule, uid, e)
		if err != nil {
			return nil, nil, err
		}
		b, err := json.Marshal(pl.labels)
		if err != nil { // a map of strings always marshals
			b = []byte("{}")
		}
		g.key, g.labels, g.incidentID, g.fallback = pl.key, b, pl.incident, pl.incident == nil
		key := pl.key
		add[i].Group = policy.GroupHash(key)
		out[add[i].Group] = g
	}
	return add, out, nil
}
