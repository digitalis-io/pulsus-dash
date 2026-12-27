//go:build itest

package contacts_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The used-by itests (#635 §3.3, §3.4, ALR-063): the routes and rules that use a contact point,
// and the confirmed delete.

// scopedAuthz reads exactly the rules ids (owner team "").
type scopedAuthz struct{ ids []uuid.UUID }

func (a scopedAuthz) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	teams := make([]string, len(a.ids))
	return core.RuleSet{IDs: a.ids, OwnerTeams: teams}, nil
}

func (a scopedAuthz) RuleAllowed(_ context.Context, _ *core.RequestCtx, _ core.Permission, r core.RuleAuthzRef) (bool, error) {
	for _, id := range a.ids {
		if id == r.ID {
			return true, nil
		}
	}
	return false, nil
}

func (scopedAuthz) TeamRulesWritable(context.Context, *core.RequestCtx, string) (bool, error) {
	return false, nil
}

// Holds lets every route through: the tests ask about the rule and the board.
func (scopedAuthz) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

func (scopedAuthz) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return true, nil
}

// usedEnv is the env with a policy service and the rules of the used-by tests.
type usedEnv struct {
	*env
	pol *policy.Service
}

func newUsedEnv(t *testing.T, c storetest.Cluster) *usedEnv {
	t.Helper()
	e := newEnv(t, c, envOpts{})
	return &usedEnv{env: e, pol: policy.NewService(policy.Options{DB: e.svcDB})}
}

// rule inserts a live rule of org with title and the spec labels.
func (u *usedEnv) rule(t *testing.T, org core.OrgID, uid, title string, labels map[string]string) uuid.UUID {
	t.Helper()
	spec := map[string]any{"title": title, "severity": "warning"}
	if labels != nil {
		spec["labels"] = labels
	}
	sb, _ := json.Marshal(spec)
	id := uuid.New()
	storetest.Exec(t, u.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", uuid.UUID(org))
	storetest.Exec(t, u.tdb.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
		SELECT $1, $2, $3, f.id, gen_random_uuid(), $4, 'threshold', 1, 1, 0 FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`, uuid.UUID(org), id, uid, title)
	storetest.Exec(t, u.tdb.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
		VALUES ($1, $2, 1, $3::text::jsonb, 1, sha256(convert_to($3::text, 'UTF8')), 'local', 'ui')`, uuid.UUID(org), id, string(sb))
	return id
}

// route saves tree as org's next version and records it as routed (as a switch does).
func (u *usedEnv) route(t *testing.T, org core.OrgID, tree string) *policy.Compiled {
	t.Helper()
	rc := &core.RequestCtx{Org: org, Actor: core.LocalActor(), Principal: core.LocalPrincipal, RequestID: "itest"}
	v, err := u.pol.Get(itestCtx(t), rc)
	if err != nil {
		t.Fatal(err)
	}
	res, err := u.pol.Save(itestCtx(t), rc, v.Version, []byte(tree))
	if err != nil {
		t.Fatalf("save: %v", err)
	}
	conn := storetest.OpenSession(t, u.tdb.SuperURL)
	conn.String("SELECT set_config('pulsus.dispatcher', '3', false)")
	conn.String(`INSERT INTO dispatch_state (org_id, enabled_at, policy_version, switched_at) VALUES ($1, now(), $2, now())
		ON CONFLICT (org_id) DO UPDATE SET policy_version = EXCLUDED.policy_version RETURNING 1`, uuid.UUID(org), res.View.Version)
	c, fe := policy.Compile(res.View.Tree, res.View.Version)
	if fe != nil {
		t.Fatal(fe)
	}
	return c
}

// observed records rule as placed at route (rule_routes).
func (u *usedEnv) observed(t *testing.T, org core.OrgID, rule uuid.UUID, route string) {
	t.Helper()
	storetest.Exec(t, u.tdb.SuperURL, "INSERT INTO rule_routes (org_id, rule_id, route_id, seen_at) VALUES ($1, $2, $3, now())", uuid.UUID(org), rule, route)
}

// usedBy reads the contact point's used-by through srv.
func (u *usedEnv) usedBy(t *testing.T, srv *httptest.Server, uid string) policy.UsedBy {
	t.Helper()
	r := u.call(t, srv, http.MethodGet, cpRoute+"/"+uid+"/used-by", "")
	if r.status != http.StatusOK {
		t.Fatalf("used-by %s: %d %s", uid, r.status, r.raw)
	}
	var ub policy.UsedBy
	if err := json.Unmarshal(r.raw, &ub); err != nil {
		t.Fatal(err)
	}
	return ub
}

// scopedServer serves the gateway over a contact point service whose caller reads ids only.
func (u *usedEnv) scopedServer(t *testing.T, ids []uuid.UUID) *httptest.Server {
	t.Helper()
	svc := contacts.New(u.svcDB, secrets.New(u.svcDB, u.ring, u.logger), u.logger, true, nil).WithAuthz(scopedAuthz{ids: ids})
	srv := httptest.NewServer(gateway.New(gateway.Deps{Logger: u.logger, ContactPoints: svc, Org: u.org}))
	t.Cleanup(srv.Close)
	return srv
}

// xRoutes is a tree with three routes to cp-x (team a, b, c) and the default elsewhere.
const xRoutes = `{"receiver":"cp-d","routes":[
	{"name":"a","matchers":[{"name":"team","op":"=","value":"a"}],"receiver":"cp-x"},
	{"name":"b","matchers":[{"name":"team","op":"=","value":"b"}],"receiver":"cp-x"},
	{"name":"c","matchers":[{"name":"team","op":"=","value":"c"}],"receiver":"cp-x"}]}`

// seed41 creates cp-d and cp-x, routes xRoutes, 30 rules observed at the three routes and 11
// unfired rules whose spec sets team; it returns the 41 ids.
func (u *usedEnv) seed41(t *testing.T) []uuid.UUID {
	t.Helper()
	u.create(t, newCP("cp-d", 5, map[string]any{"url": value("https://hook.example.test/d")}))
	u.create(t, newCP("cp-x", 5, map[string]any{"url": value("https://hook.example.test/x")}))
	c := u.route(t, u.org, xRoutes)
	var ids []uuid.UUID
	nodes := xNodeIDs(t, c)
	for i := range 30 {
		id := u.rule(t, u.org, fmt.Sprintf("fired-%02d", i), fmt.Sprintf("Fired %d", i), nil)
		u.observed(t, u.org, id, nodes[i%3])
		ids = append(ids, id)
	}
	for i := range 11 {
		ids = append(ids, u.rule(t, u.org, fmt.Sprintf("unfired-%02d", i), fmt.Sprintf("Unfired %d", i),
			map[string]string{"team": []string{"a", "b", "c"}[i%3]}))
	}
	return ids
}

// xNodeIDs are the ids of xRoutes' three routes.
func xNodeIDs(t *testing.T, c *policy.Compiled) []string {
	t.Helper()
	tr := c.Route(map[string]string{"team": "a"})
	a := tr.Matches[0].Node.ID
	b := c.Route(map[string]string{"team": "b"}).Matches[0].Node.ID
	cc := c.Route(map[string]string{"team": "c"}).Matches[0].Node.ID
	return []string{a, b, cc}
}

func bases(ub policy.UsedBy) map[string]int {
	out := map[string]int{}
	for _, r := range ub.Rules {
		out[r.Basis]++
	}
	return out
}

// TestUsedByThreeRoutes41Rules (itest:contact-point-used-by, ALR-063 acceptance): a contact point
// three routes name and 41 rules use (30 observed, 11 predicted) lists all of them, complete; it
// is not deletable.
func TestUsedByThreeRoutes41Rules(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			u := newUsedEnv(t, c)
			u.seed41(t)
			ub := u.usedBy(t, u.srv, "cp-x")
			if len(ub.Routes) != 3 || ub.RulesTotal != 41 || len(ub.Rules) != 41 || ub.Scope != "all" || !ub.Complete || ub.Deletable ||
				!strings.HasPrefix(ub.Digest, "sha256:") {
				t.Fatalf("used-by: %d routes, %d of %d rules, scope %s, complete %v, deletable %v, digest %s", len(ub.Routes), len(ub.Rules),
					ub.RulesTotal, ub.Scope, ub.Complete, ub.Deletable, ub.Digest)
			}
			if b := bases(ub); b[policy.BasisObserved] != 30 || b[policy.BasisPredicted] != 11 {
				t.Errorf("bases %v, want 30 observed and 11 predicted", b)
			}
			for _, r := range ub.Routes {
				if !r.Explicit || r.ViaDefault || len(r.Versions) == 0 {
					t.Errorf("route %+v: want explicit, not via default, with its versions", r)
				}
			}
			if ub.Groups == nil {
				t.Errorf("an organisation-wide caller gets no group count")
			}
		})
	}
}

// TestUsedByDynamicLabel (plan review r2 #5): unfired rules reach cp-x only through labels the
// rule's spec does not fix: the series' team, the severity (the rule's default is warning, the
// route wants page) and pulsus_state: each possible, the answer incomplete; a rule whose spec sets
// team ops and severity warning never reaches cp-x.
func TestUsedByDynamicLabel(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			u := newUsedEnv(t, c)
			u.create(t, newCP("cp-d", 5, map[string]any{"url": value("https://hook.example.test/d")}))
			u.create(t, newCP("cp-b", 5, map[string]any{"url": value("https://hook.example.test/b")}))
			u.create(t, newCP("cp-x", 5, map[string]any{"url": value("https://hook.example.test/x")}))
			u.route(t, u.org, `{"receiver":"cp-d","routes":[
				{"name":"sev","matchers":[{"name":"severity","op":"=","value":"page"}],"receiver":"cp-x"},
				{"name":"ops","matchers":[{"name":"team","op":"=","value":"ops"}],"receiver":"cp-b"},
				{"name":"pay","matchers":[{"name":"team","op":"=","value":"pay"}],"receiver":"cp-x"},
				{"name":"nodata","matchers":[{"name":"pulsus_state","op":"=","value":"nodata"}],"receiver":"cp-x"}]}`)
			u.rule(t, u.org, "by-team", "By team", nil)
			u.rule(t, u.org, "by-sev", "By severity", map[string]string{"team": "other"})
			u.rule(t, u.org, "by-state", "By state", map[string]string{"team": "other2"})
			u.rule(t, u.org, "excluded", "Excluded", map[string]string{"team": "ops", "severity": "warning"})
			ub := u.usedBy(t, u.srv, "cp-x")
			got := map[string]string{}
			for _, r := range ub.Rules {
				got[r.UID] = r.Basis
			}
			want := map[string]string{"by-team": policy.BasisPossible, "by-sev": policy.BasisPossible, "by-state": policy.BasisPossible}
			if fmt.Sprint(got) != fmt.Sprint(want) || ub.Complete || ub.PossibleRules != 3 {
				t.Errorf("rules %v (possible %d, complete %v), want %v, incomplete", got, ub.PossibleRules, ub.Complete, want)
			}
		})
	}
}

// TestUsedByScopes (plan review r2 #8, T16-036): caller B reads 10 of the 41 rules: B sees 10,
// scope readable, incomplete, no group count, and the same digest after 5 rules B cannot read are
// added; caller A sees 46. B's delete is 403, A's 428.
func TestUsedByScopes(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			u := newUsedEnv(t, c)
			ids := u.seed41(t)
			b := u.scopedServer(t, ids[:10])
			before := u.usedBy(t, b, "cp-x")
			for i := range 5 {
				u.rule(t, u.org, fmt.Sprintf("hidden-%d", i), fmt.Sprintf("Hidden %d", i), map[string]string{"team": "a"})
			}
			ub := u.usedBy(t, b, "cp-x")
			if len(ub.Rules) != 10 || ub.RulesTotal != 10 || ub.Scope != "readable" || ub.Complete || ub.Groups != nil {
				t.Errorf("B: %d rules (total %d), scope %s, complete %v, groups %v", len(ub.Rules), ub.RulesTotal, ub.Scope, ub.Complete, ub.Groups)
			}
			if ub.Digest != before.Digest {
				t.Errorf("B's digest changed with rules B cannot read: %s → %s", before.Digest, ub.Digest)
			}
			if a := u.usedBy(t, u.srv, "cp-x"); a.RulesTotal != 46 || len(a.Rules) != 46 {
				t.Errorf("A sees %d rules (total %d), want 46", len(a.Rules), a.RulesTotal)
			}
			if r := u.call(t, b, http.MethodDelete, cpRoute+"/cp-x", "", "If-Match", `"1"`); r.status != http.StatusForbidden ||
				!strings.Contains(string(r.raw), policy.ReasonOrgWide) {
				t.Errorf("B's delete: %d %s, want 403 %s", r.status, r.raw, policy.ReasonOrgWide)
			}
			if r := u.do(t, http.MethodDelete, cpRoute+"/cp-x", "", "If-Match", `"1"`); r.status != http.StatusPreconditionRequired {
				t.Errorf("A's delete: %d %s, want 428", r.status, r.raw)
			}
		})
	}
}

// TestDeleteNeedsConfirm (ALR-063 acceptance): the delete of the 3-route, 41-rule contact point
// without confirm is 428 with what uses it; with a stale digest 409 used_by_changed; with the
// current one the in-use trigger's 409 contact_point_in_use; once the routes are re-pointed and
// switched (no group names it), a plain delete is 204.
func TestDeleteNeedsConfirm(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			u := newUsedEnv(t, c)
			u.seed41(t)
			r := u.do(t, http.MethodDelete, cpRoute+"/cp-x", "", "If-Match", `"1"`)
			if r.status != http.StatusPreconditionRequired {
				t.Fatalf("no confirm: %d %s, want 428", r.status, r.raw)
			}
			var body struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
				UsedBy policy.UsedBy `json:"usedBy"`
			}
			if err := json.Unmarshal(r.raw, &body); err != nil {
				t.Fatal(err)
			}
			if body.Error.Code != policy.ReasonConfirm || len(body.UsedBy.Routes) != 3 || len(body.UsedBy.Rules) != 41 {
				t.Errorf("428 body: code %s, %d routes, %d rules", body.Error.Code, len(body.UsedBy.Routes), len(body.UsedBy.Rules))
			}
			stale := "sha256:" + strings.Repeat("0", 64)
			if r := u.do(t, http.MethodDelete, cpRoute+"/cp-x?confirm="+stale, "", "If-Match", `"1"`); r.status != http.StatusConflict ||
				!strings.Contains(string(r.raw), policy.ReasonChanged) {
				t.Errorf("stale confirm: %d %s, want 409 %s", r.status, r.raw, policy.ReasonChanged)
			}
			if r := u.do(t, http.MethodDelete, cpRoute+"/cp-x?confirm="+body.UsedBy.Digest, "", "If-Match", `"1"`); r.status != http.StatusConflict ||
				!strings.Contains(string(r.raw), "contact_point_in_use") {
				t.Errorf("current confirm: %d %s, want 409 contact_point_in_use", r.status, r.raw)
			}
			u.route(t, u.org, `{"receiver":"cp-d","routes":[]}`)
			if r := u.do(t, http.MethodDelete, cpRoute+"/cp-x", "", "If-Match", `"1"`); r.status != http.StatusNoContent {
				t.Errorf("after re-pointing: %d %s, want 204", r.status, r.raw)
			}
		})
	}
}

// TestUsedByDefault (ALR-063, plan review r6 #1): the default contact point is used by the root
// (no receiver), its two inheriting children and an owner-of-origin route (@owner:@default) with
// its 4 observed rules, in used-by and in the 428; an organisation at version 0 lists the built-in
// root.
func TestUsedByDefault(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			u := newUsedEnv(t, c)
			u.create(t, cp{UID: "cp-x", Name: "Default", IsDefault: true, Integrations: []map[string]any{hook("a1", map[string]any{"url": value("https://hook.example.test/x")})}})
			u.create(t, newCP("cp-b", 5, map[string]any{"url": value("https://hook.example.test/b")}))
			comp := u.route(t, u.org, `{"routes":[
				{"name":"a","matchers":[{"name":"team","op":"=","value":"a"}]},
				{"name":"b","matchers":[{"name":"team","op":"=","value":"b"}]},
				{"name":"own","matchers":[{"name":"team","op":"=","value":"o"}],"groupBy":["@incident"],"ownerOfOrigin":true},
				{"name":"other","matchers":[{"name":"team","op":"=","value":"z"}],"receiver":"cp-b"}]}`)
			own := comp.Route(map[string]string{"team": "o"}).Matches[0].Node.ID
			for i := range 4 {
				u.observed(t, u.org, u.rule(t, u.org, "own-"+strconv.Itoa(i), "Own "+strconv.Itoa(i), map[string]string{"team": "o"}), own)
			}
			check := func(what string, ub policy.UsedBy) {
				t.Helper()
				ownListed := false
				for _, r := range ub.Routes {
					if !r.ViaDefault {
						t.Errorf("%s: route %s not via the default", what, r.RouteID)
					}
					ownListed = ownListed || r.RouteID == own
				}
				observedOwn := 0
				for _, r := range ub.Rules {
					if r.Basis == policy.BasisObserved && len(r.RouteIDs) == 1 && r.RouteIDs[0] == own {
						observedOwn++
					}
				}
				if len(ub.Routes) != 4 || !ownListed || observedOwn != 4 {
					t.Errorf("%s: %d routes (owner listed %v), %d rules observed at the owner route; want 4, true, 4", what, len(ub.Routes), ownListed, observedOwn)
				}
			}
			check("used-by", u.usedBy(t, u.srv, "cp-x"))
			r := u.do(t, http.MethodDelete, cpRoute+"/cp-x", "", "If-Match", `"1"`)
			var body struct {
				UsedBy policy.UsedBy `json:"usedBy"`
			}
			if err := json.Unmarshal(r.raw, &body); err != nil || r.status != http.StatusPreconditionRequired {
				t.Fatalf("delete: %d %s", r.status, r.raw)
			}
			check("428", body.UsedBy)

			// Version 0: the built-in root.
			p, _ := core.NewOrgID()
			storetest.Exec(t, u.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'v0', 'v0')", uuid.UUID(p))
			srv := httptestServer(t, u.env, p)
			if r := u.call(t, srv, http.MethodPost, cpRoute, cp{UID: "cp-y", Name: "Y", IsDefault: true,
				Integrations: []map[string]any{hook("a1", map[string]any{"url": value("https://hook.example.test/y")})}}.json(t)); r.status != http.StatusCreated {
				t.Fatalf("create in v0: %d %s", r.status, r.raw)
			}
			builtin, _ := policy.Compile(policy.Builtin(), 0)
			ub := u.usedBy(t, srv, "cp-y")
			if len(ub.Routes) != 1 || ub.Routes[0].RouteID != builtin.Root().ID || !ub.Routes[0].ViaDefault {
				t.Errorf("v0: routes %+v, want the built-in root via the default", ub.Routes)
			}
		})
	}
}

// listed is the list route's items by uid, through srv.
func (u *usedEnv) listed(t *testing.T, srv *httptest.Server) map[string]map[string]any {
	t.Helper()
	r := u.call(t, srv, http.MethodGet, cpRoute, "")
	if r.status != http.StatusOK {
		t.Fatalf("list: %d %s", r.status, r.raw)
	}
	var body struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(r.raw, &body); err != nil {
		t.Fatal(err)
	}
	out := map[string]map[string]any{}
	for _, it := range body.Items {
		uid, _ := it["uid"].(string)
		out[uid] = it
	}
	return out
}

// TestListRouteCountAndManaged (#763 §3.1, ALR-063): the list gives each point's route count (3 of
// three routes, 0 unused) and managedBy only on the provisioned point, in the list and the read;
// nothing crosses organisations.
func TestListRouteCountAndManaged(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			u := newUsedEnv(t, c)
			u.create(t, newCP("cp-d", 5, map[string]any{"url": value("https://hook.example.test/d")}))
			u.create(t, newCP("cp-x", 5, map[string]any{"url": value("https://hook.example.test/x")}))
			u.create(t, newCP("cp-unused", 5, map[string]any{"url": value("https://hook.example.test/u")}))
			u.route(t, u.org, xRoutes)
			if st, _, err := u.provision(t, u.takeLease(t), &contacts.HeartbeatSpec{URL: hbURL, Token: hbToken}); err != nil || st != core.DeploymentProvisioned {
				t.Fatalf("provision: %v %v", st, err)
			}
			items := u.listed(t, u.srv)
			for uid, want := range map[string]float64{"cp-x": 3, "cp-d": 1, "cp-unused": 0, core.DeploymentHeartbeatUID: 0} {
				if got := items[uid]["routeCount"]; got != want {
					t.Errorf("%s: routeCount %v, want %v", uid, got, want)
				}
				wantManaged := uid == core.DeploymentHeartbeatUID
				if m, ok := items[uid]["managedBy"]; ok != wantManaged || (ok && m != core.DeploymentHeartbeatOwner) {
					t.Errorf("%s: list managedBy %v (present %v), want present %v", uid, m, ok, wantManaged)
				}
				r := u.do(t, http.MethodGet, cpRoute+"/"+uid, "")
				if m, ok := r.body["managedBy"]; ok != wantManaged || (ok && m != core.DeploymentHeartbeatOwner) {
					t.Errorf("%s: managedBy %v (present %v), want present %v", uid, m, ok, wantManaged)
				}
			}
			// Another organisation with a point of the same uid: no routes of the first.
			p, _ := core.NewOrgID()
			storetest.Exec(t, u.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'other', 'other')", uuid.UUID(p))
			srv := httptestServer(t, u.env, p)
			if r := u.call(t, srv, http.MethodPost, cpRoute, newCP("cp-x", 5, map[string]any{"url": value("https://hook.example.test/o")}).json(t)); r.status != http.StatusCreated {
				t.Fatalf("create in other: %d %s", r.status, r.raw)
			}
			other := u.listed(t, srv)
			if len(other) != 1 || other["cp-x"]["routeCount"] != float64(0) {
				t.Errorf("the other organisation lists %v, want cp-x alone with 0 routes", other)
			}
		})
	}
}

// TestListWithoutPolicy (#763 §3.1): a policy version that does not parse costs the list only its
// route counts, with one log line; the rule editor needs the list.
func TestListWithoutPolicy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			u := newUsedEnv(t, c)
			u.create(t, newCP("cp-d", 5, map[string]any{"url": value("https://hook.example.test/d")}))
			u.create(t, newCP("cp-x", 5, map[string]any{"url": value("https://hook.example.test/x")}))
			u.route(t, u.org, xRoutes)
			if got := u.listed(t, u.srv)["cp-x"]["routeCount"]; got != float64(3) {
				t.Errorf("before: routeCount %v, want 3", got)
			}
			storetest.Exec(t, u.tdb.SuperURL, "ALTER TABLE notification_policies DISABLE TRIGGER USER")
			storetest.Exec(t, u.tdb.SuperURL, `UPDATE notification_policies SET tree = '{"nope":1}'::jsonb WHERE org_id = $1`, uuid.UUID(u.org))
			// A fresh service: the first one's cache holds the compiled version.
			srv := u.server(t, contacts.New(u.svcDB, secrets.New(u.svcDB, u.ring, u.logger), u.logger, true, nil))
			items := u.listed(t, srv)
			if len(items) != 2 {
				t.Fatalf("listed %d points, want 2", len(items))
			}
			for uid, it := range items {
				if n, ok := it["routeCount"]; ok {
					t.Errorf("%s: routeCount %v with an unreadable policy", uid, n)
				}
			}
			if n := strings.Count(string(u.logs.Bytes()), "contact point route counts"); n != 1 {
				t.Errorf("%d log lines, want 1", n)
			}
		})
	}
}
