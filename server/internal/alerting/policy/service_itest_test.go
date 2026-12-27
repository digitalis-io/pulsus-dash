//go:build itest

package policy_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

type env struct {
	tdb  *storetest.TestDB
	db   *store.Db
	svc  *policy.Service
	org  core.OrgID
	orgB core.OrgID
}

func newEnv(t *testing.T, c storetest.Cluster) *env {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db, err := store.Open(itestCtx(t), tdb.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	org := core.OrgID(uuid.MustParse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
	orgB, _ := core.NewOrgID()
	storetest.Exec(t, tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'Org B')", uuid.UUID(orgB))
	return &env{tdb: tdb, db: db, svc: policy.NewService(policy.Options{DB: db}), org: org, orgB: orgB}
}

func rc(org core.OrgID) *core.RequestCtx {
	return &core.RequestCtx{Org: org, Actor: core.LocalActor(), Principal: core.LocalPrincipal, RequestID: "itest"}
}

const savedTree = `{"groupBy":["team"],"groupWait":"500ms","groupInterval":"1h30m","repeatInterval":"2w","routes":[{"name":"db","matchers":[{"name":"team","op":"=","value":"db"}],"continue":true,"routes":[]}]}`

// TestPolicySaveAndGet (§3.4, T11-006): version 0 shows the built-in tree; a save writes version
// 1 and an audit event, kept as written (durations included) and read back byte-equal with the
// route ids; the same body again writes nothing; a stale If-Match is a conflict carrying the head;
// a save never writes dispatch_state.
func TestPolicySaveAndGet(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx := itestCtx(t)
			v, err := e.svc.Get(ctx, rc(e.org))
			if err != nil {
				t.Fatal(err)
			}
			b0, _ := json.Marshal(v.Tree)
			bb, _ := json.Marshal(policy.Builtin())
			if !v.BuiltIn || v.Version != 0 || v.Routed != 0 || string(b0) != string(bb) {
				t.Fatalf("version 0 = %+v %s", v, b0)
			}
			res, err := e.svc.Save(ctx, rc(e.org), 0, []byte(savedTree))
			if err != nil || !res.Changed || res.View.Version != 1 {
				t.Fatalf("save = %+v, %v", res, err)
			}
			v, err = e.svc.Get(ctx, rc(e.org))
			if err != nil {
				t.Fatal(err)
			}
			got, _ := json.Marshal(v.Tree)
			c1, _ := policy.Compile(v.Tree, 1)
			id := c1.Route(map[string]string{"team": "db"}).Matches[0].Node.ID
			want := strings.Replace(savedTree, `{"name":"db"`, `{"id":"`+id+`","name":"db"`, 1)
			if v.BuiltIn || v.Version != 1 || string(got) != want || v.UpdatedAt == nil || v.UpdatedBy == nil {
				t.Fatalf("get = %+v\n%s\nwant %s", v, got, want)
			}
			res, err = e.svc.Save(ctx, rc(e.org), 1, []byte(savedTree))
			if err != nil || res.Changed || res.View.Version != 1 {
				t.Fatalf("same body = %+v, %v", res, err)
			}
			_, err = e.svc.Save(ctx, rc(e.org), 0, []byte(`{"routes":[]}`))
			var ce *policy.ConflictError
			if !errors.As(err, &ce) || ce.Current.Version != 1 {
				t.Fatalf("stale save = %v", err)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_policies"); n != 1 {
				t.Errorf("%d versions, want 1", n)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE action = 'notification_policy.create'"); n != 1 {
				t.Errorf("%d create audits, want 1", n)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM dispatch_state"); n != 0 {
				t.Errorf("the save wrote dispatch_state")
			}
			_, err = e.svc.Save(ctx, rc(e.org), 1, []byte(`{"routes":[{"receiver":"nobody"}]}`))
			var ve *policy.ValidationError
			if !errors.As(err, &ve) || len(ve.Fields) != 1 || ve.Fields[0].Code != policy.CodeReceiver {
				t.Errorf("unknown receiver = %v", err)
			}
		})
	}
}

// TestPolicySaveConcurrent (§3.4): two first saves at once: one writes version 1, the other is a
// conflict.
func TestPolicySaveConcurrent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			var wg sync.WaitGroup
			errs := make([]error, 2)
			start := make(chan struct{})
			for i := range errs {
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-start
					_, errs[i] = e.svc.Save(itestCtx(t), rc(e.org), 0, []byte(`{"groupBy":["`+[]string{"na", "nb"}[i]+`"],"routes":[]}`))
				}()
			}
			close(start)
			wg.Wait()
			ok, conflicts := 0, 0
			for _, err := range errs {
				var ce *policy.ConflictError
				switch {
				case err == nil:
					ok++
				case errors.As(err, &ce):
					conflicts++
				default:
					t.Errorf("save: %v", err)
				}
			}
			if ok != 1 || conflicts != 1 {
				t.Errorf("%d saved, %d conflicts; want one of each", ok, conflicts)
			}
		})
	}
}

// TestPolicyRLS (T11-003): another organisation sees version 0 and no row of the first.
func TestPolicyRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			if _, err := e.svc.Save(itestCtx(t), rc(e.org), 0, []byte(savedTree)); err != nil {
				t.Fatal(err)
			}
			v, err := e.svc.Get(itestCtx(t), rc(e.orgB))
			if err != nil || v.Version != 0 || !v.BuiltIn {
				t.Fatalf("org B = %+v, %v", v, err)
			}
			if n := storetest.OrgQueryInt(t, e.tdb.AppURL, e.orgB, time.Time{}, "SELECT count(*) FROM notification_policies"); n != 0 {
				t.Errorf("org B sees %d policy rows", n)
			}
			if n := storetest.OrgQueryInt(t, e.tdb.AppURL, e.org, time.Time{}, "SELECT count(*) FROM notification_policies"); n != 1 {
				t.Errorf("org A sees %d policy rows", n)
			}
		})
	}
}

// TestPolicyGetSnapshot (review r2 #10): GET reads the head and the routed version in one snapshot:
// while saves and switches commit concurrently, every answer's tree is its version's and its routed
// version is never ahead of it.
func TestPolicyGetSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			dsp := storetest.OpenSession(t, e.tdb.SuperURL)
			dsp.String("SELECT set_config('pulsus.dispatcher', '2', false)")
			dsp.String("INSERT INTO dispatch_state (org_id, enabled_at) VALUES ($1, now()) RETURNING 'ok'", uuid.UUID(e.org))
			stop := make(chan struct{})
			var bad []string
			var reads int
			done := make(chan struct{})
			go func() {
				defer close(done)
				for {
					select {
					case <-stop:
						return
					default:
					}
					v, err := e.svc.Get(itestCtx(t), rc(e.org))
					if err != nil {
						bad = append(bad, err.Error())
						return
					}
					reads++
					want := "pulsus_rule_uid"
					if v.Version > 0 {
						want = "v" + strconv.FormatInt(v.Version, 10)
					}
					if v.Routed > v.Version || v.BuiltIn != (v.Version == 0) || v.Tree.GroupBy == nil || (*v.Tree.GroupBy)[0] != want {
						bad = append(bad, fmt.Sprintf("version %d routed %d builtIn %v tree %v", v.Version, v.Routed, v.BuiltIn, *v.Tree.GroupBy))
					}
				}
			}()
			for i := int64(1); i <= 40; i++ {
				if _, err := e.svc.Save(itestCtx(t), rc(e.org), i-1, []byte(`{"groupBy":["v`+strconv.FormatInt(i, 10)+`"],"routes":[]}`)); err != nil {
					t.Fatal(err)
				}
				dsp.String("UPDATE dispatch_state SET policy_version = $2 WHERE org_id = $1 RETURNING 'ok'", uuid.UUID(e.org), i)
			}
			close(stop)
			<-done
			if len(bad) > 0 {
				t.Errorf("%d of %d reads mixed snapshots, e.g. %s", len(bad), reads, bad[0])
			}
		})
	}
}

// TestPolicyRejectsNUL (review r4 #16): a route name with a NUL is refused by the save and by a
// draft simulation alike (policy.schema.invalid at /routes/0/name), and nothing is written.
func TestPolicyRejectsNUL(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			raw := []byte(`{"routes":[{"name":"a\u0000b"}]}`)
			want := []policy.FieldError{{Pointer: "/routes/0/name", Code: policy.CodeSchema}}
			_, err := e.svc.Save(itestCtx(t), rc(e.org), 0, raw)
			var ve *policy.ValidationError
			if !errors.As(err, &ve) || fmt.Sprint(ve.Fields) != fmt.Sprint(want) {
				t.Errorf("save = %v, want %v", err, want)
			}
			_, err = e.svc.Simulate(itestCtx(t), rc(e.org), policy.SimRequest{Labels: map[string]string{"a": "b"}, Draft: raw})
			if !errors.As(err, &ve) || fmt.Sprint(ve.Fields) != fmt.Sprint(want) {
				t.Errorf("draft simulation = %v, want %v", err, want)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_policies"); n != 0 {
				t.Errorf("%d versions written", n)
			}
		})
	}
}

// TestSimulateImpossibleRuleUID (review r5 #18): at version 0, a pulsus_rule_uid no rule can have
// (a NUL, another shape) is not looked up: the HTTP answer is 200 with groupKey null.
func TestSimulateImpossibleRuleUID(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := httptest.NewServer(gateway.New(gateway.Deps{Policies: e.svc, Org: e.org}))
			t.Cleanup(srv.Close)
			for _, uid := range []string{`a\u0000b`, `Not A Uid`} {
				resp, err := http.Post(srv.URL+"/api/dash/v1/alerting/routing/simulate", "application/json",
					strings.NewReader(`{"labels":{"alertname":"A","pulsus_rule_uid":"`+uid+`"}}`))
				if err != nil {
					t.Fatal(err)
				}
				var body struct {
					Version int64 `json:"version"`
					Matches []struct {
						GroupKey *string `json:"groupKey"`
					} `json:"matches"`
				}
				err = json.NewDecoder(resp.Body).Decode(&body)
				_ = resp.Body.Close()
				if err != nil || resp.StatusCode != 200 || body.Version != 0 || len(body.Matches) != 1 || body.Matches[0].GroupKey != nil {
					t.Errorf("uid %s: %d %+v (%v), want 200 with groupKey null", uid, resp.StatusCode, body, err)
				}
			}
		})
	}
}

// TestRouteSets (#578 §3.4): a backtest's label sets routed through the routed version: each
// distinct group once with its route's timings, and each set's groups; at version 0 every set is
// in the one group "rule" with the built-in root's timings.
func TestRouteSets(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx := itestCtx(t)
			sets := []map[string]string{{"team": "a", "alertname": "A"}, {"team": "a", "alertname": "B"}, {"team": "b", "alertname": "A"}}
			res, err := e.svc.RouteSets(ctx, rc(e.org), sets)
			b, _ := policy.Compile(policy.Builtin(), 0)
			root := b.Route(map[string]string{}).Matches[0].Node.Timing
			if err != nil || res.Version != 0 || len(res.Groups) != 1 || res.Groups[0].Key != "rule" || res.Groups[0].Timing != root ||
				fmt.Sprint(res.Of) != "[[0] [0] [0]]" {
				t.Fatalf("v0: %+v, %v", res, err)
			}
			tree := `{"groupBy":["team"],"groupWait":"30s","routes":[{"name":"a","matchers":[{"name":"team","op":"=","value":"a"}],"groupWait":"1m","routes":[]}]}`
			if _, err := e.svc.Save(ctx, rc(e.org), 0, []byte(tree)); err != nil {
				t.Fatal(err)
			}
			dsp := storetest.OpenSession(t, e.tdb.SuperURL)
			dsp.String("SELECT set_config('pulsus.dispatcher', '2', false)")
			dsp.String("INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), 1) RETURNING 'ok'", uuid.UUID(e.org))
			res, err = e.svc.RouteSets(ctx, rc(e.org), sets)
			if err != nil || res.Version != 1 || len(res.Groups) != 2 || fmt.Sprint(res.Of) != "[[0] [0] [1]]" ||
				res.Groups[0].Timing.GroupWait != time.Minute || res.Groups[1].Timing.GroupWait != 30*time.Second ||
				res.Groups[0].Key == res.Groups[1].Key {
				t.Fatalf("v1: %+v, %v", res, err)
			}
			// Another organisation's sets route through its own (built-in) version.
			if res, err := e.svc.RouteSets(ctx, rc(e.orgB), sets); err != nil || res.Version != 0 {
				t.Errorf("org B: %+v, %v", res, err)
			}
		})
	}
}

// treeOf is the organisation's head tree as stored (canonical JSON, without route ids).
func treeOf(t *testing.T, e *env, org core.OrgID) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, `SELECT coalesce((SELECT tree::text FROM notification_policies WHERE org_id = $1
		ORDER BY version DESC LIMIT 1), '')`, uuid.UUID(org))
}

// groupByOf is the groupBy of the route named name in the stored tree ("unset" when absent).
func groupByOf(t *testing.T, stored, name string) string {
	t.Helper()
	var tree struct {
		GroupBy *[]string `json:"groupBy"`
		Routes  []struct {
			Name    string    `json:"name"`
			GroupBy *[]string `json:"groupBy"`
		} `json:"routes"`
	}
	if err := json.Unmarshal([]byte(stored), &tree); err != nil {
		t.Fatalf("stored tree %s: %v", stored, err)
	}
	gb := tree.GroupBy
	if name != "" {
		gb = nil
		found := false
		for _, r := range tree.Routes {
			if r.Name == name {
				gb, found = r.GroupBy, true
			}
		}
		if !found {
			t.Fatalf("no route %s in %s", name, stored)
		}
	}
	if gb == nil {
		return "unset"
	}
	return strings.Join(*gb, ",")
}

// TestSaveNewRouteDefaultsIncident (#694 §3.2, ALR-074): with the editor's default, a save stores
// a route new to the head with groupBy unset as ["@incident"]; routes already in the head, the
// root and version 0 are untouched, and re-saving the result writes nothing.
func TestSaveNewRouteDefaultsIncident(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx := itestCtx(t)
			editor := policy.NewService(policy.Options{DB: e.db, IncidentDefault: true})
			// v1, saved as written (no default): A unset, C by job.
			v1 := `{"routes":[{"name":"A","matchers":[{"name":"team","op":"=","value":"a"}],"routes":[]},` +
				`{"name":"C","matchers":[{"name":"team","op":"=","value":"c"}],"groupBy":["job"],"routes":[]}]}`
			if _, err := e.svc.Save(ctx, rc(e.org), 0, []byte(v1)); err != nil {
				t.Fatal(err)
			}
			v2 := `{"routes":[{"name":"A","matchers":[{"name":"team","op":"=","value":"a"}],"routes":[]},` +
				`{"name":"C","matchers":[{"name":"team","op":"=","value":"c"}],"groupBy":["job"],"routes":[]},` +
				`{"name":"B","matchers":[{"name":"team","op":"=","value":"b"}],"routes":[]}]}`
			res, err := editor.Save(ctx, rc(e.org), 1, []byte(v2))
			if err != nil || !res.Changed || res.View.Version != 2 {
				t.Fatalf("v2 save = %+v, %v", res, err)
			}
			stored := treeOf(t, e, e.org)
			for name, want := range map[string]string{"A": "unset", "C": "job", "B": "@incident", "": "unset"} {
				if got := groupByOf(t, stored, name); got != want {
					t.Errorf("v2 route %q groupBy %s, want %s (%s)", name, got, want, stored)
				}
			}
			// Re-saving v2 as read (B now grouped by incident) writes nothing.
			res, err = editor.Save(ctx, rc(e.org), 2, []byte(stored))
			if err != nil || res.Changed || res.View.Version != 2 {
				t.Errorf("re-saving v2 = %+v, %v; want no write", res, err)
			}
			// A first save from version 0 (org B): the new route D and nothing else.
			res, err = editor.Save(ctx, rc(e.orgB), 0, []byte(`{"groupWait":"20s","routes":[{"name":"D","matchers":[{"name":"team","op":"=","value":"d"}],"routes":[]}]}`))
			if err != nil || !res.Changed || res.View.Version != 1 {
				t.Fatalf("first save = %+v, %v", res, err)
			}
			stored = treeOf(t, e, e.orgB)
			if got := groupByOf(t, stored, "D"); got != "@incident" {
				t.Errorf("first save: D groupBy %s, want @incident (%s)", got, stored)
			}
			if got := groupByOf(t, stored, ""); got != "unset" || !strings.Contains(stored, `"groupWait": "20s"`) {
				t.Errorf("first save: root %s, want as written (%s)", got, stored)
			}
		})
	}
}

// TestSimulateIncidentRoute (#694 §3.2, ALR-072): an incident node's match shows the placeholder
// group key r1|<ref>|@incident and no group labels: the incident is known only at dispatch.
func TestSimulateIncidentRoute(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx := itestCtx(t)
			if _, err := e.svc.Save(ctx, rc(e.org), 0, []byte(`{"groupBy":["@incident"],"routes":[]}`)); err != nil {
				t.Fatal(err)
			}
			res, err := e.svc.Simulate(ctx, rc(e.org), policy.SimRequest{Labels: map[string]string{"alertname": "A", "job": "api"}, Version: "head"})
			if err != nil || len(res.Matches) != 1 {
				t.Fatalf("simulate = %+v, %v", res, err)
			}
			m := res.Matches[0]
			if m.GroupKey == nil || *m.GroupKey != "r1|@default|@incident" || len(m.GroupLabels) != 0 {
				t.Errorf("match %+v, want groupKey r1|@default|@incident and no group labels", m)
			}
		})
	}
}

// TestSimulateModesUnchanged (#709 review r2 #7): the routed, head and draft modes and version 0
// answer as before SimulateTx was split out, and SimulateTx in a transaction is the routed mode.
func TestSimulateModesUnchanged(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx := itestCtx(t)
			labels := map[string]string{"team": "db", "alertname": "A", "pulsus_rule_uid": "no-such-rule"}
			sim := func(req policy.SimRequest) policy.SimResult {
				t.Helper()
				req.Labels = labels
				res, err := e.svc.Simulate(ctx, rc(e.org), req)
				if err != nil {
					t.Fatalf("simulate %+v: %v", req, err)
				}
				return res
			}
			tx := func() policy.SimResult {
				t.Helper()
				var res policy.SimResult
				err := e.db.TxWith(ctx, e.org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
					var err error
					res, err = e.svc.SimulateTx(ctx, tx, e.org, labels)
					return err
				})
				if err != nil {
					t.Fatalf("SimulateTx: %v", err)
				}
				return res
			}
			shape := func(r policy.SimResult) string {
				var b strings.Builder
				fmt.Fprintf(&b, "v%d draft=%v", r.Version, r.Draft)
				for _, m := range r.Matches {
					k := "<nil>"
					if m.GroupKey != nil {
						k = *m.GroupKey
					}
					fmt.Fprintf(&b, " [%s %v %s %s missing=%v]", m.RouteID, m.RoutePath, k, m.Receiver.Ref, m.Receiver.Missing)
				}
				return b.String()
			}
			// Version 0: the built-in root; an unknown rule uid has no legacy key.
			v0 := sim(policy.SimRequest{})
			if got := shape(v0); !strings.HasPrefix(got, "v0 draft=false [") || !strings.Contains(got, " <nil> ") || len(v0.Matches) != 1 {
				t.Errorf("version 0: %s", got)
			}
			if shape(tx()) != shape(v0) {
				t.Errorf("SimulateTx at version 0: %s, want %s", shape(tx()), shape(v0))
			}
			if _, err := e.svc.Save(ctx, rc(e.org), 0, []byte(savedTree)); err != nil {
				t.Fatal(err)
			}
			// The head is version 1; routing still reads version 0 until the dispatcher moves.
			if got := shape(sim(policy.SimRequest{Version: "head"})); !strings.HasPrefix(got, "v1 draft=false") || strings.Count(got, "[") < 2 {
				t.Errorf("head: %s", got)
			}
			if got := shape(sim(policy.SimRequest{})); got != shape(v0) {
				t.Errorf("routed before the move: %s, want %s", got, shape(v0))
			}
			if got := shape(sim(policy.SimRequest{Draft: []byte(savedTree)})); !strings.HasPrefix(got, "v1 draft=true") {
				t.Errorf("draft: %s", got)
			}
			dsp := storetest.OpenSession(t, e.tdb.SuperURL)
			dsp.String("SELECT set_config('pulsus.dispatcher', '2', false)")
			dsp.String("INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), 1) RETURNING 'ok'", uuid.UUID(e.org))
			routed := sim(policy.SimRequest{})
			if !strings.HasPrefix(shape(routed), "v1 draft=false") || shape(tx()) != shape(routed) {
				t.Errorf("routed v1 %s, SimulateTx %s", shape(routed), shape(tx()))
			}
		})
	}
}

// TestSimulateOwnerRoute (itest:route-owner-of-origin, ALR-072, #703 §3.2): O = {receiver:
// fallback, groupBy ["@incident"], ownerOfOrigin: true} is saved and read back with the flag; the
// simulator shows the match's ownerOfOrigin, the fallback as its receiver and the placeholder key
// r1|@owner:fallback|@incident; RouteSets keys the group the same way.
func TestSimulateOwnerRoute(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx := itestCtx(t)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at)
				VALUES ($1, gen_random_uuid(), 'fallback', 'Fallback', '[]', '{}', 1, now(), now())`, uuid.UUID(e.org))
			const o = `{"receiver":"fallback","groupBy":["@incident"],"ownerOfOrigin":true,"routes":[]}`
			if _, err := e.svc.Save(ctx, rc(e.org), 0, []byte(o)); err != nil {
				t.Fatal(err)
			}
			v, err := e.svc.Get(ctx, rc(e.org))
			if err != nil {
				t.Fatal(err)
			}
			if v.Tree.OwnerOfOrigin == nil || !*v.Tree.OwnerOfOrigin {
				t.Errorf("GET ownerOfOrigin = %v, want true", v.Tree.OwnerOfOrigin)
			}
			res, err := e.svc.Simulate(ctx, rc(e.org), policy.SimRequest{Labels: map[string]string{"alertname": "A", "entity_id": "e1"}, Version: "head"})
			if err != nil || len(res.Matches) != 1 {
				t.Fatalf("simulate = %+v, %v", res, err)
			}
			m := res.Matches[0]
			if !m.OwnerOfOrigin || m.Receiver.Ref != "fallback" || m.Receiver.UID == nil || *m.Receiver.UID != "fallback" || m.Receiver.Missing {
				t.Errorf("match ownerOfOrigin %v receiver %+v, want true and the live fallback", m.OwnerOfOrigin, m.Receiver)
			}
			if m.GroupKey == nil || *m.GroupKey != "r1|@owner:fallback|@incident" {
				t.Errorf("group key %v, want r1|@owner:fallback|@incident", m.GroupKey)
			}
			dsp := storetest.OpenSession(t, e.tdb.SuperURL)
			dsp.String("SELECT set_config('pulsus.dispatcher', '2', false)")
			dsp.String(`INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), 1) RETURNING 'ok'`, uuid.UUID(e.org))
			rs, err := e.svc.RouteSets(ctx, rc(e.org), []map[string]string{{"alertname": "A"}})
			if err != nil || len(rs.Groups) != 1 || rs.Groups[0].Key != "r1|@owner:fallback|@incident" {
				t.Errorf("route sets = %+v, %v, want the one group r1|@owner:fallback|@incident", rs, err)
			}
		})
	}
}
