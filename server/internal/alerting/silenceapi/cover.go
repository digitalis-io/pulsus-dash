package silenceapi

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"slices"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// What is broad, and so needs its count confirmed (ADR-0098).
const (
	broadRules   = 25 // rules
	broadHalfOf  = 3  // half of the enabled rules, from so many enabled ones on
	broadFiring  = 50 // alerts of which people are told now
	stateLabel   = "pulsus_state"
	statePending = core.StatePending
)

// told are the states of which people are told. A pending alert would be told as firing.
var told = []string{core.StateFiring, core.StateNoData, core.StateError}

// rule is a live rule; own are the labels that the rule gives each of its alerts.
type rule struct {
	store.SilenceRule
	own   map[string]string
	place store.RulePlace
}

// facts are the rules that the caller may read, and their alerts, as a request found them. The others aren't there at all, so nothing that is
// answered depends on them.
type facts struct {
	rules  []rule
	at     map[uuid.UUID]int
	byUID  map[string]int
	alerts []store.SilenceAlert
	labels []map[string]string // the stored labels of alerts, decoded by decodeLabels
	routed []map[string]string // the routing labels of alerts in their own state, made when they are asked for
}

// loadRules reads the live rules of read, those that the caller may read.
func loadRules(ctx context.Context, tx *store.OrgTx, read core.RuleSet) (*facts, error) {
	rows, err := tx.SilenceRules(ctx)
	if err != nil {
		return nil, err
	}
	teams := make(map[uuid.UUID]string, len(read.IDs))
	for i, id := range read.IDs {
		if i < len(read.OwnerTeams) {
			teams[id] = read.OwnerTeams[i]
		}
	}
	if !read.All {
		rows = slices.DeleteFunc(rows, func(r store.SilenceRule) bool {
			team, listed := teams[r.ID]
			return !listed || team != r.OwnerTeam
		})
	}
	f := &facts{rules: make([]rule, len(rows)), at: make(map[uuid.UUID]int, len(rows)), byUID: make(map[string]int, len(rows))}
	for i, r := range rows {
		f.rules[i] = rule{SilenceRule: r}
		if err := json.Unmarshal(r.Labels, &f.rules[i].own); err != nil {
			return nil, fmt.Errorf("silenceapi: the labels of rule %s: %w", r.UID, err)
		}
		f.at[r.ID], f.byUID[r.UID] = i, i
	}
	return f, nil
}

// loadPlaces reads where the rules are.
func (f *facts) loadPlaces(ctx context.Context, tx *store.OrgTx) error {
	places, err := tx.RulePlaces(ctx, slices.Collect(maps.Keys(f.at)))
	if err != nil {
		return err
	}
	for i := range f.rules {
		f.rules[i].place = places[f.rules[i].ID]
	}
	return nil
}

// loadAlerts reads the alerts in one of the states (none given: every instance).
func (f *facts) loadAlerts(ctx context.Context, tx *store.OrgTx, states ...string) error {
	rows, err := tx.SilenceAlerts(ctx, nil, states...)
	// Those of a rule that the caller can't read, or that was made since loadRules, aren't counted.
	f.alerts, f.labels = slices.DeleteFunc(rows, func(a store.SilenceAlert) bool { _, ok := f.at[a.Rule]; return !ok }), nil
	f.routed = nil
	return err
}

func (f *facts) decodeLabels() error {
	if f.labels != nil || len(f.alerts) == 0 {
		return nil
	}
	f.routed = make([]map[string]string, len(f.alerts))
	f.labels = make([]map[string]string, len(f.alerts))
	for i, a := range f.alerts {
		if err := json.Unmarshal(a.Labels, &f.labels[i]); err != nil {
			return fmt.Errorf("silenceapi: the labels of an alert: %w", err)
		}
	}
	return nil
}

func (r *rule) routing(labels map[string]string, state string) map[string]string {
	if state == statePending {
		state = core.StateFiring
	}
	return policy.RoutingLabels(labels, r.UID, r.Title, r.Severity, state)
}

// routing are the routing labels of alert i in the state; those in its own state are kept, for the other silences of a list. decodeLabels came
// before.
func (f *facts) routing(i int, state string) map[string]string {
	r, a := &f.rules[f.at[f.alerts[i].Rule]], &f.alerts[i]
	if state != a.State {
		return r.routing(f.labels[i], state)
	}
	if f.routed[i] == nil {
		f.routed[i] = r.routing(f.labels[i], state)
	}
	return f.routed[i]
}

// alert is what a scope is compared with, without labels.
func (r *rule) alert(lh [8]byte) silences.Alert {
	return silences.Alert{Key: silences.AlertKey(r.ID, lh), RuleUID: r.UID, FolderPath: r.place.Path, Boards: r.place.Boards}
}

// matches is whether m covers alert i in the state. decodeLabels came before when m needs labels.
func (f *facts) matches(m silences.Matcher, i int, state string) bool {
	r := &f.rules[f.at[f.alerts[i].Rule]]
	a := r.alert(f.alerts[i].LabelsHash)
	if !m.InPlace(a) {
		return false
	}
	if !m.NeedsLabels() {
		return true
	}
	a.Labels = f.routing(i, state)
	return m.Match(a)
}

// cover is what a scope covers: indexes of facts. alerts are those of which people would be told now, pending those that may follow; both
// leave out the rules that never notify. unsure are the rules of which it can't be said now: a condition asks for a label that only a series
// can have, and the rule has no series now.
type cover struct {
	rules, unsure               []int
	alerts, pending             []int
	firing, nodata, errored     int
	mayWell                     int // how many of the unsure ones have to be confirmed: the scope says only what it doesn't cover
	enabled, enabledCovered     int // those of mayWell are among the covered
	ruleLevelMissed, everything bool
}

// states are those in which the scope is compared with what has no state now: one will do unless a condition asks for the state.
func states(m silences.Matcher) []string {
	if m.Reads(stateLabel) {
		return told
	}
	return told[:1]
}

// cover counts what m covers. A rule counts when the scope covers it whatever its alerts are (by its uid, its place, the labels that it sets
// itself), or when one of its instances matches, also one that is normal now: it can fire while the silence lasts. The alerts are all instances.
func (f *facts) cover(m silences.Matcher, everything bool) (cover, error) {
	c := cover{everything: everything}
	if m.NeedsLabels() {
		if err := f.decodeLabels(); err != nil {
			return c, err
		}
	}
	covered, judged := make([]bool, len(f.rules)), make([]bool, len(f.rules))
	for i := range f.rules {
		r := &f.rules[i]
		a := r.alert([8]byte{})
		for _, s := range states(m) {
			a.Labels = r.routing(r.own, s)
			covered[i] = covered[i] || m.CoversRule(r.ID, a)
		}
	}
	for i, a := range f.alerts {
		ri := f.at[a.Rule]
		judged[ri] = judged[ri] || !a.Placeholder
		if !covered[ri] {
			covered[ri] = slices.ContainsFunc(states(m), func(s string) bool { return f.matches(m, i, s) })
		}
		if !f.rules[ri].Notify || (a.State != statePending && !slices.Contains(told, a.State)) || !f.matches(m, i, a.State) {
			continue
		}
		switch a.State {
		case statePending:
			c.pending = append(c.pending, i)
			continue
		case core.StateFiring:
			c.firing++
		case core.StateNoData:
			c.nodata++
		case core.StateError:
			c.errored++
		}
		c.alerts = append(c.alerts, i)
	}
	for i := range f.rules {
		r := &f.rules[i]
		if !r.Paused {
			c.enabled++
		}
		unsure := !covered[i] && !judged[i] && m.NeedsLabels() && slices.ContainsFunc(states(m), func(s string) bool {
			a := r.alert([8]byte{})
			a.Labels = r.routing(r.own, s)
			return m.MayCoverRule(r.ID, a)
		})
		mayWell := unsure && m.OnlyExcludes(silences.Alert{Labels: r.routing(r.own, told[0])})
		if !r.Paused && (covered[i] || mayWell) {
			c.enabledCovered++
		}
		if unsure {
			c.unsure = append(c.unsure, i)
		}
		if mayWell {
			c.mayWell++
		}
		if !covered[i] {
			continue
		}
		c.rules = append(c.rules, i)
		if m.NeedsLabels() && !c.ruleLevelMissed {
			c.ruleLevelMissed = !slices.ContainsFunc(told[1:], func(s string) bool {
				a := r.alert([8]byte{})
				a.Labels = r.routing(r.own, s)
				return m.CoversRule(r.ID, a)
			})
		}
	}
	return c, nil
}

// toConfirm is the number of rules that a save has to confirm. Of the unsure ones only those of mayWell: "server is db-1" is as narrow as it
// says, however many rules have no series now, and who is asked each time no longer reads the question.
func (c cover) toConfirm() int { return len(c.rules) + c.mayWell }

// broad is whether the count has to be confirmed.
func (c cover) broad() bool {
	return c.everything || c.toConfirm() >= broadRules || len(c.alerts) >= broadFiring || (c.enabled >= broadHalfOf && 2*c.enabledCovered >= c.enabled)
}

// checkMasked refuses a condition on a label that masking changes, on any instance and on any rule.
func (f *facts) checkMasked(s silences.Scope, pol redact.Policy) error {
	if len(s.Conditions) == 0 {
		return nil
	}
	if err := f.decodeLabels(); err != nil {
		return err
	}
	all := make([]map[string]string, 0, len(f.rules)+len(f.labels))
	for i := range f.rules {
		all = append(all, f.rules[i].routing(f.rules[i].own, core.StateFiring))
	}
	return s.CheckMasked(append(all, f.labels...), pol)
}

// hexKeys are the alerts as the payloads of messages name them.
func (f *facts) hexKeys(alerts []int) []string {
	out := make([]string, len(alerts))
	for n, i := range alerts {
		k := silences.AlertKey(f.alerts[i].Rule, f.alerts[i].LabelsHash)
		out[n] = hex.EncodeToString(k[:])
	}
	return out
}

// heldBack is how many alerts, not covered themselves, are inhibited now by one that is: silencing their source doesn't let them through.
func (f *facts) heldBack(ctx context.Context, tx *store.OrgTx, cache *policy.Cache, org core.OrgID, c cover) (int64, error) {
	if len(c.alerts) == 0 {
		return 0, nil
	}
	v, err := tx.RoutedPolicyVersion(ctx)
	if err != nil {
		return 0, err
	}
	comp, err := policy.Load(ctx, tx, cache, org, v)
	if err != nil || !comp.HasInhibit() {
		return 0, err
	}
	if err := f.decodeLabels(); err != nil {
		return 0, err
	}
	covered := make(map[int]bool, len(c.alerts))
	src := make([]policy.Source, 0, len(c.alerts))
	labels := func(i int) map[string]string { return f.routing(i, f.alerts[i].State) }
	for _, i := range c.alerts {
		covered[i] = true
		src = append(src, policy.Source{Key: silences.AlertKey(f.alerts[i].Rule, f.alerts[i].LabelsHash), Rule: f.alerts[i].Rule, Labels: labels(i)})
	}
	set := comp.Sources(src)
	var n int64
	for i, a := range f.alerts {
		if !covered[i] && f.rules[f.at[a.Rule]].Notify && slices.Contains(told, a.State) && comp.Inhibits(labels(i), set) != nil {
			n++
		}
	}
	return n, nil
}
