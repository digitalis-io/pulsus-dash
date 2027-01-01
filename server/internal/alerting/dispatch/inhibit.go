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

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Inhibition in the dispatcher (#635 §4.1, §4.2): the routed ingest versions every episode's
// instance labels and state in inhibit_sources, in its fenced transaction; a routed deadline W of a
// version with inhibition rules reads the versions in effect at W, with the rule heads in effect at
// W, and mutes the targets they inhibit.

// mver is one source version in a batch's model: existing is a stored open version.
type mver struct {
	start, from time.Time
	to          *time.Time
	rule        uuid.UUID
	state       string
	labels      []byte
	existing    bool
	dirty       bool // an existing version restated in place
	deleted     bool // zero-length: never written, or deleted
}

// sourceModel is one ingest batch's source versions per alert key: the stored open versions, then
// the batch's changes in event order, written once (sourceWrites).
type sourceModel struct {
	vers map[[24]byte][]*mver
}

func newSourceModel(open []store.SourceVersion) *sourceModel {
	m := &sourceModel{vers: map[[24]byte][]*mver{}}
	for _, v := range open {
		m.vers[v.Key] = append(m.vers[v.Key], &mver{start: v.Start, from: v.From, rule: v.Rule, state: v.State, labels: v.Labels, existing: true})
	}
	return m
}

// openOf is the key's open version of the episode starting at start.
func (m *sourceModel) openOf(key [24]byte, start time.Time) *mver {
	for _, v := range m.vers[key] {
		if v.to == nil && !v.deleted && v.start.Equal(start) {
			return v
		}
	}
	return nil
}

func labelsJSON(l map[string]string) []byte {
	if l == nil {
		l = map[string]string{}
	}
	b, err := json.Marshal(l)
	if err != nil { // a map of strings always marshals
		return []byte("{}")
	}
	return b
}

// close ends the episode's open version at at; a version that would be zero-length is dropped.
func (m *sourceModel) close(key [24]byte, start, at time.Time) {
	v := m.openOf(key, start)
	if v == nil {
		return
	}
	if !at.After(v.from) {
		v.deleted = true
		return
	}
	end := at
	v.to = &end
}

// open adds the version [from, ∞) of the episode e (§4.1 "Open at t").
func (m *sourceModel) open(key [24]byte, rule uuid.UUID, e Episode, from time.Time) {
	m.vers[key] = append(m.vers[key], &mver{start: e.Start, from: from, rule: rule, state: e.State, labels: labelsJSON(e.Labels)})
}

// apply records one folded event (§4.1): before and after are the key's episodes around it.
func (m *sourceModel) apply(ev Event, before, after []Episode) {
	if n := len(before); n > 0 && before[n-1].End == nil &&
		!slices.ContainsFunc(after, func(e Episode) bool { return e.Start.Equal(before[n-1].Start) }) {
		// It ended without a message, and was taken out (Fold).
		m.close(ev.Key, before[n-1].Start, ev.At)
		before = before[:n-1]
	}
	nb, na := len(before), len(after)
	if na == 0 {
		return
	}
	aLast := after[na-1]
	var bLast *Episode
	if nb > 0 {
		bLast = &before[nb-1]
	}
	rule := ruleOf(ev.Key)
	switch {
	case bLast == nil || !bLast.Start.Equal(aLast.Start):
		// A new episode: the previous one ended (a state change) and this one opens.
		if bLast != nil && bLast.End == nil && na >= 2 && after[na-2].End != nil {
			m.close(ev.Key, bLast.Start, *after[na-2].End)
		}
		if aLast.End == nil {
			m.open(ev.Key, rule, aLast, aLast.Start)
		}
	case bLast.End == nil && aLast.End != nil:
		m.close(ev.Key, aLast.Start, *aLast.End)
	case bLast.End != nil && aLast.End == nil:
		// A zero-length ended episode replaced at its tick (Fold): open again.
		m.open(ev.Key, rule, aLast, aLast.Start)
	case aLast.End == nil && (bLast.State != aLast.State || !maps.Equal(bLast.Labels, aLast.Labels)):
		v := m.openOf(ev.Key, aLast.Start)
		if v == nil {
			m.open(ev.Key, rule, aLast, aLast.Start)
			return
		}
		if !ev.At.After(v.from) {
			// The same tick as the version's start: restated in place.
			v.state, v.labels, v.dirty = aLast.State, labelsJSON(aLast.Labels), true
			return
		}
		m.close(ev.Key, aLast.Start, ev.At)
		m.open(ev.Key, rule, aLast, ev.At)
	}
}

// writes are the batch's source writes.
func (m *sourceModel) writes() store.SourceWrites {
	var w store.SourceWrites
	for key, vs := range m.vers {
		for _, v := range vs {
			switch {
			case v.existing && v.deleted:
				w.Close = append(w.Close, store.SourceClose{Key: key, Start: v.start, At: v.from})
			case v.existing:
				if v.dirty {
					w.Update = append(w.Update, store.SourceVersion{Key: key, Start: v.start, From: v.from, State: v.state, Labels: v.labels})
				}
				if v.to != nil {
					w.Close = append(w.Close, store.SourceClose{Key: key, Start: v.start, At: *v.to})
				}
			case !v.deleted:
				w.Open = append(w.Open, store.SourceVersion{Key: key, Start: v.start, From: v.from, To: v.to, Rule: v.rule, State: v.state,
					Labels: v.labels})
			}
		}
	}
	return w
}

// closeSources ends the source versions of episodes ended outside an ingest (a deleted rule's,
// §4.1 "End at e").
func closeSources(ctx context.Context, tx *store.OrgTx, ended []store.EpisodeRow) error {
	var w store.SourceWrites
	seen := map[[24]byte]map[int64]bool{}
	for _, r := range ended {
		if r.End == nil {
			continue
		}
		if seen[r.Key] == nil {
			seen[r.Key] = map[int64]bool{}
		}
		if seen[r.Key][r.Start.UnixNano()] {
			continue
		}
		seen[r.Key][r.Start.UnixNano()] = true
		w.Close = append(w.Close, store.SourceClose{Key: r.Key, Start: r.Start, At: *r.End})
	}
	if len(w.Close) == 0 {
		return nil
	}
	return tx.WriteInhibitSources(ctx, w)
}

// inhibitor is a deadline's inhibition: the version's rules over the sources in effect at W.
type inhibitor struct {
	comp  *policy.Compiled
	set   *policy.SourceSet
	heads map[uuid.UUID]store.RoutingRuleHead
	memo  map[[33]byte]*policy.Inhibition
	// running are the episodes in effect at W by alert, in whatever group.
	running map[[24]byte]Episode
}

// inhibitorAt reads the sources in effect at w and the rule heads in effect at w (§4.1, §4.2 step
// 1a): the versions first, then the rows of their rules and the targets' FOR SHARE in uid order,
// then the deletions and versions. A source of a rule deleted at w is not one.
func (d *Dispatcher) inhibitorAt(ctx context.Context, tx *store.OrgTx, comp *policy.Compiled, targets []Episode, w time.Time) (*inhibitor, error) {
	vers, err := tx.SourcesAt(ctx, w)
	if err != nil {
		return nil, err
	}
	ruleSet := map[uuid.UUID]bool{}
	for _, v := range vers {
		ruleSet[v.Rule] = true
	}
	for _, e := range targets {
		ruleSet[ruleOf(e.Key)] = true
	}
	rules := sortedUUIDs(ruleSet)
	if err := tx.LockRulesShare(ctx, rules); err != nil {
		return nil, err
	}
	if err := d.hooks.call(ctx, hookInhibitLocked, ""); err != nil {
		return nil, err
	}
	gone, err := tx.RulesIneligibleAt(ctx, rules, w)
	if err != nil {
		return nil, err
	}
	heads, err := tx.RuleHeadsAt(ctx, rules, w)
	if err != nil {
		return nil, err
	}
	src := make([]policy.Source, 0, len(vers))
	running := make(map[[24]byte]Episode, len(vers))
	for _, v := range vers {
		h, ok := heads[v.Rule]
		if !ok || gone[v.Rule] {
			continue
		}
		var labels map[string]string
		if err := json.Unmarshal(v.Labels, &labels); err != nil {
			return nil, fmt.Errorf("dispatch: source labels: %w", err)
		}
		e := Episode{Member: Member{Key: v.Key, State: v.State, Start: v.Start}, Labels: labels}
		running[v.Key] = e
		src = append(src, policy.Source{Key: v.Key, Rule: v.Rule, Labels: alertLabels(infoOf(v.Rule, h), e)})
	}
	return &inhibitor{comp: comp, set: comp.Sources(src), heads: heads, memo: map[[33]byte]*policy.Inhibition{}, running: running}, nil
}

// runs is the alert's episode running at W, in whatever group; none of a rule deleted at W.
func (in *inhibitor) runs(key [24]byte) (Episode, bool) {
	if in == nil {
		return Episode{}, false
	}
	e, ok := in.running[key]
	return e, ok
}

// of is the target episode's inhibition at W (nil: not inhibited), its labels those of its rule's
// head in effect at W.
func (in *inhibitor) of(e Episode) *policy.Inhibition {
	if in == nil {
		return nil
	}
	if x, ok := in.memo[e.Bytes()]; ok {
		return x
	}
	r := ruleOf(e.Key)
	x := in.comp.Inhibits(alertLabels(infoOf(r, in.heads[r]), e), in.set)
	in.memo[e.Bytes()] = x
	return x
}

// inhibitedBy is a decision row's reason: the rule's name, else its id.
func inhibitedBy(x *policy.Inhibition) string {
	if x.RuleName != "" {
		return "inhibited by " + x.RuleName
	}
	return "inhibited by " + x.RuleID
}

// markInhibited records each active copy's inhibiting rule and writes one inhibited decision row
// for each copy that becomes inhibited (§4.2 step 4), in the deadline's transaction.
func (f *flusher) markInhibited(in *inhibitor, eps []Episode, prev map[[33]byte]string, contactPoint uuid.UUID, routePath []string) error {
	var rows []store.InhibitedCopy
	gk := sha256.Sum256([]byte(f.g.GroupKey))
	for _, e := range eps {
		if !e.activeAt(f.w) && prev[e.Bytes()] == "" {
			continue
		}
		by := ""
		var x *policy.Inhibition
		if e.activeAt(f.w) {
			if x = in.of(e); x != nil {
				by = x.RuleID
			}
		}
		if by == prev[e.Bytes()] {
			continue
		}
		rows = append(rows, store.InhibitedCopy{Key: e.Key, Start: e.Start, By: by})
		if by == "" || prev[e.Bytes()] != "" {
			continue
		}
		err := f.tx.InsertDeliveryDecision(f.ctx(), store.DeliveryAttempt{Status: "inhibited", Reason: inhibitedBy(x), ContactPointID: contactPoint,
			GroupKey: gk[:], RouteID: f.routeID, RoutePath: routePath, Fencing: f.fence.Token, RuleID: ruleOf(e.Key), LabelsHash: e.Key[16:]})
		if err != nil {
			return err
		}
	}
	return f.tx.SetInhibitedBy(f.ctx(), f.g.Hash, rows)
}
