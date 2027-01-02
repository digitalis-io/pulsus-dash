package gateway

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// leastRoles is who may call each route, written by hand and compared with what api/openapi.yaml declares: a new or
// changed route has to be entered here as well. "everyone" is without a session, "signed in" with any role.
const leastRoles = `
everyone
	GET /healthz
	GET /startupz
	GET /readyz
	POST /api/dash/v1/csp-report
	GET /auth/options
	POST /auth/password
	POST /auth/logout
	* /assets/*
signed in
	POST /auth/password/change
	GET /api/dash/v1/version
	GET /api/dash/v1/bootstrap
	GET /api/dash/v1/me/starred-boards
	PUT /api/dash/v1/me/starred-boards/{uid}
	DELETE /api/dash/v1/me/starred-boards/{uid}
	GET /api/dash/v1/me/recent-boards
	PUT /api/dash/v1/me/recent-boards/{uid}
	GET /api/dash/v1/me/tokens
	POST /api/dash/v1/me/tokens
	DELETE /api/dash/v1/me/tokens/{id}
viewer
	POST /api/dash/v1/query/promql/range
	POST /api/dash/v1/query/promql/instant
	POST /api/dash/v1/query/logql/range
	POST /api/dash/v1/query/logql/volume
	POST /api/dash/v1/query/logql/patterns
	POST /api/dash/v1/variables/values
	GET /api/dash/v1/prom/labels
	GET /api/dash/v1/prom/label/{name}/values
	GET /api/dash/v1/prom/series
	GET /api/dash/v1/prom/metadata
	GET /api/dash/v1/logs/labels
	GET /api/dash/v1/logs/label/{name}/values
	POST /api/dash/v1/query/traceql/range
	GET /api/dash/v1/traces/tags
	GET /api/dash/v1/traces/tag/{tag}/values
	GET /api/dash/v1/traces/trace/{id}
	POST /api/dash/v1/traces/splits
	POST /api/dash/v1/traces/groups
	POST /api/dash/v1/traces/compare
	POST /api/dash/v1/traces/held
	POST /api/dash/v1/traces/held/range
	POST /api/dash/v1/traces/calls
	POST /api/dash/v1/query/logql/fields
	POST /api/dash/v1/query/logql/field-values
	POST /api/dash/v1/query/logql/compare
	POST /api/dash/v1/query/logql/places
	POST /api/dash/v1/query/logql/begin
	GET /api/dash/v1/prom/cardinality
	GET /api/dash/v1/prom/cardinality/{metric}
	POST /api/dash/v1/lists/names
	POST /api/dash/v1/lists/values
	GET /api/dash/v1/prom/start
	POST /api/dash/v1/prom/lists
	POST /api/dash/v1/prom/label-heads
	POST /api/dash/v1/prom/values
	POST /api/dash/v1/prom/facets
	POST /api/dash/v1/prom/joins
	POST /api/dash/v1/prom/previews
	GET /api/dash/v1/logs/series
	GET /api/dash/v1/datasource/check
	GET /api/dash/v1/boards
	GET /api/dash/v1/boards/{uid}
	GET /api/dash/v1/boards/{uid}/import
	GET /api/dash/v1/boards/{uid}/versions
	GET /api/dash/v1/boards/{uid}/versions/{n}
	GET /api/dash/v1/boards/{uid}/versions/{n}/diff/{other}
	POST /api/dash/v1/board-imports/lookup
	GET /api/dash/v1/board-tree
	GET /api/dash/v1/folders/{uid}
	GET /api/dash/v1/saved-queries
	POST /api/dash/v1/saved-queries
	GET /api/dash/v1/saved-queries/{uid}
	PATCH /api/dash/v1/saved-queries/{uid}
	DELETE /api/dash/v1/saved-queries/{uid}
	GET /api/dash/v1/annotations
	GET /api/dash/v1/alerting/rules
	GET /api/dash/v1/alerting/rule-filter-options
	GET /api/dash/v1/alerting/rules/export
	GET /api/dash/v1/alerting/rules/{uid}
	GET /api/dash/v1/alerting/rules/{uid}/versions
	GET /api/dash/v1/alerting/rules/{uid}/versions/{n}
	GET /api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}/drift
	GET /api/dash/v1/alerting/rules/{uid}/instances/{instance}
	GET /api/dash/v1/alerting/rules/{uid}/history
	GET /api/dash/v1/alerting/rules/{uid}/notifications
	GET /api/dash/v1/alerting/status
	GET /api/dash/v1/alerting/instances
	GET /api/dash/v1/alerting/events
	GET /api/dash/v1/alerting/events/{rule}/{instance}/{at}
	GET /api/dash/v1/alerting/events/{rule}/{instance}/{at}/series
	GET /api/dash/v1/alerting/incidents
	GET /api/dash/v1/alerting/incidents/{id}
	GET /api/dash/v1/alerting/feed
	GET /api/dash/v1/alerting/boards/{uid}/overlays
	GET /api/dash/v1/alerting/explore/overlays
	GET /api/dash/v1/alerting/jobs/{job}/attempts
	GET /api/dash/v1/alerting/state-at
	GET /api/dash/v1/alerting/silences
	GET /api/dash/v1/alerting/silences/labels
	GET /api/dash/v1/alerting/silences/{uid}
	GET /a/{uid}/{fp}/{win}
	* /a/*
responder
	POST /api/dash/v1/alerting/rules/{uid}/instances/{instance}/ack
	POST /api/dash/v1/alerting/rules/{uid}/instances/{instance}/unack
	POST /api/dash/v1/alerting/incidents/{id}/ack
	POST /api/dash/v1/alerting/incidents/{id}/unack
	POST /api/dash/v1/alerting/incidents/{id}/resolve
	POST /api/dash/v1/alerting/silences
	POST /api/dash/v1/alerting/silences/preview
	PUT /api/dash/v1/alerting/silences/{uid}
	POST /api/dash/v1/alerting/silences/{uid}/end
	POST /api/dash/v1/alerting/silences/{uid}/extend
editor
	POST /api/dash/v1/boards
	PUT /api/dash/v1/boards/{uid}
	DELETE /api/dash/v1/boards/{uid}
	PUT /api/dash/v1/boards/{uid}/folder
	GET /api/dash/v1/boards/{uid}/versions/{n}/restore
	POST /api/dash/v1/boards/{uid}/versions/{n}/restore
	GET /api/dash/v1/deleted-boards
	POST /api/dash/v1/deleted-boards/{uid}/restore
	POST /api/dash/v1/folders
	PATCH /api/dash/v1/folders/{uid}
	DELETE /api/dash/v1/folders/{uid}
	POST /api/dash/v1/annotations
	DELETE /api/dash/v1/annotations/{id}
	POST /api/dash/v1/alerting/rules
	POST /api/dash/v1/alerting/rules/batch
	POST /api/dash/v1/alerting/rules/import
	POST /api/dash/v1/alerting/rules/preview
	POST /api/dash/v1/alerting/backtest
	POST /api/dash/v1/alerting/backtest/context
	PUT /api/dash/v1/alerting/rules/{uid}
	DELETE /api/dash/v1/alerting/rules/{uid}
	POST /api/dash/v1/alerting/rules/{uid}/pause
	POST /api/dash/v1/alerting/rules/{uid}/resume
	POST /api/dash/v1/alerting/rules/{uid}/links
	DELETE /api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}
	POST /api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}/resync
	POST /api/dash/v1/alerting/preview
	GET /api/dash/v1/alerting/contact-points
	GET /api/dash/v1/alerting/contact-points/{uid}
	GET /api/dash/v1/alerting/contact-points/{uid}/used-by
	GET /api/dash/v1/alerting/push/vapid-key
	GET /api/dash/v1/alerting/notification-templates
	GET /api/dash/v1/alerting/notification-templates/{name}
	GET /api/dash/v1/alerting/notification-policy
	GET /api/dash/v1/alerting/notification-policy/export
	POST /api/dash/v1/alerting/routing/simulate
	POST /api/dash/v1/alerting/routing/destinations
admin
	GET /api/dash/v1/users
	POST /api/dash/v1/users
	PATCH /api/dash/v1/users/{id}
	POST /api/dash/v1/users/{id}/password
	POST /api/dash/v1/users/{id}/boards/share
	DELETE /api/dash/v1/users/{id}/boards
	POST /api/dash/v1/alerting/contact-points
	PUT /api/dash/v1/alerting/contact-points/{uid}
	DELETE /api/dash/v1/alerting/contact-points/{uid}
	POST /api/dash/v1/alerting/contact-points/{uid}/roles/{role}
	POST /api/dash/v1/alerting/contact-points/{uid}/integrations/{integration}/test
	POST /api/dash/v1/alerting/templates/preview
	POST /api/dash/v1/alerting/notification-templates
	PUT /api/dash/v1/alerting/notification-templates/{name}
	DELETE /api/dash/v1/alerting/notification-templates/{name}
	PUT /api/dash/v1/alerting/notification-policy
	POST /api/dash/v1/alerting/notification-policy/import
	GET /api/dash/v1/redaction-policy
	PUT /api/dash/v1/redaction-policy
	POST /api/dash/v1/redaction-policy/test
	GET /api/dash/v1/retention
	PUT /api/dash/v1/retention/{domain}
	GET /api/dash/v1/audit
	GET /api/dash/v1/audit/export
	GET /api/dash/v1/audit/copy
	GET /api/dash/v1/audit/{id}
	POST /api/dash/v1/audit/check
	GET /api/dash/v1/service-accounts
	POST /api/dash/v1/service-accounts
	GET /api/dash/v1/service-accounts/{id}
	PATCH /api/dash/v1/service-accounts/{id}
	POST /api/dash/v1/service-accounts/{id}/tokens
	GET /api/dash/v1/tokens
	DELETE /api/dash/v1/tokens/{id}
`

const (
	everyone = "everyone"
	signedIn = "signed in"
)

// routeRoles is leastRoles as a map from "METHOD pattern".
func routeRoles(t *testing.T) map[string]string {
	t.Helper()
	out, who := map[string]string{}, ""
	for _, l := range strings.Split(strings.TrimSpace(leastRoles), "\n") {
		route, ok := strings.CutPrefix(l, "\t")
		if !ok {
			who = l
			continue
		}
		if _, twice := out[route]; twice {
			t.Fatalf("%s is there twice", route)
		}
		out[route] = who
	}
	return out
}

// may reports whether role passes a route that who may call.
func may(role, who string) bool {
	return who == everyone || who == signedIn || slices.Index(core.Roles, role) >= slices.Index(core.Roles, who)
}

// registered is every route of h as the tables name them.
func registered(t *testing.T, h http.Handler) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	err := chi.Walk(h.(chi.Routes), func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if strings.HasSuffix(route, "/*") {
			method = "*"
		}
		out[method+" "+route] = true
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// unit:route-access (#60, T06-023): every registered route declares one access and every declaration has its route;
// each is the one the table above names; and the session middleware lets exactly the public ones through.
func TestRouteAccess(t *testing.T) {
	want := routeRoles(t)
	declared := maps.Clone(operationAccess)
	for route, a := range handAccess {
		if _, twice := declared[route]; twice {
			t.Errorf("%s is declared twice", route)
		}
		declared[route] = a
	}
	have := registered(t, New(Deps{}))
	for route := range have {
		if _, ok := want[route]; !ok {
			t.Errorf("%s: who may call it? Enter it in leastRoles", route)
		}
		if _, ok := declared[route]; !ok {
			t.Errorf("%s declares no access", route)
		}
	}
	public := map[string]bool{}
	for route, a := range declared {
		if !have[route] {
			t.Errorf("%s is declared, and there is no such route", route)
		}
		got := a.role()
		switch {
		case a.public && !a.session && a.all == nil && a.either == nil:
			got = everyone
			public[route[strings.Index(route, " ")+1:]] = true
		case a.session && !a.public && a.all == nil && a.either == nil:
			got = signedIn
		case a.public || a.session || (len(a.all) == 0) == (len(a.either) == 0):
			t.Errorf("%s: %+v isn't one access", route, a)
		}
		if got != want[route] {
			t.Errorf("%s is for %q, want %q", route, got, want[route])
		}
	}
	for route := range want {
		if !have[route] {
			t.Errorf("%s is in leastRoles, and there is no such route", route)
		}
	}
	open := maps.Clone(publicPaths)
	for _, p := range []string{"/asset-manifest.json", "/asset-manifest.sig"} { // files, served by NotFound
		delete(open, p)
	}
	open["/assets/*"] = true
	if !maps.Equal(open, public) {
		t.Errorf("the session middleware lets %v through, declared public are %v", open, public)
	}
}

// x-token (#60): the zero access lets no token in, and none that manages users does.
func TestRouteTokens(t *testing.T) {
	program, person := core.Actor{Kind: core.ActorServiceAccount, Token: uuid.New()}, core.Actor{Kind: core.ActorUser, Token: uuid.New()}
	if !(access{}).closed(program) || !(access{}).closed(person) || !(access{session: true}).closed(person) || (access{}).closed(core.Actor{Kind: core.ActorUser}) {
		t.Error("a route that says nothing of tokens is open to them, or closed to people")
	}
	if a := (access{token: tokenUser}); !a.closed(program) || a.closed(person) {
		t.Error("x-token: user is for people's tokens")
	}
	open := 0
	for route, a := range operationAccess {
		if a.token != tokenNone {
			open++
		}
		if a.token != tokenNone && (a.public || slices.Contains(a.all, core.PermUserManage) || slices.Contains(a.either, core.PermUserManage) || route == "POST "+authChangePath) {
			t.Errorf("%s is open to tokens", route)
		}
	}
	if open < 80 {
		t.Errorf("only %d routes are open to tokens", open)
	}
}

// A route that declares nothing can't be registered, in whatever way: New would panic, and the server not start.
func TestGuardUndeclared(t *testing.T) {
	const p = "/api/dash/v1/planted"
	f := func(http.ResponseWriter, *http.Request) {}
	ways := map[string]func(chi.Router){
		"Handle": func(r chi.Router) { r.Handle(p, http.HandlerFunc(f)) }, "HandleFunc": func(r chi.Router) { r.HandleFunc(p, f) },
		"Handle with a method": func(r chi.Router) { r.Handle("GET "+p, http.HandlerFunc(f)) },
		"Method":               func(r chi.Router) { r.Method("get", p, http.HandlerFunc(f)) }, "MethodFunc": func(r chi.Router) { r.MethodFunc("GET", p, f) },
		"Connect": func(r chi.Router) { r.Connect(p, f) }, "Delete": func(r chi.Router) { r.Delete(p, f) }, "Get": func(r chi.Router) { r.Get(p, f) },
		"Head": func(r chi.Router) { r.Head(p, f) }, "Options": func(r chi.Router) { r.Options(p, f) }, "Patch": func(r chi.Router) { r.Patch(p, f) },
		"Post": func(r chi.Router) { r.Post(p, f) }, "Put": func(r chi.Router) { r.Put(p, f) }, "Query": func(r chi.Router) { r.Query(p, f) },
		"Trace": func(r chi.Router) { r.Trace(p, f) }, "Mount": func(r chi.Router) { r.Mount(p, http.HandlerFunc(f)) },
		"another method of a declared route": func(r chi.Router) { r.Get("/api/dash/v1/alerting/rules/batch", f) },
		"all methods of a declared route":    func(r chi.Router) { r.Handle("/api/dash/v1/boards", http.HandlerFunc(f)) },
		"NotFound":                           func(r chi.Router) { r.NotFound(f) }, "MethodNotAllowed": func(r chi.Router) { r.MethodNotAllowed(f) },
	}
	places := map[string]func(chi.Router, func(chi.Router)){
		"": func(r chi.Router, way func(chi.Router)) { way(r) }, " in a Group": func(r chi.Router, way func(chi.Router)) { r.Group(way) },
		" after a Group": func(r chi.Router, way func(chi.Router)) { way(r.Group(nil)) },
		" after With":    func(r chi.Router, way func(chi.Router)) { way(r.With()) },
		" in a Route":    func(r chi.Router, way func(chi.Router)) { r.Route("/sub", way) },
		" after a Route": func(r chi.Router, way func(chi.Router)) { way(r.Route("/sub", func(chi.Router) {})) },
	}
	for where, place := range places {
		for name, way := range ways {
			if !panics(func() { place(newGuard(chi.NewRouter(), Deps{}), way) }) {
				t.Errorf("%s%s registers a route without an access", name, where)
			}
		}
	}
	if panics(func() {
		r := newGuard(chi.NewRouter(), Deps{})
		r.Route("/api/dash/v1", func(r chi.Router) { r.Get("/boards", f) })
		r.Method("get", "/api/dash/v1/version", http.HandlerFunc(f))
	}) {
		t.Error("a declared route can't be registered")
	}
	// The whole router: take one declaration away.
	const route = "GET /api/dash/v1/alerting/feed"
	a := operationAccess[route]
	delete(operationAccess, route)
	defer func() { operationAccess[route] = a }()
	if !panics(func() { New(Deps{}) }) {
		t.Error("the server starts with an alert feed that declares no access")
	}
}

func panics(f func()) (did bool) {
	defer func() { did = recover() != nil }()
	f()
	return false
}

// unread fails the test when a body is read.
type unread struct {
	t    *testing.T
	what string
}

func (u unread) Read([]byte) (int, error) {
	u.t.Errorf("%s: the body was read", u.what)
	return 0, errors.New("read")
}

// A middleware added through a guard runs after the check, never in its place.
func TestGuardChecksFirst(t *testing.T) {
	ran := ""
	mw := func(name string) func(http.Handler) http.Handler {
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				ran += name
				next.ServeHTTP(w, r)
			})
		}
	}
	f := func(http.ResponseWriter, *http.Request) { ran += "f" }
	g := newGuard(chi.NewRouter(), Deps{Logger: slog.New(slog.DiscardHandler)}, mw("a"))
	g.Use(mw("b"))
	g.With(mw("c")).Post("/api/dash/v1/boards", f)
	g.Get("/api/dash/v1/boards", f)
	for _, x := range []struct{ method, role, want string }{{"POST", "", ""}, {"POST", core.RoleViewer, ""}, {"POST", core.RoleEditor, "abcf"}, {"GET", core.RoleViewer, "abf"}} {
		ran = ""
		rc := &core.RequestCtx{}
		if x.role != "" {
			rc.Principal = core.Principal{ID: "u", Role: x.role}
		}
		r := httptest.NewRequest(x.method, "/api/dash/v1/boards", nil)
		g.ServeHTTP(httptest.NewRecorder(), r.WithContext(context.WithValue(r.Context(), requestCtxKey{}, rc)))
		if ran != x.want {
			t.Errorf("%s as %q runs %q, want %q", x.method, x.role, ran, x.want)
		}
	}
}

// failingAuthz doesn't answer.
type failingAuthz struct{ authz.Roles }

func (failingAuthz) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, errors.New("away")
}

// What a refusal says and leaves behind: 403 with the permission and the role that has it, one line in the log without
// the user's name or e-mail, one count. Nobody is 401; an authoriser that doesn't answer is 503; no body is read.
func TestGuardRefusal(t *testing.T) {
	log, reg := &bytes.Buffer{}, prometheus.NewRegistry()
	who := core.Principal{ID: uuid.NewString(), Name: "Vic Marsh", Email: "vic@example.org", Role: core.RoleViewer}
	d := Deps{Logger: slog.New(slog.NewJSONHandler(log, nil)), Registerer: reg, Identify: func(*http.Request) (core.Principal, core.Actor) { return who, core.Actor{} }}
	h := New(d)
	send := func(h http.Handler, method, path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, path, unread{t, method + " " + path}))
		return w
	}
	for _, x := range []struct{ method, path, body string }{
		{"PUT", "/api/dash/v1/boards/secret-uid", `{"error":{"code":"forbidden","hint":{"reason":"board.write","request_access":{"role":"editor"}},"message":"this needs the role Editor"}}`},
		{"POST", "/api/dash/v1/alerting/incidents/INC-1/ack", `{"error":{"code":"forbidden","hint":{"reason":"alert.ack","request_access":{"role":"responder"}},"message":"this needs the role Responder"}}`},
		{"DELETE", "/api/dash/v1/alerting/rules/r1/links/b1/p1", `{"error":{"code":"forbidden","hint":{"reason":"alert.rule.write|board.write","request_access":{"role":"editor"}},"message":"this needs the role Editor"}}`},
		{"POST", "/api/dash/v1/alerting/preview", `{"error":{"code":"forbidden","hint":{"reason":"alert.contact.read","request_access":{"role":"editor"}},"message":"this needs the role Editor"}}`},
		{"PUT", "/api/dash/v1/retention/logs", `{"error":{"code":"forbidden","hint":{"reason":"retention.write","request_access":{"role":"admin"}},"message":"this needs the role Admin"}}`},
	} {
		if w := send(h, x.method, x.path); w.Code != 403 || !jsonEqual(t, w.Body.Bytes(), []byte(x.body)) {
			t.Errorf("%s %s: %d %s", x.method, x.path, w.Code, w.Body)
		}
	}
	if n := strings.Count(log.String(), `"msg":"permission_denied"`); n != 5 {
		t.Errorf("%d lines, want 5: %s", n, log)
	}
	for _, s := range []string{`"level":"WARN","msg":"permission_denied","user_id":"` + who.ID + `","role":"viewer","permission":"board.write","route":"PUT /api/dash/v1/boards/{uid}","address":"192.0.2.1","request_id":"`} {
		if !strings.Contains(log.String(), s) {
			t.Errorf("the log lacks %s:\n%s", s, log)
		}
	}
	for _, s := range []string{who.Name, who.Email, "secret-uid"} {
		if strings.Contains(log.String(), s) {
			t.Errorf("the log holds %q", s)
		}
	}
	if n := testutil.CollectAndCount(reg, "dash_permission_denied_total"); n != 5 {
		t.Errorf("%d counters, want 5", n)
	}
	who.Role = "owner" // a role this release doesn't know
	if w := send(h, "GET", "/api/dash/v1/boards"); w.Code != 403 {
		t.Errorf("an unknown role: %d %s", w.Code, w.Body)
	}
	who = core.Principal{}
	if w := send(h, "PUT", "/api/dash/v1/boards/b1"); w.Code != 401 || !strings.Contains(w.Body.String(), "signed_out") {
		t.Errorf("nobody: %d %s", w.Code, w.Body)
	}
	who.ID, who.Role = "u", core.RoleAdmin
	d.Registerer, d.Authz = nil, failingAuthz{}
	if w := send(New(d), "PUT", "/api/dash/v1/boards/b1"); w.Code != 503 {
		t.Errorf("an authoriser that doesn't answer: %d %s", w.Code, w.Body)
	}
}

// unit:version-header (#423, T18-002): every answer to a caller who is known names the build's commit, a refusal too, so
// that an open page learns of an update; nobody else hears it, and a build without a commit doesn't say.
func TestVersionHeader(t *testing.T) {
	viewer, nobody := core.Principal{ID: "u", Role: core.RoleViewer}, core.Principal{}
	as := func(p core.Principal, a core.Actor) func(*http.Request) (core.Principal, core.Actor) {
		return func(*http.Request) (core.Principal, core.Actor) { return p, a }
	}
	program := core.Actor{Kind: core.ActorServiceAccount, Token: uuid.New()}
	for _, x := range []struct {
		name, commit, method, path string
		who                        func(*http.Request) (core.Principal, core.Actor)
		status                     int
		want                       string
	}{
		{"signed in", "abc", "GET", "/api/dash/v1/version", as(viewer, core.Actor{}), 200, "abc"},
		{"a role that may not", "abc", "PUT", "/api/dash/v1/boards/b1", as(viewer, core.Actor{}), 403, "abc"},
		{"a route closed to tokens", "abc", "GET", "/api/dash/v1/me/tokens", as(viewer, program), 403, "abc"},
		{"sign-in off", "abc", "GET", "/api/dash/v1/version", nil, 200, "abc"},
		{"nobody", "abc", "GET", "/api/dash/v1/version", as(nobody, core.Actor{}), 401, ""},
		{"a public route", "abc", "GET", "/healthz", as(viewer, core.Actor{}), 200, ""},
		{"a build without a commit", "unknown", "GET", "/api/dash/v1/version", as(viewer, core.Actor{}), 200, ""},
		{"no build", "", "GET", "/api/dash/v1/version", as(viewer, core.Actor{}), 200, ""},
	} {
		h := New(Deps{Logger: slog.New(slog.DiscardHandler), Identify: x.who, Build: core.BuildInfo{Version: "1.2.3", Commit: x.commit}})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(x.method, x.path, nil))
		if got := w.Header().Values("X-Pulsus-Version"); w.Code != x.status || strings.Join(got, "|") != x.want {
			t.Errorf("%s: %d with %q, want %d with %q", x.name, w.Code, got, x.status, x.want)
		}
	}
}

// oneOnly holds one permission.
type oneOnly struct {
	authz.Roles
	p core.Permission
}

func (o oneOnly) Holds(_ context.Context, _ *core.RequestCtx, p core.Permission) (bool, error) {
	return p == o.p, nil
}

// Any one of either is enough, all needs every one, session none, and an access that says nothing lets nobody in.
func TestAccessMissing(t *testing.T) {
	const a, b = core.PermRuleWrite, core.PermBoardWrite
	for _, x := range []struct {
		access access
		held   core.Permission
		want   core.Permission
	}{{access{either: []core.Permission{a, b}}, a, ""}, {access{either: []core.Permission{a, b}}, b, ""}, {access{either: []core.Permission{a, b}}, core.PermQueryRead, a + "|" + b},
		{access{all: []core.Permission{a, b}}, a, b}, {access{all: []core.Permission{a, b}}, b, a}, {access{all: []core.Permission{a}}, a, ""},
		{access{session: true}, core.PermQueryRead, ""}, {access{}, a, "undeclared"}} {
		if got, err := x.access.missing(t.Context(), oneOnly{p: x.held}, &core.RequestCtx{}); got != x.want || err != nil {
			t.Errorf("%+v with %s: %q %v, want %q", x.access, x.held, got, err, x.want)
		}
	}
}

// Without a principal a request is nobody's, never the local user's (row 3 of the first plan review).
func TestNobody(t *testing.T) {
	rc := rcFrom(context.Background())
	if rc.Principal != (core.Principal{}) || rc.Actor != (core.Actor{}) {
		t.Errorf("a context without a request: %+v", rc)
	}
	// The session middleware left out: sign-in is configured, and nobody said who is asking.
	var got *core.RequestCtx
	h := requestCtx(Deps{Auth: authOf(t, true)})(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got = rcFrom(r.Context()) }))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
	if got.Principal != (core.Principal{}) || got.Actor != (core.Actor{}) {
		t.Errorf("a request that no session was asked for: %+v", got)
	}
}

// fill puts v in place of every parameter of a pattern.
func fill(route, v string) (method, path string) {
	method, path, _ = strings.Cut(route, " ")
	if method == "*" {
		method = "GET"
	}
	for {
		i, j := strings.Index(path, "{"), strings.Index(path, "}")
		if i < 0 {
			return method, strings.Replace(path, "*", v, 1)
		}
		path = path[:i] + v + path[j+1:]
	}
}

// While sign-in is off, or not configured, the local user passes every route (D12).
func TestEveryRouteWhileOff(t *testing.T) {
	for what, h := range map[string]http.Handler{"without sign-in": New(Deps{}), "off": New(Deps{Auth: authOf(t, false)})} {
		for route := range registered(t, h) {
			for _, v := range []string{"x1", "a%2Fb"} {
				method, path := fill(route, v)
				w := httptest.NewRecorder()
				h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader("")))
				if w.Code == 401 || strings.Contains(w.Body.String(), `"role"`) {
					t.Errorf("%s: %s %s: %d %s", what, method, path, w.Code, w.Body)
				}
			}
		}
	}
}
