//go:build itest

package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/annotations"
	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	boardsvc "github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/retention"
	"github.com/digitalis-io/pulsus-dash/server/internal/savedqueries"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// rolesEnv is a server with sign-in, one user for each role with a session, real boards, rules and annotations, and a
// PulsusDB that only counts.
type rolesEnv struct {
	*authEnv
	h        http.Handler
	sessions map[string]string // a role's cookie; "" for nobody
	users    map[string]core.User

	mu     sync.Mutex
	pulsus []string // what reached PulsusDB: method, path and headers
}

func rolesClusters(t *testing.T, f func(t *testing.T, e *rolesEnv)) {
	authClusters(t, func(a *authEnv) {
		e := &rolesEnv{authEnv: a, sessions: map[string]string{"": ""}, users: map[string]core.User{core.RoleAdmin: a.ada, core.RoleViewer: a.vic}}
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			e.mu.Lock()
			e.pulsus = append(e.pulsus, fmt.Sprint(r.Method, " ", r.URL, " ", r.Header, " ", string(b)))
			e.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"success","data":[]}`))
		}))
		a.t.Cleanup(up.Close)
		ctx := context.Background()
		db, err := store.Open(ctx, a.tdb.AppURL, 8)
		if err != nil {
			a.t.Fatal(err)
		}
		a.t.Cleanup(db.Close)
		log := slog.New(slog.DiscardHandler)
		bs := boardsvc.New(db, nil)
		pol, err := redact.NewLoader(redact.LoaderOptions{})
		if err != nil {
			a.t.Fatal(err)
		}
		view := func(ctx context.Context) (core.BootstrapView, error) {
			v, err := db.BootstrapView(ctx)
			for i := range v.Bindings {
				v.Bindings[i].DatasourceURL = up.URL
			}
			return v, err
		}
		e.h = New(Deps{Logger: log, Auth: a.svc, Refused: a.gather.Note, Leavers: bs, AuditLog: auditlog.New(db, pol), Retention: retention.New(db, nil, nil), Org: a.org, Bootstrap: view, Boards: bs, Folders: bs, BoardHistory: bs, SavedQueries: savedqueries.New(db, nil), Now: time.Now, PulsusDB: pulsusdb.New(pulsusdb.Options{Logger: log}),
			AlertRules: rules.New(db, nil), Annotations: annotations.New(db), AlertFeed: feed.New(feed.Options{RuleRead: core.AllRuleIDsReadable})})
		for role, name := range map[string]string{core.RoleResponder: "Rae Stone", core.RoleEditor: "Edie Falk"} {
			u, err := a.svc.AddUser(ctx, core.Actor{Kind: core.ActorSystem}, auth.NewUser{Email: role + "@example.org", Name: name, Role: role, Password: vicPass}, "")
			if err != nil {
				a.t.Fatal(err)
			}
			e.users[role] = u
		}
		a.turn(true)
		for role, u := range e.users {
			pass := vicPass
			if role == core.RoleAdmin {
				pass = adaPass
			}
			jar := map[string]string{}
			if r := a.send(jar, "POST", authPasswordPath, signInBody(u.Email, pass)); r.status != 200 {
				a.t.Fatalf("%s can't sign in: %d", role, r.status)
			}
			e.sessions[role] = jar[sessionCookie]
		}
		f(a.t, e)
	})
}

// call sends a request as role with a body; nil is none.
func (e *rolesEnv) call(role, method, path string, body io.Reader, kv ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, body)
	if s := e.sessions[role]; s != "" {
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: s}) //nolint:gosec // a request's cookie has no flags
	}
	for i := 0; i+1 < len(kv); i += 2 {
		r.Header.Set(kv[i], kv[i+1])
	}
	w := httptest.NewRecorder()
	e.h.ServeHTTP(w, r)
	w.Header().Del("X-Request-Id")
	return w
}

func (e *rolesEnv) must(role, method, path, body string, status int, kv ...string) map[string]any {
	e.t.Helper()
	w := e.call(role, method, path, strings.NewReader(body), kv...)
	if w.Code != status {
		e.t.Fatalf("%s %s as %s: %d %s, want %d", method, path, role, w.Code, w.Body, status)
	}
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return out
}

func (e *rolesEnv) reached() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.pulsus)
}

// rows is what a write would change.
func (e *rolesEnv) rows() string {
	return storetest.QueryString(e.t, e.tdb.SuperURL, `SELECT concat_ws(' ', (SELECT count(*) FROM audit_events), (SELECT count(*) FROM board_versions), (SELECT count(*) FROM folders),
		(SELECT count(*) FROM alert_rule_versions), (SELECT count(*) FROM annotations), (SELECT count(*) FROM stars), (SELECT count(*) FROM recent_views))`)
}

// itest:rbac-builtin-roles (#60, ENT-003, T06-023): every route, signed out and as each role, with plain parameters and
// with an encoded slash in them. Who may not call it gets the same refusal whatever the request names; its body isn't
// read, nothing is written, and nothing reaches PulsusDB. Who may gets past the check.
func TestRolesEveryRoute(t *testing.T) {
	want := routeRoles(t)
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		routes := registered(t, e.h)
		if len(routes) != len(want) {
			t.Errorf("%d routes, %d in the table", len(routes), len(want))
		}
		before, passed := e.rows(), 0
		for route := range routes {
			who := want[route]
			for _, role := range append([]string{""}, core.Roles...) {
				answers := map[string]bool{}
				for _, v := range []string{"x1", "a%2Fb", "%2e%2e", "a%252Fb"} {
					method, path := fill(route, v)
					ok := role == "" && who == everyone || role != "" && may(role, who)
					if ok {
						if who == everyone {
							role = "" // signing out would end the test's session
						}
						w := e.call(role, method, path+"?tenant=default", strings.NewReader("{}"))
						if w.Code == 401 && who != everyone || strings.Contains(w.Body.String(), `"request_access":{"role"`) {
							t.Errorf("%s %s as %q: %d %s, want it past the check", method, path, role, w.Code, w.Body)
						}
						passed++
						continue
					}
					w := e.call(role, method, path+"?tenant=default&match%5B%5D=up", unread{t, method + " " + path + " as " + role}, "Accept", "text/html")
					answers[fmt.Sprint(w.Code, w.Header(), w.Body)] = true
					switch {
					case role == "" && (w.Code != 401 || !strings.Contains(w.Body.String(), `"signed_out"`)):
						t.Errorf("%s %s signed out: %d %s", method, path, w.Code, w.Body)
					case role != "" && (w.Code != 403 || !strings.Contains(w.Body.String(), `"request_access":{"role":"`+who+`"}`)):
						t.Errorf("%s %s as %s: %d %s, want 403 that names %s", method, path, role, w.Code, w.Body, who)
					}
				}
				if len(answers) > 1 {
					t.Errorf("%s as %q: the refusal depends on what is named: %v", route, role, answers)
				}
			}
		}
		if after := e.rows(); after != before {
			t.Errorf("rows changed: %s, before %s", after, before)
		}
		if passed == 0 {
			t.Error("nobody got past any check")
		}
		// The routes with an encoded slash do reach PulsusDB for those who may, so the silence above means something.
		n := e.reached()
		const labels = "/api/dash/v1/prom/label/a%2Fb/values?tenant=default&from=1795089600000&to=1795093200000"
		e.call("", "GET", labels, nil)
		if e.reached() != n {
			t.Error("a signed-out request reached PulsusDB")
		}
		if w := e.call(core.RoleViewer, "GET", labels, nil); e.reached() == n {
			t.Errorf("a viewer's look-up of label values didn't reach PulsusDB: %d %s", w.Code, w.Body)
		}
		for _, r := range e.pulsus {
			for role, u := range e.users {
				for _, secret := range []string{u.ID.String(), u.Email, u.Name, e.sessions[role]} {
					if strings.Contains(r, secret) {
						t.Errorf("PulsusDB is told who asks as %s", role)
					}
				}
			}
		}
	})
}

// itest:roles-in-use: what each role is for works, on real boards and rules; a refusal is the same for a board that
// exists, one that doesn't and one in somebody's Personal area; and that area stays closed to administrators (#879).
func TestRolesInUse(t *testing.T) {
	const b, f = "/api/dash/v1/boards", "/api/dash/v1/folders"
	board := func(title, folder string) string {
		return `{"spec":{"title":"` + title + `","panels":[],"sections":[]},"folder":"` + folder + `"}`
	}
	const update = `{"spec":{"title":"Taken over","panels":[],"sections":[]}}`
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		shared, _ := e.must("editor", "POST", b, board("Lag", "root"), 201)["uid"].(string)
		mine, _ := e.must("editor", "POST", b, board("Edie's own", "personal"), 201)["uid"].(string)
		folder, _ := e.must("editor", "POST", f, `{"title":"Kafka","parent":"root"}`, 201)["uid"].(string)
		const rule = `{"spec":{"title":"API up","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
			"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}}`
		created := e.must("editor", "POST", rulesRoute, rule, 201)
		inner, _ := created["rule"].(map[string]any)
		ruleUID, _ := inner["uid"].(string)
		if ruleUID == "" {
			ruleUID, _ = created["uid"].(string)
		}
		if shared == "" || mine == "" || folder == "" || ruleUID == "" {
			t.Fatalf("uids %q %q %q %q", shared, mine, folder, ruleUID)
		}

		for _, role := range []string{"viewer", "responder"} {
			e.must(role, "GET", b+"/"+shared, "", 200)
			e.must(role, "GET", rulesRoute+"/"+ruleUID, "", 200)
			e.must(role, "PUT", "/api/dash/v1/me/starred-boards/"+shared, "", 204)
			before := e.rows()
			for _, x := range [][2]string{{"PUT", b + "/%s"}, {"DELETE", b + "/%s"}, {"PUT", b + "/%s/folder"}, {"PATCH", f + "/%s"}, {"DELETE", f + "/%s"},
				{"DELETE", rulesRoute + "/%s"}, {"POST", rulesRoute + "/%s/pause"}, {"DELETE", rulesRoute + "/" + ruleUID + "/links/%s/p1"}} {
				seen := map[string]bool{}
				for _, uid := range []string{shared, mine, folder, ruleUID, "no-such-uid"} {
					w := e.call(role, x[0], fmt.Sprintf(x[1], uid), strings.NewReader(update), "If-Match", `"1"`)
					seen[fmt.Sprint(w.Code, w.Header(), w.Body)] = true
					if w.Code != 403 {
						t.Errorf("%s %s as %s: %d %s", x[0], x[1], role, w.Code, w.Body)
					}
				}
				if len(seen) != 1 {
					t.Errorf("%s %s as %s tells what exists: %v", x[0], x[1], role, seen)
				}
			}
			for _, folder := range []string{"root", "personal"} {
				if w := e.call(role, "POST", b, strings.NewReader(board("New", folder))); w.Code != 403 {
					t.Errorf("a board in %s as %s: %d %s", folder, role, w.Code, w.Body)
				}
			}
			if after := e.rows(); after != before {
				t.Errorf("a %s's refused writes changed rows: %s, before %s", role, after, before)
			}
		}

		// Somebody's own board is no one else's, whatever the role.
		for _, role := range []string{"viewer", "responder", "admin"} {
			for _, x := range [][2]string{{"GET", ""}, {"PUT", update}, {"DELETE", ""}, {"PUT /folder", `{"folder":"root"}`}} {
				method, sub, _ := strings.Cut(x[0], " ")
				answer := func(uid string) string {
					w := e.call(role, method, b+"/"+uid+sub, strings.NewReader(x[1]), "If-Match", `"1"`)
					return fmt.Sprint(w.Code, w.Header(), strings.ReplaceAll(w.Body.String(), uid, "UID"))
				}
				if got, want := answer(mine), answer("no-such-uid"); got != want {
					t.Errorf("%s %s of Edie's own board as %s: %s, of one that doesn't exist: %s", method, sub, role, got, want)
				}
			}
			for _, p := range []string{b, "/api/dash/v1/board-tree"} {
				if w := e.call(role, "GET", p, nil); strings.Contains(w.Body.String(), mine) || !strings.Contains(w.Body.String(), shared) {
					t.Errorf("GET %s as %s: %s", p, role, w.Body)
				}
			}
		}
		e.must("editor", "GET", b+"/"+mine, "", 200)
		e.must("editor", "PUT", b+"/"+shared, update, 200, "If-Match", `"1"`)
		e.must("admin", "PUT", b+"/"+shared, update, 200, "If-Match", `"2"`)

		// The bootstrap says what the role allows.
		for role, u := range e.users {
			boot := e.must(role, "GET", bootstrapPath, "", 200)
			var perms []string
			for _, p := range boot["permissions"].([]any) {
				perms = append(perms, p.(string))
			}
			p := boot["principal"].(map[string]any)
			if p["role"] != role || p["id"] != u.ID.String() || !slices.Contains(perms, "board.read") || slices.Contains(perms, "board.write") != may(role, core.RoleEditor) ||
				slices.Contains(perms, "user.manage") != (role == core.RoleAdmin) {
				t.Errorf("the bootstrap of the %s: %v", role, boot)
			}
		}

		// Another role holds at once.
		system := core.Actor{Kind: core.ActorSystem}
		if err := e.svc.SetRole(t.Context(), system, e.users["editor"].ID, core.RoleViewer, ""); err != nil {
			t.Fatal(err)
		}
		e.must("editor", "PUT", b+"/"+mine, update, 403, "If-Match", `"1"`)
		e.must("editor", "GET", b+"/"+mine, "", 200)
		if err := e.svc.SetRole(t.Context(), system, e.users["viewer"].ID, core.RoleEditor, ""); err != nil {
			t.Fatal(err)
		}
		e.must("viewer", "POST", b, board("Vic's first", "personal"), 201)
	})
}

// noRules is the built-in roles until off is set, then without alert.rule.read.
type noRules struct {
	authz.Roles
	off atomic.Bool
}

func (a *noRules) Holds(ctx context.Context, rc *core.RequestCtx, p core.Permission) (bool, error) {
	if a.off.Load() && p == core.PermRuleRead {
		return false, nil
	}
	return a.Roles.Holds(ctx, rc, p)
}

// The live alert feed is open to every role, and ends when its user may no longer read alert rules.
func TestRolesFeed(t *testing.T) {
	old := feedSessionCheck
	feedSessionCheck = 50 * time.Millisecond
	t.Cleanup(func() { feedSessionCheck = old })
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		az := &noRules{}
		srv := httptest.NewServer(New(Deps{Logger: slog.New(slog.DiscardHandler), Auth: e.svc, Org: e.org, Authz: az,
			AlertFeed: feed.New(feed.Options{RuleRead: core.AllRuleIDsReadable})}))
		t.Cleanup(srv.Close)
		var open []*feedtest.Conn
		for _, role := range core.Roles {
			c, err := feedtest.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+feedRoute, srv.URL, "Cookie", sessionCookie+"="+e.sessions[role])
			if err != nil {
				t.Errorf("the feed as %s: %v", role, err)
				continue
			}
			open = append(open, c)
		}
		time.Sleep(4 * feedSessionCheck)
		for _, c := range open {
			if err := c.Send([]byte(`{"type":"ping"}`)); err != nil {
				t.Fatal(err)
			}
			if m, err := c.Read(5 * time.Second); err != nil || string(m) != `{"type":"pong"}` {
				t.Errorf("a feed: %s %v", m, err)
			}
		}
		az.off.Store(true)
		for _, c := range open {
			var closed *feedtest.Closed
			if _, err := c.Read(10 * time.Second); !errors.As(err, &closed) || closed.Code != feed.ClosePolicy {
				t.Errorf("a feed whose user may no longer read rules: %v, want close 1008", err)
			}
			_ = c.Close()
		}
	})
}
