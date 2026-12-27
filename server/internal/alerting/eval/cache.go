package eval

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The rule cache (plan #569 §4.2, ADR-0073 §5): every candidate keeps the compiled head versions
// warm, so a new leader evaluates at once. Run refreshes it on NOTIFY dash_alerting_rules, when
// LISTEN (re)registers, and every Options.Refresh; each refresh publishes an immutable snapshot.

const (
	// debounce gathers the NOTIFYs of a burst of saves into one refresh.
	debounce = 100 * time.Millisecond
	// refreshTimeout bounds one refresh.
	refreshTimeout = 30 * time.Second
)

// snapshot is one published rule set: immutable.
type snapshot struct {
	rules map[uuid.UUID]*Rule
	list  []*Rule // by organisation, then id
	// bindings are the PulsusDB bindings of the organisations with a rule, by organisation, then
	// slug: the prober's set (#593).
	bindings []core.TenantBinding
}

// verKey is one version of one rule.
type verKey struct {
	rule    uuid.UUID
	version int64
}

// compiled is a rule version compiled once and reused by every refresh that sees it unchanged.
type compiled struct {
	spec     rulespec.Rule
	core     alertcore.CoreRule
	interval time.Duration
	offset   time.Duration
	notify   bool
}

// The skip reasons of alerting_rule_skipped and dash_alerting_rules_skipped.
const (
	skipDecode      = "decode"
	skipSchema      = "schema_too_new"
	skipUnsupported = "unsupported"
	skipInvalid     = "invalid"
	skipBinding     = "unknown_binding"
)

// skipReasons are every reason, so the gauge has a value for each.
var skipReasons = []string{skipDecode, skipSchema, skipUnsupported, skipInvalid, skipBinding}

// Run keeps the rule cache for the process lifetime (every candidate, leading or not): a refresh
// now, on each NOTIFY or LISTEN (re)registration after a 100 ms debounce, and every Refresh. A
// failed refresh keeps the previous snapshot.
func (e *Evaluator) Run(ctx context.Context) {
	// The evaluator's lifetime ends with Run's context: the heartbeat failure logger stops then.
	context.AfterFunc(ctx, e.lifeCancel)
	wake, ready := make(chan struct{}, 1), make(chan struct{}, 1)
	listenDone := make(chan struct{})
	go func() {
		defer close(listenDone)
		if err := e.rd.ListenRules(ctx, wake, ready); err != nil && ctx.Err() == nil {
			// Without LISTEN the cache still refreshes every Refresh.
			e.log.Error("alerting_rules_listen_failed", "error", err.Error())
		}
	}()
	defer func() { <-listenDone }()
	_ = e.refresh(ctx)
	every := time.NewTicker(e.o.Refresh)
	defer every.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-every.C:
		case <-wake:
			if !sleepCtx(ctx, debounce) {
				return
			}
		case <-ready:
			if !sleepCtx(ctx, debounce) {
				return
			}
		}
		select {
		case <-wake:
		default:
		}
		_ = e.refresh(ctx)
	}
}

// sleepCtx waits d; false when ctx ended first.
func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// refresh builds and publishes a new snapshot (plan #569 §4.2): rules_for_eval, then per
// organisation one transaction reading the bindings and the specs of new or changed versions.
// Every rule gets a new Rule value with the current metadata and binding; a version whose spec does
// not decode or compile, or whose binding is unknown, is left out, logged once and counted by
// dash_alerting_rules_skipped.
func (e *Evaluator) refresh(ctx context.Context) error {
	e.cacheMu.Lock()
	defer e.cacheMu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, refreshTimeout)
	defer cancel()
	refs, err := e.rd.RulesForEval(ctx)
	if err != nil {
		e.log.Error("alerting_rules_refresh_failed", "error", err.Error())
		return err
	}
	// The heartbeat organisations (#645 §4.1): a failed read keeps the previous snapshot.
	hbOrgs, err := e.rd.HeartbeatOrgIDs(ctx)
	if err != nil {
		e.log.Error("alerting_rules_refresh_failed", "stage", "heartbeat", "error", err.Error())
		return err
	}
	byOrg := map[core.OrgID][]core.EvalRuleRef{}
	var orgs []core.OrgID
	for _, r := range refs {
		if _, ok := byOrg[r.Org]; !ok {
			orgs = append(orgs, r.Org)
		}
		byOrg[r.Org] = append(byOrg[r.Org], r)
	}
	snap := &snapshot{rules: map[uuid.UUID]*Rule{}}
	live := map[verKey]bool{}
	skipped := map[string]int{}
	for _, org := range orgs {
		err := e.rd.ReadOrg(ctx, org, func(ctx context.Context, or orgReader) error {
			bindings, err := or.TenantBindings(ctx)
			if err != nil {
				return err
			}
			for _, b := range bindings {
				if b.Kind == "pulsusdb" {
					snap.bindings = append(snap.bindings, b)
				}
			}
			var need []core.EvalRuleRef
			for _, r := range byOrg[org] {
				k := verKey{r.ID, r.Version}
				live[k] = true
				if _, ok := e.compiled[k]; !ok && e.bad[k] == "" {
					need = append(need, r)
				}
			}
			specs, err := or.RuleSpecsAt(ctx, need)
			if err != nil {
				return err
			}
			for _, v := range specs {
				e.compile(v)
			}
			for _, r := range byOrg[org] {
				rule, reason := e.ruleOf(r, bindings)
				if rule == nil {
					skipped[reason]++
					continue
				}
				snap.rules[r.ID] = rule
				snap.list = append(snap.list, rule)
			}
			return nil
		})
		if err != nil {
			e.log.Error("alerting_rules_refresh_failed", "org", org.String(), "error", err.Error())
			return err
		}
	}
	for _, org := range hbOrgs {
		r := HeartbeatRule(org)
		snap.rules[r.ID] = r
		snap.list = append(snap.list, r)
	}
	for k := range e.compiled {
		if !live[k] {
			delete(e.compiled, k)
		}
	}
	for k := range e.bad {
		if !live[k] {
			delete(e.bad, k)
			delete(e.skipLogged, k)
		}
	}
	for k := range e.skipLogged {
		if !live[k] {
			delete(e.skipLogged, k)
		}
	}
	slices.SortFunc(snap.list, func(a, b *Rule) int {
		if c := bytes.Compare(a.Org[:], b.Org[:]); c != 0 {
			return c
		}
		return bytes.Compare(a.ID[:], b.ID[:])
	})
	slices.SortFunc(snap.bindings, func(a, b core.TenantBinding) int {
		if c := bytes.Compare(a.OrgID[:], b.OrgID[:]); c != 0 {
			return c
		}
		return strings.Compare(a.Slug, b.Slug)
	})
	e.snap.Store(snap)
	e.o.Metrics.rulesSkipped(skipped)
	return nil
}

// HeartbeatRule is the organisation's synthetic heartbeat rule (#645 §4.1): its id derived from
// the organisation (never stored), a 30 s interval at the organisation's heartbeat offset.
func HeartbeatRule(org core.OrgID) *Rule {
	return &Rule{Org: org, ID: core.HeartbeatRuleID(org), UID: "@heartbeat", Interval: core.HeartbeatEvery, Offset: core.HeartbeatOffset(org),
		Heartbeat: true}
}

// compile decodes and compiles one version: links removed (T16-030), the core rule, its interval
// and offset. A failure is remembered for the version and logged once.
func (e *Evaluator) compile(v core.RuleVersion) {
	k := verKey{v.RuleID, v.Version}
	e.compiles.Add(1)
	spec, err := rulespec.Decode(v.Spec, v.SchemaVersion)
	if err != nil {
		reason := skipDecode
		if errors.Is(err, rulespec.ErrSchemaTooNew) {
			reason = skipSchema
		}
		e.skip(k, reason, err)
		return
	}
	spec.Links = nil
	cr, err := alertcore.FromSpec(&spec)
	if err != nil {
		reason := skipInvalid
		if errors.Is(err, alertcore.ErrUnsupported) {
			reason = skipUnsupported
		}
		e.skip(k, reason, err)
		return
	}
	interval := time.Duration(cr.IntervalMs) * time.Millisecond
	if interval <= 0 {
		e.skip(k, skipInvalid, errors.New("eval: interval must be positive"))
		return
	}
	e.compiled[k] = &compiled{spec: spec, core: cr, interval: interval, offset: OffsetOf(v.RuleID, interval),
		notify: spec.Notify == nil || *spec.Notify}
}

// skip remembers a version that cannot be evaluated and logs it once.
func (e *Evaluator) skip(k verKey, reason string, err error) {
	if reason != skipBinding {
		e.bad[k] = reason
	}
	if e.skipLogged[k] {
		return
	}
	e.skipLogged[k] = true
	msg := reason
	if err != nil {
		msg = err.Error()
	}
	e.log.Warn("alerting_rule_skipped", "rule", k.rule.String(), "version", k.version, "reason", reason, "error", msg)
}

// ruleOf builds the snapshot's Rule of a ref: the compiled version with the ref's current metadata
// and the binding resolved from this refresh's bindings; nil and the skip reason when it cannot be
// evaluated ("" when the version is not stored: deleted since the refs were read).
func (e *Evaluator) ruleOf(r core.EvalRuleRef, bindings []core.TenantBinding) (*Rule, string) {
	k := verKey{r.ID, r.Version}
	c, ok := e.compiled[k]
	if !ok {
		return nil, e.bad[k]
	}
	binding, ok := ResolveBinding(c.spec.Tenant, bindings)
	if !ok {
		e.skip(k, skipBinding, nil)
		return nil, skipBinding
	}
	return &Rule{Org: r.Org, ID: r.ID, UID: r.UID, Version: r.Version, Paused: r.Paused, OwnerSA: r.OwnerSA, OwnerTeam: r.OwnerTeam,
		Spec: c.spec, Core: c.core, Interval: c.interval, Offset: c.offset, Binding: binding.ID, Tenant: binding, Notify: c.notify}, ""
}

// ResolveBinding is the binding of slug, or the organisation's first by slug when slug is nil
// (bindings ordered by slug, as the store reads them). The rule preview route (#528) resolves a
// draft's tenant with it, so a preview queries the binding a tick would.
func ResolveBinding(slug *string, bindings []core.TenantBinding) (core.TenantBinding, bool) {
	if slug == nil {
		if len(bindings) == 0 {
			return core.TenantBinding{}, false
		}
		return bindings[0], true
	}
	for _, b := range bindings {
		if b.Slug == *slug {
			return b, true
		}
	}
	return core.TenantBinding{}, false
}

// Bindings is every binding of kind "pulsusdb" of every organisation with at least one rule in the
// last published refresh (heartbeat-only organisations excluded), sorted by (OrgID, Slug): the
// prober's set (#593). A copy.
func (e *Evaluator) Bindings() []core.TenantBinding {
	s := e.snap.Load()
	if s == nil {
		return nil
	}
	return slices.Clone(s.bindings)
}

// snapshotRule returns the published rule id.
func (e *Evaluator) snapshotRule(id uuid.UUID) (*Rule, bool) {
	s := e.snap.Load()
	if s == nil {
		return nil, false
	}
	r, ok := s.rules[id]
	return r, ok
}
