package policy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"regexp"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options configure a Service.
type Options struct {
	DB     *store.Db
	Clock  func() time.Time
	Logger *slog.Logger
	// Cache holds compiled versions (one per process is enough; nil makes one).
	Cache *Cache
	// BeforeCommit runs inside a save's transaction after its writes (an itest hook; nil in
	// production). An error rolls the save back.
	BeforeCommit func(ctx context.Context) error
}

// Service is the notification policy API's service (§3.4): the head and its versions, the save
// and the routing simulator. A save never touches the dispatcher's state: the dispatcher assigns
// the boundary and switches (§4.1).
type Service struct{ o Options }

// NewService returns the service over o.DB.
func NewService(o Options) *Service {
	if o.Clock == nil {
		o.Clock = time.Now
	}
	if o.Logger == nil {
		o.Logger = slog.New(slog.DiscardHandler)
	}
	if o.Cache == nil {
		o.Cache = NewCache()
	}
	return &Service{o: o}
}

// View is a policy version as the API shows it: version 0 is the built-in interim route. Routed
// is the version the dispatcher routes by.
type View struct {
	Tree      Tree
	Version   int64
	Routed    int64
	UpdatedAt *time.Time
	UpdatedBy *core.Actor
	BuiltIn   bool
}

// SaveResult is a save's outcome: the head, and whether a version was written.
type SaveResult struct {
	View    View
	Changed bool
}

// ValidationError is a refused tree.
type ValidationError struct{ Fields []FieldError }

func (e *ValidationError) Error() string { return "policy: invalid tree" }

// ConflictError is a save whose If-Match is not the head: Current is the head.
type ConflictError struct{ Current View }

func (e *ConflictError) Error() string { return "policy: the policy changed since it was read" }

// ruleUID is the shape of an alert rule's uid (alert_rules.uid CHECK).
var ruleUID = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)

// ErrStored is a stored version that no longer parses (never written by this service).
var ErrStored = errors.New("policy: the stored policy is unreadable")

// canonical is the tree's stored form: the API's JSON without route ids.
func canonical(t Tree) []byte {
	var strip func(rs []Route) []Route
	strip = func(rs []Route) []Route {
		out := make([]Route, len(rs))
		for i, r := range rs {
			r.ID = ""
			r.Routes = strip(r.Routes)
			out[i] = r
		}
		return out
	}
	t.Routes = strip(t.Routes)
	if t.InhibitRules != nil {
		ir := slices.Clone(t.InhibitRules)
		for i := range ir {
			ir[i].ID = ""
		}
		t.InhibitRules = ir
	}
	b, err := json.Marshal(t)
	if err != nil { // plain structs of strings always marshal
		return []byte("{}")
	}
	return b
}

// withIDs is the tree with every route's id set from the compiled tree.
func withIDs(t Tree, c *Compiled) Tree {
	var set func(rs []Route, path []int) []Route
	set = func(rs []Route, path []int) []Route {
		out := make([]Route, len(rs))
		for i, r := range rs {
			p := append(slices.Clone(path), i)
			r.ID = c.idAt(p)
			r.Routes = set(r.Routes, p)
			out[i] = r
		}
		return out
	}
	t.Routes = set(t.Routes, nil)
	if t.InhibitRules != nil {
		ir := slices.Clone(t.InhibitRules)
		for i := range ir {
			if i < len(c.inhibits) {
				ir[i].ID = c.inhibits[i].id
			}
		}
		t.InhibitRules = ir
	}
	return t
}

// parseStored reads and compiles a stored version.
func parseStored(row store.PolicyRow) (Tree, *Compiled, error) {
	t, fe := ParseTree(row.Tree)
	if fe != nil {
		return Tree{}, nil, fmt.Errorf("%w: version %d: %v", ErrStored, row.Version, fe)
	}
	c, fe := Compile(t, row.Version)
	if fe != nil {
		return Tree{}, nil, fmt.Errorf("%w: version %d: %v", ErrStored, row.Version, fe)
	}
	return t, c, nil
}

// Load returns the organisation's compiled version from the cache, reading it in tx on a miss;
// version 0 is Builtin.
func Load(ctx context.Context, tx *store.OrgTx, cache *Cache, org core.OrgID, version int64) (*Compiled, error) {
	return cache.Get(org, version, func() (*Compiled, error) {
		if version == 0 {
			c, fe := Compile(Builtin(), 0)
			if fe != nil {
				return nil, fmt.Errorf("policy: the built-in tree: %v", fe)
			}
			return c, nil
		}
		row, ok, err := tx.PolicyVersion(ctx, version)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, fmt.Errorf("%w: version %d is gone", ErrStored, version)
		}
		_, c, err := parseStored(row)
		return c, err
	})
}

// viewOf is the head as the API shows it (version 0 when none is saved).
func viewOf(row store.PolicyRow, found bool, routed int64) (View, error) {
	if !found {
		c, _ := Compile(Builtin(), 0)
		return View{Tree: withIDs(Builtin(), c), Routed: routed, BuiltIn: true}, nil
	}
	t, c, err := parseStored(row)
	if err != nil {
		return View{}, err
	}
	at, by := row.CreatedAt.UTC(), row.CreatedBy
	return View{Tree: withIDs(t, c), Version: row.Version, Routed: routed, UpdatedAt: &at, UpdatedBy: &by}, nil
}

func head(ctx context.Context, tx *store.OrgTx) (View, store.PolicyRow, bool, error) {
	row, found, err := tx.PolicyHead(ctx)
	if err == nil {
		err = tx.NameActors(ctx, &row.CreatedBy)
	}
	if err != nil {
		return View{}, row, false, err
	}
	routed, err := tx.RoutedPolicyVersion(ctx)
	if err != nil {
		return View{}, row, false, err
	}
	v, err := viewOf(row, found, routed)
	return v, row, found, err
}

// Get is the head policy (version 0, the built-in tree, when none is saved). The head and the
// routed version are read in one read-only snapshot transaction, so the tree, its version and the
// routed version describe one moment.
func (s *Service) Get(ctx context.Context, rc *core.RequestCtx) (View, error) {
	var v View
	err := s.o.DB.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		v, _, _, err = head(ctx, tx)
		return err
	})
	if err != nil {
		return View{}, fmt.Errorf("policy: get: %w", err)
	}
	return v, nil
}

// liveSet is the organisation's live contact points by uid.
func liveSet(ctx context.Context, tx *store.OrgTx) (map[string]store.LiveContactPoint, error) {
	cps, err := tx.LiveContactPoints(ctx)
	if err != nil {
		return nil, err
	}
	out := make(map[string]store.LiveContactPoint, len(cps))
	for _, c := range cps {
		out[c.UID] = c
	}
	return out, nil
}

// Save writes raw, as it was sent, as the next version when ifMatch is the head (§3.4), in one transaction under the
// organisation's routing lock: a head other than ifMatch is a *ConflictError; the tree is parsed and
// validated (receivers against the live contact points: a *ValidationError); a tree equal to the
// head's writes nothing (Changed false); otherwise version ifMatch + 1 is inserted (a concurrent
// insert is a conflict), audited as notification_policy.create or .update, and the versions below
// min(head − 99, routed) are pruned. The dispatcher's state is never written.
func (s *Service) Save(ctx context.Context, rc *core.RequestCtx, ifMatch int64, raw []byte) (SaveResult, error) {
	var res SaveResult
	err := s.o.DB.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.LockRouting(ctx); err != nil {
			return err
		}
		t, fe := ParseTree(raw)
		if fe != nil {
			// The head is checked first: a stale If-Match is a conflict whatever the body.
			if cur, _, _, err := head(ctx, tx); err != nil {
				return err
			} else if cur.Version != ifMatch {
				return &ConflictError{Current: cur}
			}
			return &ValidationError{Fields: fe}
		}
		var err error
		res, _, err = s.saveTree(ctx, tx, rc, ifMatch, t, "")
		return err
	})
	var ce *ConflictError
	var ve *ValidationError
	switch {
	case errors.As(err, &ce), errors.As(err, &ve):
		return SaveResult{}, err
	case err != nil:
		return SaveResult{}, fmt.Errorf("policy: save: %w", err)
	}
	if res.Changed {
		s.o.Logger.InfoContext(ctx, "notification_policy_saved", "org", rc.Org.String(), "version", res.View.Version, "request_id", rc.RequestID)
	}
	return res, nil
}

// saveTree is a save of the tree t in tx under the routing lock (Save, and an import's commit with
// action notification_policy.import): the head check, the validation against the live contact
// points, the unchanged check, the insert, the audit (action, or create or update when ""), the prune. It returns the result and the diff.
func (s *Service) saveTree(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, ifMatch int64, t Tree, action string) (SaveResult,
	ImportDiff, error) {
	cur, row, found, err := head(ctx, tx)
	if err != nil {
		return SaveResult{}, ImportDiff{}, err
	}
	if cur.Version != ifMatch {
		return SaveResult{}, ImportDiff{}, &ConflictError{Current: cur}
	}
	live, err := liveSet(ctx, tx)
	if err != nil {
		return SaveResult{}, ImportDiff{}, err
	}
	if fe := Validate(t, func(uid string) bool { _, ok := live[uid]; return ok }); fe != nil {
		return SaveResult{}, ImportDiff{}, &ValidationError{Fields: fe}
	}
	old := Builtin()
	if found {
		if old, _, err = parseStored(row); err != nil {
			return SaveResult{}, ImportDiff{}, err
		}
	}
	diff := diffTrees(old, t)
	canon := canonical(t)
	if bytes.Equal(canon, canonical(old)) {
		return SaveResult{View: cur}, diff, nil
	}
	next := store.PolicyRow{Version: cur.Version + 1, Tree: canon, CreatedAt: s.o.Clock().UTC().Truncate(time.Microsecond), CreatedBy: rc.Actor}
	ok, err := tx.InsertPolicy(ctx, next)
	if err != nil {
		return SaveResult{}, ImportDiff{}, err
	}
	if !ok {
		cur, _, _, err := head(ctx, tx)
		if err != nil {
			return SaveResult{}, ImportDiff{}, err
		}
		return SaveResult{}, ImportDiff{}, &ConflictError{Current: cur}
	}
	if action == "" {
		action = "notification_policy.update"
		if cur.Version == 0 {
			action = "notification_policy.create"
		}
	}
	if err := s.audit(ctx, tx, rc, action, old, t, diff, cur.Version, next.Version, next.CreatedAt); err != nil {
		return SaveResult{}, ImportDiff{}, err
	}
	if _, err := tx.PrunePolicies(ctx, min(next.Version-99, cur.Routed)); err != nil {
		return SaveResult{}, ImportDiff{}, err
	}
	if s.o.BeforeCommit != nil {
		if err := s.o.BeforeCommit(ctx); err != nil {
			return SaveResult{}, ImportDiff{}, err
		}
	}
	v, err := viewOf(next, true, cur.Routed)
	if err != nil {
		return SaveResult{}, ImportDiff{}, err
	}
	return SaveResult{View: v, Changed: true}, diff, nil
}

// routeSigs maps each node id of t to its own settings (children excluded), for the audit diff.
func routeSigs(t Tree) map[string]string {
	c, fe := Compile(t, 0)
	out := map[string]string{}
	if fe != nil {
		return out
	}
	var walk func(rs []Route, path []int)
	walk = func(rs []Route, path []int) {
		for i, r := range rs {
			p := append(slices.Clone(path), i)
			children := r.Routes
			r.ID, r.Routes = "", nil
			b, _ := json.Marshal(r)
			out[c.idAt(p)] = string(b)
			walk(children, p)
		}
	}
	walk(t.Routes, nil)
	root := t
	root.Routes, root.InhibitRules = nil, nil // the rules have ids of their own
	b, _ := json.Marshal(root)
	out[c.Root().ID] = string(b)
	return out
}

// diffTrees is the node ids and the inhibition rule ids that a save adds, removes and changes (never matcher values).
func diffTrees(old, cur Tree) ImportDiff {
	d := ImportDiff{Routes: diffIDs(routeSigs(old), routeSigs(cur)), InhibitRules: diffIDs(inhibitSigs(old), inhibitSigs(cur))}
	return d
}

// diffIDs compares two id → signature maps.
func diffIDs(a, b map[string]string) DiffIDs {
	d := DiffIDs{Added: []string{}, Removed: []string{}, Changed: []string{}}
	for id, sig := range b {
		switch o, ok := a[id]; {
		case !ok:
			d.Added = append(d.Added, id)
		case o != sig:
			d.Changed = append(d.Changed, id)
		}
	}
	for id := range a {
		if _, ok := b[id]; !ok {
			d.Removed = append(d.Removed, id)
		}
	}
	slices.Sort(d.Added)
	slices.Sort(d.Removed)
	slices.Sort(d.Changed)
	return d
}

// inhibitSigs maps each inhibition rule id of t to the whole rule as it is written: in another order its matchers mean the same, but make another version.
func inhibitSigs(t Tree) map[string]string {
	out := map[string]string{}
	c, fe := Compile(t, 0)
	if fe != nil {
		return out
	}
	for i, id := range c.InhibitIDs() {
		r := t.InhibitRules[i]
		r.ID = ""
		b, _ := json.Marshal(r)
		out[id] = string(b)
	}
	return out
}

// reordered is the ids kept from old to cur that have another place among the kept ones, in the new order.
func reordered(old, cur []string) []string {
	was := slices.DeleteFunc(slices.Clone(old), func(id string) bool { return !slices.Contains(cur, id) })
	now := slices.DeleteFunc(slices.Clone(cur), func(id string) bool { return !slices.Contains(old, id) })
	out := []string{}
	for i, id := range now {
		if was[i] != id {
			out = append(out, id)
		}
	}
	return out
}

// reorders is the routes that a save puts in another order below their route, where the first that matches wins, and the inhibition rules. Their order
// doesn't say which alerts are held back, but which rule is named for it when several would.
func reorders(old, cur Tree) (routes, rules []string) {
	a, fe := Compile(old, 0)
	b, fe2 := Compile(cur, 0)
	routes = []string{}
	if fe != nil || fe2 != nil {
		return routes, []string{}
	}
	below := func(n *cnode) []string {
		ids := make([]string, len(n.children))
		for i, ch := range n.children {
			ids[i] = ch.node.ID
		}
		return ids
	}
	was := map[string][]string{}
	var read, compare func(n *cnode)
	read = func(n *cnode) {
		was[n.node.ID] = below(n)
		for _, ch := range n.children {
			read(ch)
		}
	}
	read(a.root)
	compare = func(n *cnode) {
		routes = append(routes, reordered(was[n.node.ID], below(n))...)
		for _, ch := range n.children {
			compare(ch)
		}
	}
	compare(b.root)
	return routes, reordered(a.InhibitIDs(), b.InhibitIDs())
}

// audit records the action (notification_policy.create, .update or .import) with the node ids
// added, removed, changed and reordered, and the inhibition rules' (never matcher values).
func (s *Service) audit(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, action string, old, cur Tree, d ImportDiff, from, to int64, at time.Time) error {
	routes, rules := reorders(old, cur)
	diff, err := json.Marshal(map[string]any{"from": from, "to": to,
		"routes":       map[string][]string{"added": d.Routes.Added, "removed": d.Routes.Removed, "changed": d.Routes.Changed, "reordered": routes},
		"inhibitRules": map[string][]string{"added": d.InhibitRules.Added, "removed": d.InhibitRules.Removed, "changed": d.InhibitRules.Changed, "reordered": rules}})
	if err != nil {
		return fmt.Errorf("policy: audit diff: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("policy: audit id: %w", err)
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: at, Actor: rc.Actor, Action: action, ResourceKind: "notification_policy",
		ResourceID: rc.Org.String(), RequestID: rc.RequestID, Diff: diff})
	return err
}

// SimRequest is a simulation: labels, the version ("routed", the default, or "head") or a draft.
// Sources, when HasSources, are the inhibition sources to evaluate (#635 §3.3), else the live
// ones; Readable is the caller's readable rules (nil: every rule, T16-036).
type SimRequest struct {
	Labels     map[string]string
	Version    string
	Draft      []byte
	Sources    []map[string]string
	HasSources bool
	Readable   *core.RuleSet
}

// SimInhibition is a simulation's inhibition (#635 §3.3): Scope "all" or "readable" (with Note),
// the first inhibiting rule (nil: none) and every rule's step.
type SimInhibition struct {
	Scope       string
	Note        string
	InhibitedBy *SimInhibitedBy
	Rules       []InhibitStep
}

// SimInhibitedBy is the inhibiting rule and its source's labels.
type SimInhibitedBy struct {
	ID, Name string
	Source   map[string]string
}

// SimReceiver is a match's receiver: its reference, the contact point it names now, or Missing.
type SimReceiver struct {
	Ref     string
	UID     *string
	Name    *string
	Missing bool
}

// SimMatch is one match of a simulation.
type SimMatch struct {
	RouteID     string
	At          []int
	RoutePath   []string
	Name        string
	Receiver    SimReceiver
	GroupBy     []string
	GroupLabels map[string]string
	GroupKey    *string
	Timing      Timing
	// OwnerOfOrigin is the node's effective ownerOfOrigin (#703): Receiver is then the fallback.
	OwnerOfOrigin bool
}

// SimResult is a simulation's answer: the version routed (for a draft, Draft and the head's
// version), its matches and the trace.
type SimResult struct {
	Version    int64
	Draft      bool
	Matches    []SimMatch
	Trace      []Step
	Inhibition SimInhibition
	// SilencedBy are the silences that hold such an alert back now (ADR-0098), the one that ends last first.
	SilencedBy []SimSilence
}

// Simulate routes labels as the dispatcher would (§3.4): through the routed version (the
// default), the head, or a draft tree (validated as a save is). At version 0 a match's group key
// is the interim route's default:{rule="<id>"} of the rule named by pulsus_rule_uid (nil without
// one), the key the dispatcher uses (N9). Nothing is stored or audited.
func (s *Service) Simulate(ctx context.Context, rc *core.RequestCtx, req SimRequest) (SimResult, error) {
	var res SimResult
	err := s.o.DB.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		res, err = s.simulate(ctx, tx, rc.Org, req)
		return err
	})
	var ve *ValidationError
	switch {
	case errors.As(err, &ve):
		return SimResult{}, err
	case err != nil:
		return SimResult{}, fmt.Errorf("policy: simulate: %w", err)
	}
	return res, nil
}

// SimulateTx is Simulate of labels through the routed version in the caller's transaction (the
// notification preview's one snapshot, #709): its matches, receivers and group keys as the
// dispatcher would route them now.
func (s *Service) SimulateTx(ctx context.Context, tx *store.OrgTx, org core.OrgID, labels map[string]string) (SimResult, error) {
	res, err := s.simulate(ctx, tx, org, SimRequest{Labels: labels})
	if err != nil {
		return SimResult{}, fmt.Errorf("policy: simulate: %w", err)
	}
	return res, nil
}

// simulate is a simulation in tx.
func (s *Service) simulate(ctx context.Context, tx *store.OrgTx, org core.OrgID, req SimRequest) (SimResult, error) {
	var res SimResult
	live, err := liveSet(ctx, tx)
	if err != nil {
		return SimResult{}, err
	}
	c, err := s.simTree(ctx, tx, org, req, live, &res)
	if err != nil {
		return SimResult{}, err
	}
	tr := c.Route(req.Labels)
	res.Trace = tr.Steps
	legacy := res.Version == 0 && !res.Draft
	var legacyKey *string
	if uid := req.Labels["pulsus_rule_uid"]; legacy && ruleUID.MatchString(uid) {
		// A uid no rule can have (another shape, a NUL) is not looked up: groupKey stays null.
		id, ok, err := tx.RuleIDAnyByUID(ctx, uid)
		if err != nil {
			return SimResult{}, err
		}
		if ok {
			k := `default:{rule="` + id.String() + `"}`
			legacyKey = &k
		}
	}
	for _, m := range tr.Matches {
		// The receiver is the node's configured one: an owner-of-origin match's fallback (#703); the
		// group key is by the placement reference.
		sm := SimMatch{RouteID: m.Node.ID, At: m.Node.At, RoutePath: m.Node.Path, Name: m.Node.Name, GroupBy: m.Node.GroupBy, GroupLabels: m.GroupLabels,
			Timing: m.Node.Timing, Receiver: receiverOf(m.Node.Ref, live), OwnerOfOrigin: m.Node.Owner}
		key := m.GroupKey
		if m.Incident {
			key = incidentPlaceholder(m.Ref)
		}
		sm.GroupKey = &key
		if legacy {
			sm.GroupKey = legacyKey
		}
		res.Matches = append(res.Matches, sm)
	}
	inh, err := s.simInhibition(ctx, tx, c, req)
	if err != nil {
		return SimResult{}, err
	}
	res.Inhibition = inh
	if res.SilencedBy, err = simSilences(ctx, tx, req.Labels, req.Readable); err != nil {
		return SimResult{}, err
	}
	return res, nil
}

// scopedNote is the note of a simulation whose caller reads some rules only (T16-036).
const scopedNote = "Sources outside your rule scope were not evaluated"

// simInhibition is a simulation's inhibition (#635 §3.3): the version's rules over the given
// sources, else the live ones (the sources in effect now, of rules not deleted now, their labels
// with the rules' heads in effect now). A caller who does not read every rule is answered from the
// sources of the rules it reads only, with scope "readable" and the note: nothing in the answer
// depends on a source it cannot read.
func (s *Service) simInhibition(ctx context.Context, tx *store.OrgTx, c *Compiled, req SimRequest) (SimInhibition, error) {
	out := SimInhibition{Scope: "all", Rules: []InhibitStep{}}
	if req.Readable != nil && !req.Readable.All {
		out.Scope, out.Note = "readable", scopedNote
	}
	if !c.HasInhibit() {
		return out, nil
	}
	var src []Source
	if req.HasSources {
		for i, l := range req.Sources {
			var k [24]byte
			k[20], k[21], k[22], k[23] = byte(i>>24), byte(i>>16), byte(i>>8), byte(i) //nolint:gosec // an index below 1 000
			src = append(src, Source{Key: k, Labels: l})
		}
	} else {
		var err error
		if src, err = liveSources(ctx, tx, s.o.Clock().UTC(), req.Readable); err != nil {
			return SimInhibition{}, err
		}
	}
	set := c.Sources(src)
	out.Rules = c.InhibitTrace(req.Labels, set)
	if x := c.Inhibits(req.Labels, set); x != nil {
		out.InhibitedBy = &SimInhibitedBy{ID: x.RuleID, Name: x.RuleName, Source: x.Source.Labels}
	}
	return out, nil
}

// liveSources are the sources in effect at now of the rules read allows (nil: every rule), with
// the routing labels of their rules' heads in effect at now.
func liveSources(ctx context.Context, tx *store.OrgTx, now time.Time, read *core.RuleSet) ([]Source, error) {
	vers, err := tx.SourcesAt(ctx, now)
	if err != nil {
		return nil, err
	}
	var readable map[uuid.UUID]bool
	if read != nil && !read.All {
		rs, err := tx.UsedByRules(ctx, *read)
		if err != nil {
			return nil, err
		}
		readable = map[uuid.UUID]bool{}
		for _, r := range rs {
			readable[r.ID] = true
		}
	}
	ruleSet := map[uuid.UUID]bool{}
	for _, v := range vers {
		if readable == nil || readable[v.Rule] {
			ruleSet[v.Rule] = true
		}
	}
	ids := make([]uuid.UUID, 0, len(ruleSet))
	for id := range ruleSet {
		ids = append(ids, id)
	}
	gone, err := tx.RulesIneligibleAt(ctx, ids, now)
	if err != nil {
		return nil, err
	}
	heads, err := tx.RuleHeadsAt(ctx, ids, now)
	if err != nil {
		return nil, err
	}
	out := make([]Source, 0, len(vers))
	for _, v := range vers {
		h, ok := heads[v.Rule]
		if !ruleSet[v.Rule] || !ok || gone[v.Rule] {
			continue
		}
		var labels map[string]string
		if err := json.Unmarshal(v.Labels, &labels); err != nil {
			return nil, fmt.Errorf("policy: source labels: %w", err)
		}
		out = append(out, Source{Key: v.Key, Rule: v.Rule, Labels: RoutingLabels(labels, h.UID, h.Title, h.Sev, v.State)})
	}
	return out, nil
}

// RoutingLabels are an alert's routing labels (T16 §4.7, the dispatcher's alertLabels): its
// labels plus alertname, pulsus_rule_uid, alertstate=firing and pulsus_state (these override), and
// severity unless set.
func RoutingLabels(labels map[string]string, uid, title, severity, state string) map[string]string {
	out := maps.Clone(labels)
	if out == nil {
		out = map[string]string{}
	}
	if _, ok := out["severity"]; !ok && severity != "" {
		out["severity"] = severity
	}
	out["alertname"] = title
	out["pulsus_rule_uid"] = uid
	out["alertstate"] = "firing"
	out["pulsus_state"] = state
	return out
}

// simTree is the tree a simulation routes through: the draft (validated), or the routed or head
// version; it sets res.Version and res.Draft.
func (s *Service) simTree(ctx context.Context, tx *store.OrgTx, org core.OrgID, req SimRequest, live map[string]store.LiveContactPoint,
	res *SimResult) (*Compiled, error) {
	if req.Draft != nil {
		t, fe := ParseTree(req.Draft)
		if fe == nil {
			fe = Validate(t, func(uid string) bool { _, ok := live[uid]; return ok })
		}
		if fe != nil {
			return nil, &ValidationError{Fields: fe}
		}
		c, fe := Compile(t, 0)
		if fe != nil {
			return nil, &ValidationError{Fields: fe}
		}
		row, _, err := tx.PolicyHead(ctx)
		if err != nil {
			return nil, err
		}
		res.Version, res.Draft = row.Version, true
		return c, nil
	}
	v, err := tx.RoutedPolicyVersion(ctx)
	if err != nil {
		return nil, err
	}
	if req.Version == "head" {
		row, _, err := tx.PolicyHead(ctx)
		if err != nil {
			return nil, err
		}
		v = row.Version
	}
	res.Version = v
	return Load(ctx, tx, s.o.Cache, org, v)
}

// incidentPlaceholder is the simulator's group key of an incident node's match (#694 §3.2): the
// incident is known only at dispatch.
func incidentPlaceholder(ref string) string { return "r1|" + ref + "|@incident" }

// receiverOf resolves a reference to the contact point it names now.
func receiverOf(ref string, live map[string]store.LiveContactPoint) SimReceiver {
	r := SimReceiver{Ref: ref, Missing: true}
	for _, c := range live {
		if (ref == DefaultRef && c.Default) || (ref != DefaultRef && c.UID == ref) {
			uid, name := c.UID, c.Name
			r.UID, r.Name, r.Missing = &uid, &name, false
			break
		}
	}
	return r
}

// GroupTiming is one notification group a backtest's series route to: its group key and the
// timings of its route (#578 §3.4).
type GroupTiming struct {
	Key    string
	Timing Timing
}

// RouteSetsResult is the routing of a backtest's label sets: the version routed, the distinct
// groups in first-seen order, and Of[i], the indexes in Groups of set i's groups.
type RouteSetsResult struct {
	Version int64
	Groups  []GroupTiming
	Of      [][]int
}

// RuleGroupKey is the one group of every set at version 0: the interim route groups each rule's
// alerts by the rule (N9), and a backtest is one rule.
const RuleGroupKey = "rule"

// RouteSets routes each label set as the dispatcher would (#578 §3.4): through the routed version
// (Simulate's non-draft path), in one read-only snapshot transaction under the organisation's
// row-level security. Each distinct group key is one group, in first-seen order, with its route's
// timings. At version 0 every set is in the one group RuleGroupKey with the built-in root's
// timings.
func (s *Service) RouteSets(ctx context.Context, rc *core.RequestCtx, sets []map[string]string) (RouteSetsResult, error) {
	var res RouteSetsResult
	err := s.o.DB.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		v, err := tx.RoutedPolicyVersion(ctx)
		if err != nil {
			return err
		}
		c, err := Load(ctx, tx, s.o.Cache, rc.Org, v)
		if err != nil {
			return err
		}
		res = routeSets(c, v, sets)
		return nil
	})
	if err != nil {
		return RouteSetsResult{}, fmt.Errorf("policy: route sets: %w", err)
	}
	return res, nil
}

// routeSets is RouteSets over a compiled version v.
func routeSets(c *Compiled, v int64, sets []map[string]string) RouteSetsResult {
	res := RouteSetsResult{Version: v, Groups: []GroupTiming{}, Of: make([][]int, 0, len(sets))}
	if v == 0 {
		res.Groups = append(res.Groups, GroupTiming{Key: RuleGroupKey, Timing: c.root.node.Timing})
		for range sets {
			res.Of = append(res.Of, []int{0})
		}
		return res
	}
	index := map[string]int{}
	for _, labels := range sets {
		of := []int{}
		for _, m := range c.Route(labels).Matches {
			key := m.GroupKey
			if m.Incident {
				// One group per incident node's reference: a backtest cannot know the incidents.
				key = incidentPlaceholder(m.Ref)
			}
			i, ok := index[key]
			if !ok {
				i = len(res.Groups)
				index[key] = i
				res.Groups = append(res.Groups, GroupTiming{Key: key, Timing: m.Node.Timing})
			}
			if !slices.Contains(of, i) {
				of = append(of, i)
			}
		}
		res.Of = append(res.Of, of)
	}
	return res
}
