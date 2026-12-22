//go:build itest

package dispatch

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The owner-of-origin itests (#703, itest:route-owner-of-origin): O routes every alert by incident
// to the owner of the incident's origin entity, else of the alert's entity, else to fallback. The
// fake Owners (owner_test.go) is the ownership seam.

// ownerTree is O, its group interval shortened to a minute.
const ownerTree = `{"receiver":"fallback","groupBy":["@incident"],"ownerOfOrigin":true,"groupInterval":"1m","routes":[]}`

// ownerEnv is a henv routing ownerTree (or another tree) with contact points fallback and cp-a to
// cp-d, the fake Owners f (nil: Owners unset), a dispatcher, its leader and the incident grouper.
type ownerEnv struct {
	*henv
	f   *fakeOwners
	d   *Dispatcher
	reg *prometheus.Registry
	w   *twriter
	ig  *incGrouper
	t0  time.Time
}

// ownerOpts are newOwnerEnv's options.
type ownerOpts struct {
	tree     string
	hook     string // the contact points' receiver ("": the env's)
	noOwners bool   // Options.Owners unset
	env      []func(*envOptions)
}

func newOwnerEnv(t *testing.T, c storetest.Cluster, o ownerOpts) *ownerEnv {
	t.Helper()
	e := newEnv(t, c, o.env...)
	for _, n := range []string{"fallback", "cp-a", "cp-b", "cp-c", "cp-d"} {
		e.cp(t, e.org, n, n == "cp-a", func(c *notifytest.ContactPoint) {
			if o.hook != "" {
				c.Hook.URL = o.hook + "/" + n
			}
		})
	}
	oe := &ownerEnv{henv: e, f: newFakeOwners()}
	var owners Owners = oe.f
	if o.noOwners {
		owners = nil
	}
	oe.d, oe.reg = e.ownerDispatcher(t, owners)
	oe.w = e.leader(t)
	oe.ig = e.incGrouper(t, oe.w)
	oe.t0 = e.clock.Now()
	tree := o.tree
	if tree == "" {
		tree = ownerTree
	}
	e.route(t, oe.d, oe.w, e.org, tree)
	return oe
}

// ownerDispatcher is dispatcher with the ownership seam owners.
func (e *henv) ownerDispatcher(t *testing.T, owners Owners) (*Dispatcher, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	d, err := New(Options{DB: e.db, Clock: e.clock.Now, PublicURL: "https://dash.example.test", JobLifetime: 24 * time.Hour, Timing: tt,
		Logger: e.logger, Registerer: reg, Owners: owners, Budget: passBudget})
	if err != nil {
		t.Fatal(err)
	}
	return d, reg
}

// at moves the clock to t0 + off (never back).
func (o *ownerEnv) at(off time.Duration) time.Time {
	at := o.t0.Add(off)
	if at.After(o.clock.Now()) {
		o.clock.Set(at)
	}
	return at
}

// fire writes rule's series lh moving to to at t0 + off with the entity, then runs the grouper.
func (o *ownerEnv) fire(t *testing.T, rule uuid.UUID, lh byte, to string, off time.Duration, entity string) {
	t.Helper()
	at := o.at(off)
	o.fireI(t, o.org, rule, lh, to, at, entity)
	o.group(t, o.ig, o.w)
}

// origin writes a stage-1 origin result for incident n at t0 + off and runs the grouper.
func (o *ownerEnv) origin(t *testing.T, n int, unit, entity string, explained []string, off time.Duration) {
	t.Helper()
	at := o.at(off)
	incidentstest.WriteOrigin(t, o.tdb.SuperURL, o.org, o.incID(t, o.org, n), unit, entity, explained, at)
	o.clock.Set(at.Add(time.Millisecond))
	o.group(t, o.ig, o.w)
}

// deadline runs the grouper and one dispatch pass at t0 + off.
func (o *ownerEnv) deadline(t *testing.T, off time.Duration) {
	t.Helper()
	o.at(off)
	o.group(t, o.ig, o.w)
	o.pass(t, o.d, o.w)
}

// pages is the organisation's jobs as reason@contact point, in creation order.
func (o *ownerEnv) pages(t *testing.T) string {
	t.Helper()
	var out []string
	for _, j := range o.sent(t, o.org) {
		out = append(out, j.N.Reason+"@"+j.CP)
	}
	return strings.Join(out, " ")
}

// ownerKey is incident n's owner-of-origin group key under O.
func (o *ownerEnv) ownerKey(t *testing.T, n int) string {
	t.Helper()
	return policy.IncidentKey(policy.OwnerRef("fallback"), o.incID(t, o.org, n))
}

// groupState is the group's effective_ref and routing_entity_key ("-" for NULL).
func (o *ownerEnv) groupState(t *testing.T, key string) string {
	t.Helper()
	return o.q(`SELECT coalesce((SELECT coalesce(effective_ref, '-') || '|' || coalesce(routing_entity_key, '-') FROM notify_groups
		WHERE org_id = $1 AND group_key = $2), 'none')`, uuid.UUID(o.org), key)
}

// lineages is every lineage of the organisation as receiver uid:closed:superseded, by creation.
func (o *ownerEnv) lineages(t *testing.T) string {
	t.Helper()
	return o.q(`SELECT coalesce(string_agg(c.uid || ':' || (l.closed_at IS NOT NULL)::text || ':' || (l.superseded_at IS NOT NULL)::text, ' '
		ORDER BY (SELECT min(n.sent_at) FROM nflog n WHERE n.org_id = l.org_id AND n.lineage_id = l.id), l.id), '')
		FROM nflog_lineages l JOIN contact_points c ON c.org_id = l.org_id AND c.id = l.receiver WHERE l.org_id = $1`, uuid.UUID(o.org))
}

// waitPosts waits for n requests at /uid and returns how many there are after a quiet moment.
func (o *ownerEnv) waitPosts(t *testing.T, uid string, n int) int {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for o.posts(uid) < n {
		if time.Now().After(deadline) {
			t.Fatalf("%d requests at /%s after 30 s, want %d", o.posts(uid), uid, n)
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	return o.posts(uid)
}

// posts counts the receiver's requests at /uid.
func (o *ownerEnv) posts(uid string) int {
	n := 0
	for _, p := range o.rc.Posts() {
		if p.Path == "/"+uid {
			n++
		}
	}
	return n
}

// pageOwnerOnce is TestOwnerOfOriginPagesOwnerOnce's setup: e1 owned by cp-a; R1 {e1} opens
// incident 1, whose origin is e1 explaining e2; R2 {e2} joins it; the first deadline pages.
func pageOwnerOnce(t *testing.T, c storetest.Cluster) (*ownerEnv, uuid.UUID, uuid.UUID) {
	t.Helper()
	o := newOwnerEnv(t, c, ownerOpts{})
	o.f.set(o.org, "e1", "cp-a")
	r1, r2 := o.ruleT(t, o.org, "r1", "R1"), o.ruleT(t, o.org, "r2", "R2")
	o.fire(t, r1, 1, "firing", 0, "e1")
	o.origin(t, 1, "u", "e1", []string{"e2"}, 500*time.Millisecond)
	o.fire(t, r2, 2, "firing", 2*time.Second, "e2")
	if n := o.n(t, "SELECT count(*) FROM incident_alerts WHERE org_id = $1", uuid.UUID(o.org)); n != 2 {
		t.Fatalf("incident 1 has %d members, want R1 and R2", n)
	}
	o.deadline(t, 5*time.Second)
	o.deadline(t, 11*time.Second)
	return o, r1, r2
}

// TestOwnerOfOriginPagesOwnerOnce (ALR-073 acceptance 1, #703 §4.1): with e1 owned by cp-a, the
// incident of R1 {e1} and R2 {e2} (origin e1) is paged once, to cp-a only: one first job, the
// entity e1 frozen, the job gated (due_at infinity, gate_due_at set) on lineage A.
func TestOwnerOfOriginPagesOwnerOnce(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o, r1, r2 := pageOwnerOnce(t, c)
			js := o.sent(t, o.org)
			if len(js) != 1 || js[0].CP != "cp-a" || js[0].N.Reason != "first" || strings.Join(js[0].N.Firing, ",") != strings.Join(sortedFP(fp(r1, 1), fp(r2, 2)), ",") {
				t.Fatalf("jobs %s, want one first to cp-a with R1 and R2", summary(js))
			}
			key := o.ownerKey(t, 1)
			if js[0].N.GroupKey != key {
				t.Errorf("group key %s, want %s", js[0].N.GroupKey, key)
			}
			if got := o.groupState(t, key); got != "cp-a|e1" {
				t.Errorf("group effective_ref|routing_entity_key = %s, want cp-a|e1", got)
			}
			if got := o.q(`SELECT (j.due_at = 'infinity')::text || '|' || (j.gate_due_at IS NOT NULL)::text || '|' || (j.lineage_id = l.id)::text
				FROM delivery_jobs j, nflog_lineages l WHERE j.org_id = $1 AND l.org_id = $1`, uuid.UUID(o.org)); got != "true|true|true" {
				t.Errorf("the job's due_at infinity|gate_due_at set|lineage A = %s", got)
			}
			if n := o.waitPosts(t, "cp-a", 1); n != 1 || o.posts("fallback") != 0 {
				t.Errorf("requests: cp-a %d, fallback %d; want 1 and 0", n, o.posts("fallback"))
			}
			if v := counter(t, o.reg, "dash_alerting_owner_receiver_total", "source", "origin"); v != 1 {
				t.Errorf("owner_receiver{origin} = %v, want 1", v)
			}
		})
	}
}

// sortedReasons is the rows' reasons, sorted (a reset and the next first share a window).
func sortedReasons(rows []nrow) string {
	var out []string
	for _, r := range rows {
		out = append(out, r.Reason)
	}
	slices.Sort(out)
	return strings.Join(out, ",")
}

// sortedFP sorts fingerprints.
func sortedFP(fps ...string) []string { return slices.Sorted(slices.Values(fps)) }

// TestOwnerOfOriginOwnerChange (ALR-073 acceptance 2, #703 §4.1): the frozen entity's owner moves
// from cp-a to cp-b: lineage A gets its reset row, is closed and superseded in the same deadline;
// cp-b gets first with the current firing set, then new_alerts (R3 {e1}), then all_resolved;
// cp-a's deliveries stay 1.
func TestOwnerOfOriginOwnerChange(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o, r1, r2 := pageOwnerOnce(t, c)
			o.waitPosts(t, "cp-a", 1)
			o.f.set(o.org, "e1", "cp-b")
			o.deadline(t, 71*time.Second)
			if got := o.lineages(t); got != "cp-a:true:true cp-b:false:false" {
				t.Errorf("lineages %s, want A closed and superseded, B open", got)
			}
			if got := sortedReasons(o.nflog(t, o.org)); got != "first,first,reset" {
				t.Errorf("nflog %s, want first, reset, first", got)
			}
			r3 := o.ruleT(t, o.org, "r3", "R3")
			o.fire(t, r3, 3, "firing", 80*time.Second, "e1")
			o.deadline(t, 131*time.Second)
			o.fire(t, r1, 1, "normal", 140*time.Second, "e1")
			o.fire(t, r2, 2, "normal", 140*time.Second, "e2")
			o.fire(t, r3, 3, "normal", 140*time.Second, "e1")
			o.deadline(t, 191*time.Second)
			if got := o.pages(t); got != "first@cp-a first@cp-b new_alerts@cp-b all_resolved@cp-b" {
				t.Errorf("pages %s, want first@cp-a first@cp-b new_alerts@cp-b all_resolved@cp-b", got)
			}
			if n := o.waitPosts(t, "cp-b", 3); n != 3 || o.posts("cp-a") != 1 {
				t.Errorf("requests: cp-b %d, cp-a %d; want 3 and 1", n, o.posts("cp-a"))
			}
		})
	}
}

// TestOwnerOfOriginNoOwner (ALR-073 acceptance 3): with Owners unset, or no owner for the entity,
// the incident pages fallback first.
func TestOwnerOfOriginNoOwner(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, noOwners := range []bool{true, false} {
				o := newOwnerEnv(t, c, ownerOpts{noOwners: noOwners})
				r1 := o.ruleT(t, o.org, "r1", "R1")
				o.fire(t, r1, 1, "firing", 0, "e1")
				o.deadline(t, 11*time.Second)
				if got := o.pages(t); got != "first@fallback" {
					t.Errorf("Owners unset %v: pages %s, want first@fallback", noOwners, got)
				}
				if got := o.groupState(t, o.ownerKey(t, 1)); got != "fallback|e1" {
					t.Errorf("Owners unset %v: group state %s, want fallback|e1", noOwners, got)
				}
				if v := counter(t, o.reg, "dash_alerting_owner_receiver_total", "source", "route"); v != 1 {
					t.Errorf("Owners unset %v: owner_receiver{route} = %v, want 1", noOwners, v)
				}
				o.waitPosts(t, "fallback", 1)
			}
		})
	}
}

// TestOwnerOfOriginFallbackChain (#703 §4.1): (a) an origin e1 (owned by cp-a) set before the first
// page wins over the alert entity e2 (cp-b), and e1 is frozen; (b) an origin set after the first
// page (to cp-b by the alert entity) moves nothing; (c) an origin owned by a uid that is not live
// falls through to the alert entity; (d) a rule fallback group (no incident) pages the owner of
// its alert entity.
func TestOwnerOfOriginFallbackChain(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			owned := func(o *ownerEnv, e1 string) {
				o.f.set(o.org, "e1", e1)
				o.f.set(o.org, "e2", "cp-b")
			}
			// (a)
			o := newOwnerEnv(t, c, ownerOpts{})
			owned(o, "cp-a")
			r := o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r, 1, "firing", 0, "e2")
			o.origin(t, 1, "u", "e1", nil, time.Second)
			o.deadline(t, 11*time.Second)
			if got, st := o.pages(t), o.groupState(t, o.ownerKey(t, 1)); got != "first@cp-a" || st != "cp-a|e1" {
				t.Errorf("(a) pages %s state %s, want first@cp-a, cp-a|e1", got, st)
			}
			// (b)
			o = newOwnerEnv(t, c, ownerOpts{})
			owned(o, "cp-a")
			r, r2 := o.ruleT(t, o.org, "r1", "R1"), o.ruleT(t, o.org, "r2", "R2")
			o.fire(t, r, 1, "firing", 0, "e2")
			o.deadline(t, 11*time.Second)
			o.origin(t, 1, "u", "e1", []string{"e2"}, 20*time.Second)
			o.fire(t, r2, 2, "firing", 30*time.Second, "e2")
			o.deadline(t, 71*time.Second)
			if got, st := o.pages(t), o.groupState(t, o.ownerKey(t, 1)); got != "first@cp-b new_alerts@cp-b" || st != "cp-b|e2" {
				t.Errorf("(b) pages %s state %s, want first@cp-b new_alerts@cp-b, cp-b|e2", got, st)
			}
			if got := reasons(o.nflog(t, o.org), true); got != "first,new_alerts" {
				t.Errorf("(b) nflog %s, want no reset", got)
			}
			// (c)
			o = newOwnerEnv(t, c, ownerOpts{})
			owned(o, "gone")
			r = o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r, 1, "firing", 0, "e2")
			o.origin(t, 1, "u", "e1", nil, time.Second)
			o.deadline(t, 11*time.Second)
			if got, st := o.pages(t), o.groupState(t, o.ownerKey(t, 1)); got != "first@cp-b" || st != "cp-b|e2" {
				t.Errorf("(c) pages %s state %s, want first@cp-b, cp-b|e2", got, st)
			}
			// (d) The grouper never runs: past MaxHold the episode goes to its rule's fallback group.
			o = newOwnerEnv(t, c, ownerOpts{})
			owned(o, "cp-a")
			r = o.ruleT(t, o.org, "r1", "R1")
			o.fireI(t, o.org, r, 1, "firing", o.at(0), "e2")
			for _, off := range []time.Duration{time.Second, 30 * time.Second, 150 * time.Second, 151 * time.Second, 152 * time.Second} {
				o.at(off)
				o.pass(t, o.d, o.w)
			}
			fb := policy.RuleKey(policy.OwnerRef("fallback"), r)
			if got, st := o.pages(t), o.groupState(t, fb); got != "first@cp-b" || st != "cp-b|e2" {
				t.Errorf("(d) pages %s state %s (groups %v), want first@cp-b, cp-b|e2", got, st, o.groupKeys(t, o.org))
			}
		})
	}
}

// TestOwnerOfOriginMergeNoRepage (T16-042, #703 §4.1): incidents 1 (origin u1, e1 → cp-a) and 2
// (origin u, e2 → cp-b) are paged; incident 1's next origin (u, e9 → cp-c) merges incident 2 into
// it: no reset and no first anywhere. Then e1's owner moves to cp-d: exactly one reset and one first,
// to cp-d.
func TestOwnerOfOriginMergeNoRepage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o := newOwnerEnv(t, c, ownerOpts{})
			o.f.set(o.org, "e1", "cp-a")
			o.f.set(o.org, "e2", "cp-b")
			o.f.set(o.org, "e9", "cp-c")
			r1, r2 := o.ruleT(t, o.org, "r1", "R1"), o.ruleT(t, o.org, "r2", "R2")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.origin(t, 1, "u1", "e1", nil, 500*time.Millisecond)
			o.fire(t, r2, 2, "firing", time.Second, "e2")
			o.origin(t, 2, "u", "e2", nil, 1500*time.Millisecond)
			o.deadline(t, 12*time.Second)
			if got := o.pages(t); got != "first@cp-a first@cp-b" && got != "first@cp-b first@cp-a" {
				t.Fatalf("pages %s, want one first to cp-a and one to cp-b", got)
			}
			o.origin(t, 1, "u", "e9", nil, 20*time.Second)
			if got := o.q("SELECT coalesce(merged_into::text, '-') FROM incidents WHERE org_id = $1 AND number = 2", uuid.UUID(o.org)); got != o.incID(t, o.org, 1).String() {
				t.Fatalf("incident 2 merged into %s, want incident 1", got)
			}
			o.deadline(t, 72*time.Second)
			o.deadline(t, 132*time.Second)
			if got := reasons(o.nflog(t, o.org), true); got != "first,first" {
				t.Errorf("after the merge nflog %s, want no reset and no first", got)
			}
			o.f.set(o.org, "e1", "cp-d")
			o.deadline(t, 192*time.Second)
			rows := o.nflog(t, o.org)
			resets, firsts := 0, 0
			for _, r := range rows {
				switch r.Reason {
				case "reset":
					resets++
				case "first":
					firsts++
				}
			}
			if resets != 1 || firsts != 3 || !strings.HasSuffix(o.pages(t), "first@cp-d") {
				t.Errorf("after e1 → cp-d: %d resets, %d firsts, pages %s; want one reset and one first to cp-d", resets, firsts, o.pages(t))
			}
		})
	}
}

// TestOwnerOfOriginUnavailable (#703 §4.1, fail closed): (i) the view errors at the first page: the
// route's receiver (fallback) pages first; (ii) after cp-a was paged, the view times out: the
// recorded receiver is kept (new_alerts to cp-a, no reset).
func TestOwnerOfOriginUnavailable(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o := newOwnerEnv(t, c, ownerOpts{})
			o.f.set(o.org, "e1", "cp-a")
			o.f.setErr(errors.New("ownership unavailable"))
			r1 := o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			if got := o.pages(t); got != "first@fallback" {
				t.Errorf("(i) pages %s, want first@fallback", got)
			}
			if u, r := counter(t, o.reg, "dash_alerting_owner_view_unavailable_total", "reason", "error"), counter(t, o.reg,
				"dash_alerting_owner_receiver_total", "source", "route"); u < 1 || r != 1 {
				t.Errorf("(i) unavailable{error} %v, receiver{route} %v; want ≥ 1 and 1", u, r)
			}
			o = newOwnerEnv(t, c, ownerOpts{})
			o.f.set(o.org, "e1", "cp-a")
			r1, r2 := o.ruleT(t, o.org, "r1", "R1"), o.ruleT(t, o.org, "r2", "R2")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			o.f.set(o.org, "e1", "cp-b")
			o.f.setDelay(2 * time.Second)
			o.fire(t, r2, 2, "firing", 20*time.Second, "e1")
			o.deadline(t, 71*time.Second)
			if got := o.pages(t); got != "first@cp-a new_alerts@cp-a" {
				t.Errorf("(ii) pages %s, want first@cp-a new_alerts@cp-a (kept)", got)
			}
			if got := reasons(o.nflog(t, o.org), true); got != "first,new_alerts" {
				t.Errorf("(ii) nflog %s, want no reset", got)
			}
			if u, k := counter(t, o.reg, "dash_alerting_owner_view_unavailable_total", "reason", "timeout"), counter(t, o.reg,
				"dash_alerting_owner_receiver_total", "source", "kept"); u < 1 || k != 1 {
				t.Errorf("(ii) unavailable{timeout} %v, receiver{kept} %v; want ≥ 1 and 1", u, k)
			}
		})
	}
}

// TestOwnerEquivalentRefs (#703 §4.1): with @default (cp-a) as the route's receiver, owner cp-a and
// then no owner keep the lineage (same contact point, same revision); disabling cp-a's integration
// (a new revision) retires it, and enabling it again pages first on the enabled integration.
func TestOwnerEquivalentRefs(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o := newOwnerEnv(t, c, ownerOpts{tree: `{"groupBy":["@incident"],"ownerOfOrigin":true,"groupInterval":"1m","routes":[]}`})
			cpA := uuid.MustParse(o.q("SELECT id::text FROM contact_points WHERE uid = 'cp-a'"))
			rs := []uuid.UUID{o.ruleT(t, o.org, "r1", "R1"), o.ruleT(t, o.org, "r2", "R2"), o.ruleT(t, o.org, "r3", "R3")}
			o.fire(t, rs[0], 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			key := policy.IncidentKey(policy.OwnerRef(policy.DefaultRef), o.incID(t, o.org, 1))
			if got := o.groupState(t, key); got != "cp-a|e1" {
				t.Fatalf("@default: group state %s, want cp-a|e1", got)
			}
			o.f.set(o.org, "e1", "cp-a")
			o.fire(t, rs[1], 2, "firing", 20*time.Second, "e1")
			o.deadline(t, 71*time.Second)
			o.f.set(o.org, "e1", "")
			o.fire(t, rs[2], 3, "firing", 80*time.Second, "e1")
			o.deadline(t, 131*time.Second)
			if got := reasons(o.nflog(t, o.org), true); got != "first,new_alerts,new_alerts" {
				t.Fatalf("@default ↔ cp-a: nflog %s, want no reset", got)
			}
			rev := o.q("SELECT receiver_revision::text FROM contact_points WHERE id = $1", cpA)
			o.setDisabled(t, o.org, cpA, true)
			o.deadline(t, 191*time.Second)
			o.setDisabled(t, o.org, cpA, false)
			o.deadline(t, 251*time.Second)
			if got := reasons(o.nflog(t, o.org), true); got != "first,new_alerts,new_alerts,reset,first" {
				t.Errorf("integration change: nflog %s, want a reset then first", got)
			}
			if got := o.lineages(t); got != "cp-a:true:true cp-a:false:false" {
				t.Errorf("lineages %s, want the first closed and superseded, a new one open", got)
			}
			if got := o.q("SELECT receiver_revision::text FROM notify_groups WHERE group_key = $1", key); got == rev {
				t.Errorf("recorded receiver revision %s unchanged", got)
			}
			if got := o.q(`SELECT string_agg(DISTINCT integration_uid, ',') FROM delivery_jobs WHERE org_id = $1`, uuid.UUID(o.org)); got != "hook" {
				t.Errorf("jobs' integrations %s, want the enabled hook", got)
			}
		})
	}
}

// TestOwnerOfOriginTenancy (T11-003, #703 §4.3): organisation O's view names a uid that is live only
// in organisation P: O pages its fallback, and P gets no job.
func TestOwnerOfOriginTenancy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o := newOwnerEnv(t, c, ownerOpts{})
			o.cp(t, o.orgP, "p-only", false)
			o.f.set(o.org, "e1", "p-only")
			r1 := o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			if got := o.pages(t); got != "first@fallback" {
				t.Errorf("pages %s, want first@fallback", got)
			}
			if n := o.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1", uuid.UUID(o.orgP)); n != 0 {
				t.Errorf("%d jobs in P, want none", n)
			}
		})
	}
}
