//go:build itest

package gateway

import (
	"context"
	"encoding/base64"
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
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// aToken is a token of a test, with its owner's id.
type aToken struct {
	text  string
	id    uuid.UUID
	owner uuid.UUID
}

func (k aToken) auth() []string { return []string{"Authorization", "Bearer " + k.text} }

var asSystem = core.Actor{Kind: core.ActorSystem}

// program makes a service account with a role, and a token of it with another.
func (e *authEnv) program(name, role, tokenRole string) aToken {
	e.t.Helper()
	ctx := context.Background()
	a, err := e.svc.AddServiceAccount(ctx, asSystem, name, role, "")
	if err != nil {
		e.t.Fatal(err)
	}
	text, v, err := e.svc.AddServiceAccountToken(ctx, asSystem, nil, a.ID, auth.NewToken{Name: "production", Role: tokenRole, Days: 30}, "")
	if err != nil {
		e.t.Fatal(err)
	}
	return aToken{text, v.ID, a.ID}
}

func (e *authEnv) own(u core.User, role string) aToken {
	e.t.Helper()
	text, id, err := e.svc.AddUserTokenForTest(context.Background(), u.ID, "laptop", role, time.Now().Add(24*time.Hour))
	if err != nil {
		e.t.Fatal(err)
	}
	return aToken{text, id, u.ID}
}

// ask sends a request without a cookie.
func (e *rolesEnv) ask(method, path string, body io.Reader, kv ...string) *httptest.ResponseRecorder {
	return e.call("", method, path, body, kv...)
}

func isTokenRefusal(w *httptest.ResponseRecorder, reason string) bool {
	return w.Code == 401 && strings.Contains(w.Body.String(), `"reason":"`+reason+`"`) && w.Header().Get("WWW-Authenticate") == `Bearer error="invalid_token"` &&
		w.Header().Get("Content-Type") == "application/json"
}

// itest:token-never-local (#60 §4): whatever a request brings that is, or looks like, a token of ours, it never passes as the
// local administrator, and with sign-in on never as whoever's cookie is beside it: on every route that isn't public.
func TestTokenNeverLocal(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		viewer, ended, revoked := e.program("viewer", core.RoleViewer, core.RoleViewer), e.program("ended", core.RoleAdmin, core.RoleAdmin), e.program("revoked", core.RoleAdmin, core.RoleAdmin)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE api_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE id = $1", ended.id)
		if _, err := e.svc.RevokeToken(context.Background(), asSystem, revoked.id, ""); err != nil {
			t.Fatal(err)
		}
		good := viewer.text
		wrong := good[:len(good)-2] + map[bool]string{true: "11", false: "00"}[strings.HasSuffix(good, "00")]
		std := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
		gone := e.program("gone", core.RoleAdmin, core.RoleAdmin)
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM api_tokens WHERE id = $1", gone.id)
		forms := []struct {
			name, reason string
			kv           []string
			browser      bool // with a session's cookie it is a browser's request with a proxy's header, or text: TestForeignAuthorization
		}{
			{"a wrong checksum", "token.invalid", []string{"Authorization", "Bearer " + wrong}, false},
			{"well-formed, and nobody's", "token.invalid", gone.auth(), false},
			{"an empty variable", "token.invalid", []string{"Authorization", "Bearer "}, true},
			{"an unknown word", "token.invalid", []string{"Authorization", "Bearer undefined"}, true},
			{"expired", "token.expired", ended.auth(), false},
			{"revoked", "token.revoked", revoked.auth(), false},
			{"no scheme", "token.invalid", []string{"Authorization", good}, false},
			{"Token", "token.invalid", []string{"Authorization", "Token " + good}, false},
			{"Basic, as the user", "token.invalid", []string{"Authorization", "Basic " + std(good+":")}, false},
			{"Basic, as the password", "token.invalid", []string{"Authorization", "Basic " + std("admin:"+good)}, false},
			{"a mistyped prefix", "token.invalid", []string{"Authorization", "Token pulsu_sa_" + good[10:]}, false},
			{"in a header of another name", "token.invalid", []string{"X-Api-Key", good}, true},
			{"somebody else's id beside a good one", "user_changed", append(viewer.auth(), userHeader, e.ada.ID.String()), false},
			{"a page of the local user beside a good one", "user_changed", append(viewer.auth(), userHeader, "local"), false},
		}
		routes := registered(t, e.h)
		for _, on := range []bool{false, true} {
			e.turn(on)
			before, reached := e.rows(), e.reached()
			for route := range routes {
				for _, v := range []string{"x1", "a%2Fb"} {
					method, path := fill(route, v)
					if publicPaths[path] || strings.HasPrefix(path, "/assets/") {
						continue
					}
					for _, x := range forms {
						for _, role := range []string{"", core.RoleAdmin} { // an administrator's cookie beside it changes nothing
							if role != "" && x.browser {
								continue
							}
							w := e.call(role, method, path+"?tenant=default", unread{t, method + " " + path + ", " + x.name}, append([]string{"Accept", "text/html"}, x.kv...)...)
							if !isTokenRefusal(w, x.reason) {
								t.Fatalf("on %v: %s %s with %s, cookie of %q: %d %s", on, method, path, x.name, role, w.Code, w.Body)
							}
						}
					}
				}
			}
			for _, x := range [][2]string{{"GET", "/"}, {"GET", "/b/x"}, {"GET", "/nothing/here"}, {"GET", "/%61pi/dash/v1/bootstrap"}, {"GET", "/api/dash/v1/%62oards"}, {"PROPFIND", "/api/dash/v1/boards"}} {
				if w := e.ask(x[0], x[1], nil, "Authorization", "Bearer "+wrong, "Accept", "text/html"); !isTokenRefusal(w, "token.invalid") {
					t.Errorf("on %v: %s %s: %d %s", on, x[0], x[1], w.Code, w.Body)
				}
			}
			if w := e.ask("GET", "/api/dash/v1/version?access_token="+good, nil); !isTokenRefusal(w, "token.invalid") {
				t.Errorf("on %v: in the query: %d %s", on, w.Code, w.Body)
			}
			if w := e.ask("GET", "/api/dash/v1/version", nil, "Cookie", "token="+good); !isTokenRefusal(w, "token.invalid") {
				t.Errorf("on %v: in a cookie: %d %s", on, w.Code, w.Body)
			}
			if w := e.ask("POST", "/api/dash/v1/boards", strings.NewReader(`{"spec":{"title":"x","panels":[],"sections":[]}}`), viewer.auth()...); w.Code != 403 || !strings.Contains(w.Body.String(), `"role":"editor"`) {
				t.Errorf("on %v: a viewer's token saves a board: %d %s", on, w.Code, w.Body)
			}
			if w := e.call(core.RoleAdmin, "GET", bootstrapPath, nil, viewer.auth()...); w.Code != 200 || !strings.Contains(w.Body.String(), `"name":"viewer"`) {
				t.Errorf("on %v: an administrator's cookie beside a good token: %d %s", on, w.Code, w.Body)
			}
			// Public paths don't read it.
			for _, p := range []string{"/healthz", authOptionsPath} {
				if w := e.ask("GET", p, nil, "Authorization", "Bearer "+wrong); w.Code != 200 {
					t.Errorf("%s reads the token: %d", p, w.Code)
				}
			}
			if e.rows() != before || e.reached() != reached {
				t.Errorf("on %v: something was written or asked", on)
			}
		}
	})
}

// A header that is longer than any real one is refused before it is looked at, whoever sends it; those of real proxies aren't (review 4). The
// id in X-Pulsus-User is one in upper case too (review 5).
func TestTokenHeaderBounds(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		k := e.program("terraform", core.RoleViewer, core.RoleViewer)
		for _, on := range []bool{false, true} {
			e.turn(on)
			role := map[bool]string{true: core.RoleAdmin}[on]
			for what, v := range map[string][]string{"one": {strings.Repeat("a ", 40_000)}, "two together": {"Basic " + strings.Repeat("a", 40_000), "Basic " + strings.Repeat("a", 40_000)}, "with a token": {"Bearer " + strings.Repeat(" ", 70_000) + k.text}} {
				r := httptest.NewRequest("GET", "/api/dash/v1/version", nil)
				r.Header["Authorization"] = v
				r.Header.Set("Sec-Fetch-Site", "same-origin")
				r.AddCookie(&http.Cookie{Name: sessionCookie, Value: e.sessions[role]}) //nolint:gosec // a request's cookie has no flags
				w := httptest.NewRecorder()
				e.h.ServeHTTP(w, r)
				if w.Code != 431 || !strings.Contains(w.Body.String(), `"authorization.too_long"`) {
					t.Errorf("on %v: %s: %d %s", on, what, w.Code, w.Body)
				}
			}
			for what, v := range map[string]string{"Negotiate": "Negotiate " + strings.Repeat("YIIB", 16_000), "a JWT": "Bearer eyJ" + strings.Repeat("a", 30_000) + ".eyJ9.c2ln"} {
				if w := e.call(role, "GET", "/api/dash/v1/version", nil, "Authorization", v); w.Code != 200 {
					t.Errorf("on %v: a long %s: %d %s", on, what, w.Code, w.Body)
				}
			}
			if w := e.ask("GET", "/api/dash/v1/version", nil, append(k.auth(), userHeader, strings.ToUpper(k.owner.String()))...); w.Code != 200 {
				t.Errorf("on %v: the id in upper case: %d %s", on, w.Code, w.Body)
			}
		}
		if w := e.call(core.RoleAdmin, "GET", "/api/dash/v1/version", nil, userHeader, strings.ToUpper(e.ada.ID.String())); w.Code != 200 {
			t.Errorf("a session's id in upper case: %d %s", w.Code, w.Body)
		}
	})
}

// itest:token-stripped: Authorization taken out on the way, the owner's id left: refused, on and off, and nothing written.
func TestTokenStripped(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		k := e.program("terraform", core.RoleAdmin, core.RoleAdmin)
		for on, reason := range map[bool]string{true: "signed_out", false: "user_changed"} {
			e.turn(on)
			before := e.rows()
			body := `{"spec":{"title":"x","panels":[],"sections":[]}}`
			if w := e.ask("POST", "/api/dash/v1/boards", unread{t, "a board"}, userHeader, k.owner.String()); w.Code != 401 || !strings.Contains(w.Body.String(), reason) {
				t.Errorf("on %v: %d %s", on, w.Code, w.Body)
			}
			if e.rows() != before {
				t.Error("something was written")
			}
			if w := e.ask("POST", "/api/dash/v1/boards", strings.NewReader(body), append(k.auth(), userHeader, k.owner.String())...); w.Code != 201 {
				t.Errorf("on %v: with the token: %d %s", on, w.Code, w.Body)
			}
		}
	})
}

// itest:token-every-route: every route with a token of each role, of a service account and of a person: past the check, or 403 as it
// is declared, whatever the request names, and then no body is read and nothing reaches PulsusDB. None gets to users or
// passwords. itest:token-read-only: a viewer's changes no row.
func TestTokenEveryRoute(t *testing.T) {
	want := routeRoles(t)
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		type who struct {
			name, role string
			kind       core.ActorKind
			k          aToken
		}
		var callers []who
		for _, role := range core.Roles {
			// Once the owner holds back, once the token.
			callers = append(callers, who{"account " + role, role, core.ActorServiceAccount, e.program("a-"+role, core.RoleAdmin, role)},
				who{"person " + role, role, core.ActorUser, e.own(e.users[role], role)}, who{"administrator's " + role, role, core.ActorUser, e.own(e.ada, role)})
		}
		closed := []string{"PUT /api/dash/v1/me/starred-boards/{uid}", "DELETE /api/dash/v1/me/starred-boards/{uid}", "PUT /api/dash/v1/me/recent-boards/{uid}", "POST " + authChangePath}
		people := []string{"GET /api/dash/v1/me/starred-boards", "GET /api/dash/v1/me/recent-boards"}
		board, _ := e.must(core.RoleEditor, "POST", "/api/dash/v1/boards", `{"spec":{"title":"Shared","panels":[],"sections":[]}}`, 201)["uid"].(string)
		order := registered(t, e.h)
		for _, on := range []bool{true, false} {
			e.turn(on)
			for _, c := range callers {
				before, passed := e.rows(), 0
				for route := range order {
					least := want[route]
					if least == everyone {
						continue
					}
					answers := map[string]bool{}
					for _, v := range []string{"x1", board, "a%2Fb", "%2e%2e"} {
						method, path := fill(route, v)
						at := fmt.Sprintf("on %v: %s %s as %s", on, method, path, c.name)
						shut := slices.Contains(closed, route) || strings.Contains(route, "/users") || strings.Contains(route, "/service-accounts") || strings.Contains(route, "tokens") || c.kind != core.ActorUser && slices.Contains(people, route)
						switch {
						case shut:
							w := e.ask(method, path, unread{t, at}, c.k.auth()...)
							answers[w.Body.String()] = true
							if w.Code != 403 || !strings.Contains(w.Body.String(), `"token.not_allowed"`) {
								t.Errorf("%s: %d %s, want it closed", at, w.Code, w.Body)
							}
						case !may(c.role, least):
							w := e.ask(method, path+"?tenant=default&match%5B%5D=up", unread{t, at}, c.k.auth()...)
							answers[w.Body.String()] = true
							if w.Code != 403 || !strings.Contains(w.Body.String(), `"request_access":{"role":"`+least+`"}`) {
								t.Errorf("%s: %d %s, want 403 that names %s", at, w.Code, w.Body, least)
							}
						default:
							w := e.ask(method, path+"?tenant=default", strings.NewReader("{}"), c.k.auth()...)
							passed++
							if w.Code == 401 || w.Code == 403 && strings.Contains(w.Body.String(), `"request_access":{"role"`) || strings.Contains(w.Body.String(), "token.not_allowed") {
								t.Errorf("%s: %d %s, want it past the check", at, w.Code, w.Body)
							}
						}
					}
					if len(answers) > 1 {
						t.Errorf("%s as %s: the refusal depends on what is named", route, c.name)
					}
				}
				if passed == 0 {
					t.Errorf("%s got past nothing", c.name)
				}
				if c.role == core.RoleViewer && e.rows() != before {
					t.Errorf("on %v: %s changed rows: %s, before %s", on, c.name, e.rows(), before)
				}
				if c.role == core.RoleViewer {
					var b struct {
						Principal   struct{ ID, Role, Email string }
						Permissions []string
						Tenants     []any
						Token       struct{ ID, Name, Kind string }
						CanSignOut  bool  `json:"can_sign_out"`
						SignIn      *bool `json:"sign_in"`
					}
					if err := json.Unmarshal(e.ask("GET", bootstrapPath, nil, c.k.auth()...).Body.Bytes(), &b); err != nil || b.Principal.ID != c.k.owner.String() || b.Principal.Role != c.role || b.Token.ID != c.k.id.String() ||
						b.Token.Kind != string(c.kind) || len(b.Tenants) != 1 || b.CanSignOut || b.SignIn != nil || slices.Contains(b.Permissions, "user.manage") || !slices.Contains(b.Permissions, "board.read") {
						t.Errorf("who am I, as %s: %+v, %v", c.name, b, err)
					}
				}
			}
			if w := e.ask("GET", bootstrapPath, nil, callers[len(callers)-1].k.auth()...); strings.Contains(w.Body.String(), "user.manage") || !strings.Contains(w.Body.String(), "redaction.write") {
				t.Errorf("an administrator's token: %s", w.Body)
			}
		}
		for _, r := range e.pulsus {
			if strings.Contains(r, "pulsus_") || strings.Contains(r, "Bearer") {
				t.Error("PulsusDB is sent a token")
			}
		}
	})
}

// itest:token-same-on-and-off (#60 §5): a script gets the same answers before and after the switch.
func TestTokenSameOnAndOff(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		k := e.program("terraform", core.RoleEditor, core.RoleEditor)
		script := func() []string {
			var out []string
			do := func(method, path, body string, kv ...string) *httptest.ResponseRecorder {
				w := e.ask(method, path, strings.NewReader(body), append(k.auth(), kv...)...)
				out = append(out, fmt.Sprint(method, " ", path, " ", w.Code, " ", w.Header(), " ", w.Body))
				return w
			}
			do("GET", bootstrapPath, "")
			do("GET", "/api/dash/v1/board-tree", "")
			do("GET", "/api/dash/v1/boards", "")
			do("GET", "/api/dash/v1/me/starred-boards", "")
			do("GET", "/api/dash/v1/users", "")
			do("POST", "/api/dash/v1/boards", `{"spec":{"title":"P","panels":[],"sections":[]},"folder":"personal"}`)
			do("PUT", "/api/dash/v1/redaction-policy", `{}`)
			return out
		}
		e.turn(false)
		off := script()
		e.turn(true)
		on := script()
		for i := range off {
			if off[i] != on[i] {
				t.Errorf("off:\n%s\non:\n%s", off[i], on[i])
			}
		}
		if !strings.Contains(off[5], " 400 ") || !strings.Contains(off[5], "boards.folder.unknown") {
			t.Errorf("a service account's board in Personal: %s", off[5])
		}
	})
}

// itest:token-personal-boards (#60 §1): a person's token sees their Personal boards and nobody else's; a service account sees none
// and makes none, not even where a statement forgets the filter: the policies alone hold.
func TestTokenPersonalBoards(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		mine := `{"spec":{"title":"%s","panels":[],"sections":[]},"folder":"%s"}`
		hers, _ := e.must(core.RoleEditor, "POST", "/api/dash/v1/boards", fmt.Sprintf(mine, "Hers", "personal"), 201)["uid"].(string)
		his, _ := e.must(core.RoleAdmin, "POST", "/api/dash/v1/boards", fmt.Sprintf(mine, "His", "personal"), 201)["uid"].(string)
		shared, _ := e.must(core.RoleAdmin, "POST", "/api/dash/v1/boards", fmt.Sprintf(mine, "Everybody's", "root"), 201)["uid"].(string)
		person, program := e.own(e.users[core.RoleEditor], core.RoleViewer), e.program("terraform", core.RoleAdmin, core.RoleAdmin)
		for _, on := range []bool{true, false} {
			e.turn(on)
			// Each transaction of a request is for the token's owner, or for somebody who has no Personal area.
			for want, k := range map[string]aToken{"shared": program, person.owner.String(): person} {
				var mu sync.Mutex
				seen := map[string]int{}
				store.SetBindHook(func(viewer *string) {
					mu.Lock()
					defer mu.Unlock()
					if viewer == nil {
						seen["nobody"]++
						return
					}
					seen[*viewer]++
				})
				e.ask("GET", "/api/dash/v1/boards", nil, k.auth()...)
				e.ask("GET", "/api/dash/v1/alerting/rules", nil, k.auth()...)
				store.SetBindHook(nil)
				if len(seen) != 1 || seen[want] < 2 {
					t.Errorf("on %v: transactions for %v, want %s", on, seen, want)
				}
			}
			for _, x := range []struct {
				k     aToken
				sees  []string
				never []string
			}{{person, []string{hers, shared}, []string{his}}, {program, []string{shared}, []string{hers, his}}} {
				list := e.ask("GET", "/api/dash/v1/boards", nil, x.k.auth()...).Body.String()
				tree := e.ask("GET", "/api/dash/v1/board-tree", nil, x.k.auth()...)
				if tree.Code != 200 {
					t.Errorf("board-tree: %d %s", tree.Code, tree.Body)
				}
				for _, uid := range x.sees {
					if !strings.Contains(list, uid) || e.ask("GET", "/api/dash/v1/boards/"+uid, nil, x.k.auth()...).Code != 200 {
						t.Errorf("on %v: %s doesn't see %s", on, x.k.owner, uid)
					}
				}
				for _, uid := range x.never {
					if strings.Contains(list, uid) || strings.Contains(tree.Body.String(), uid) || e.ask("GET", "/api/dash/v1/boards/"+uid, nil, x.k.auth()...).Code != 404 {
						t.Errorf("on %v: %s sees %s", on, x.k.owner, uid)
					}
				}
			}
			for _, x := range []struct{ method, path, body string }{
				{"POST", "/api/dash/v1/boards", fmt.Sprintf(mine, "Mine", "personal")},
				{"POST", "/api/dash/v1/folders", `{"title":"Mine","parent":"personal"}`},
				{"PUT", "/api/dash/v1/boards/" + shared + "/folder", `{"folder":"personal","confirm":true}`},
				{"DELETE", "/api/dash/v1/boards/" + hers, ""},
			} {
				if w := e.ask(x.method, x.path, strings.NewReader(x.body), append(program.auth(), "If-Match", `"1"`)...); w.Code < 400 || w.Code > 404 {
					t.Errorf("on %v: a service account's %s %s: %d %s", on, x.method, x.path, w.Code, w.Body)
				}
			}
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM folders WHERE owner_id IS NOT NULL AND owner_id NOT IN (SELECT id FROM users)"); n != 0 {
			t.Errorf("%d folders of nobody", n)
		}
		// Without any filter: who the transaction is for decides.
		count := func(viewer string) string {
			s := storetest.OpenSession(t, e.tdb.AppURL)
			if _, err := s.Rows("BEGIN"); err != nil {
				t.Fatal(err)
			}
			if _, err := s.Rows("SELECT public.pulsus_bind_org($1::uuid, now(), '', $2)::text", e.org.String(), viewer); err != nil {
				t.Fatal(err)
			}
			n := s.String("SELECT count(*)::text FROM boards")
			_, _ = s.Rows("ROLLBACK")
			return n
		}
		for _, on := range []bool{true, false} {
			e.turn(on)
			if n := count("shared"); n != "1" {
				t.Errorf("on %v: the policies show a service account %s boards, want 1", on, n)
			}
			if n := count(e.users[core.RoleEditor].ID.String()); n != "2" {
				t.Errorf("on %v: the policies show Edie %s boards, want 2", on, n)
			}
		}
	})
}

// itest:token-cross-origin (#60 §4): a request with a token needs no Origin; with a cookie, Basic or a JWT all is as before.
func TestTokenCrossOrigin(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		k := e.program("terraform", core.RoleEditor, core.RoleEditor)
		cross := []string{"Sec-Fetch-Site", "cross-site", "Origin", "https://evil.example.net"}
		body := `{"spec":{"title":"x","panels":[],"sections":[]}}`
		for _, on := range []bool{true, false} {
			e.turn(on)
			if w := e.call(core.RoleEditor, "POST", "/api/dash/v1/boards", strings.NewReader(body), append(k.auth(), cross...)...); w.Code != 201 {
				t.Errorf("on %v: a token: %d %s", on, w.Code, w.Body)
			}
			for name, kv := range map[string][]string{"a cookie": nil, "Basic": {"Authorization", "Basic eDp5"}, "a JWT": {"Authorization", "Bearer eyJhIjoxfQ.eyJhIjoxfQ.c2ln"},
				"an opaque bearer": {"Authorization", "Bearer ya29.x"}, "a malformed token": {"Authorization", "Token " + k.text}} {
				if w := e.call(core.RoleEditor, "POST", "/api/dash/v1/boards", unread{t, name}, append(kv, cross...)...); w.Code != 403 || !strings.Contains(w.Body.String(), "cross_origin") {
					t.Errorf("on %v: %s from another site: %d %s", on, name, w.Code, w.Body)
				}
			}
			// Signing out reads the cookie whatever stands beside it, so the check stays there.
			if w := e.call(core.RoleEditor, "POST", authLogoutPath, unread{t, "logout"}, append(k.auth(), cross...)...); w.Code != 403 {
				t.Errorf("on %v: another site signs somebody out: %d", on, w.Code)
			}
		}
	})
}

// Sign-in proxies add an Authorization of their own to all that a browser sends (#60 §4, reviews 10 and R2-2): nothing changes for
// the pages, the live feed among them. The same without a browser is a program's mistake where the bearer says nothing.
func TestForeignAuthorization(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		foreign := map[string]string{"Basic": "Basic " + base64.StdEncoding.EncodeToString([]byte("ada:some password")), "a JWT": "Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.c2ln", "opaque": "Bearer opaque.of-a-proxy",
			"encrypted": "Bearer eyJhbGciOiJSU0EifQ.a.b.c.d", "Negotiate": "Negotiate YIIB"}
		for _, on := range []bool{true, false} {
			e.turn(on)
			role := map[bool]string{true: core.RoleAdmin}[on]
			for name, v := range foreign {
				for _, browser := range []bool{true, false} {
					var kv []string
					if browser {
						kv = []string{"Sec-Fetch-Site", "same-origin"}
					}
					plain := e.call(role, "GET", bootstrapPath, nil, kv...)
					with := e.call(role, "GET", bootstrapPath, nil, append(kv, "Authorization", v)...)
					refused := !browser && !on && (name == "opaque" || name == "encrypted") // signed in, the cookie is the sign of a browser
					if refused != isTokenRefusal(with, "token.invalid") {
						t.Errorf("on %v, browser %v, %s: %d %s", on, browser, name, with.Code, with.Body)
					}
					if !refused && (with.Code != plain.Code || with.Body.String() != plain.Body.String() || plain.Code != 200) {
						t.Errorf("on %v, browser %v, %s: %d %s, without it %d %s", on, browser, name, with.Code, with.Body, plain.Code, plain.Body)
					}
				}
				// The opening of a socket has Origin, and with sign-in off no cookie.
				kv := []string{"Origin", "http://example.com", "Authorization", v}
				if w := e.call(role, "GET", feedRoute, nil, kv...); w.Code == 401 {
					t.Errorf("on %v: the feed behind a proxy with %s: %d %s", on, name, w.Code, w.Body)
				}
			}
			// Text in a page's own request is text.
			if w := e.call(role, "GET", "/api/dash/v1/boards?q=pulsus_sa_", nil); w.Code != 200 {
				t.Errorf("on %v: a search for the prefix: %d", on, w.Code)
			}
		}
	})
}

// The feed takes a token, without Origin, and ends with it.
func TestTokenFeed(t *testing.T) {
	old := feedSessionCheck
	feedSessionCheck = 50 * time.Millisecond
	t.Cleanup(func() { feedSessionCheck = old })
	authClusters(t, func(e *authEnv) {
		url := "ws" + strings.TrimPrefix(e.srv.URL, "http") + feedRoute
		for i, on := range []bool{false, true} {
			e.turn(on)
			k := e.program(fmt.Sprint("feed ", i), core.RoleViewer, core.RoleViewer)
			var refused *feedtest.ErrRefused
			if _, err := feedtest.Dial(url, "https://evil.example.net", "Authorization", "Bearer ya29.x", "Cookie", sessionCookie+"=x"); !errors.As(err, &refused) || refused.Status != 401 && refused.Status != 403 {
				t.Errorf("another site's page: %v", err)
			}
			if _, err := feedtest.Dial(url+"?user="+e.ada.ID.String(), "", k.auth()...); !errors.As(err, &refused) || refused.Status != 401 {
				t.Errorf("somebody else's id: %v", err)
			}
			if _, err := feedtest.Dial(url, "", "Authorization", "Token "+k.text); !errors.As(err, &refused) || refused.Status != 401 {
				t.Errorf("a wrong form: %v", err)
			}
			var open []*feedtest.Conn
			for range 10 { // as many as one token may have (TestTokenFeedPlaces)
				c, err := feedtest.Dial(url, "", k.auth()...)
				if err != nil {
					t.Fatal(err)
				}
				open = append(open, c)
			}
			if a := e.send(nil, "GET", "/api/dash/v1/version", "", k.auth()...); a.status != 200 {
				t.Errorf("beside 10 feeds: %d %s", a.status, a.raw)
			}
			time.Sleep(4 * feedSessionCheck)
			if err := open[0].Send([]byte(`{"type":"ping"}`)); err != nil {
				t.Fatal(err)
			}
			if m, err := open[0].Read(5 * time.Second); err != nil || string(m) != `{"type":"pong"}` {
				t.Errorf("%s %v, want a pong", m, err)
			}
			if _, err := e.svc.RevokeToken(context.Background(), asSystem, k.id, ""); err != nil {
				t.Fatal(err)
			}
			for _, c := range open {
				var closed *feedtest.Closed
				if _, err := c.Read(5 * time.Second); !errors.As(err, &closed) || closed.Code != feed.CloseSignedOut {
					t.Fatalf("after the revocation: %v, want close 4401", err)
				}
				_ = c.Close()
			}
		}
	})
}

// The 21st request of a token at once is refused, and another token's isn't.
func TestTokenBusy(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		k, other := e.program("loop", core.RoleViewer, core.RoleViewer), e.program("other", core.RoleViewer, core.RoleViewer)
		hold, in := make(chan struct{}), make(chan struct{}, 40)
		h := readBearer(session(Deps{Auth: e.svc, Org: e.org, Logger: slog.New(slog.DiscardHandler)}, assets{})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			in <- struct{}{}
			<-hold
			if r.Header.Get("X-Panic") != "" {
				panic("x")
			}
		})))
		ask := func(k aToken, kv ...string) *httptest.ResponseRecorder {
			r := httptest.NewRequest("GET", "/api/dash/v1/boards", nil)
			for i := 0; i+1 < len(kv); i += 2 {
				r.Header.Set(kv[i], kv[i+1])
			}
			r.Header.Set("Authorization", "Bearer "+k.text)
			w := httptest.NewRecorder()
			defer func() { _ = recover() }()
			h.ServeHTTP(w, r)
			return w
		}
		var wg sync.WaitGroup
		for i := range 20 {
			wg.Go(func() {
				if i%2 == 0 {
					ask(k, "X-Panic", "1")
					return
				}
				ask(k)
			})
		}
		for range 20 {
			<-in
		}
		last := make(chan *httptest.ResponseRecorder, 1)
		go func() { last <- ask(k) }()
		select {
		case <-in:
			close(hold)
			t.Fatal("the 21st gets in")
		case w := <-last:
			last <- w
		}
		if w := <-last; w.Code != 429 || w.Header().Get("Retry-After") != "1" || !strings.Contains(w.Body.String(), "token.busy") {
			t.Errorf("the 21st: %d %s", w.Code, w.Body)
		}
		close(hold)
		wg.Wait()
		if w := ask(other); w.Code != 200 {
			t.Errorf("another token: %d", w.Code)
		}
		if w := ask(k); w.Code != 200 {
			t.Errorf("after they have ended, some by a panic: %d %s", w.Code, w.Body)
		}
	})
}

// 429 and 503 say when to come back, and an unanswered question is never 401.
func TestTokenAwayAndThrottled(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		k := e.program("terraform", core.RoleViewer, core.RoleViewer)
		if a := e.send(nil, "GET", bootstrapPath, "", k.auth()...); a.status != 200 {
			t.Fatal(a.raw)
		}
		unseen := e.program("unseen", core.RoleViewer, core.RoleViewer)
		e.closeDB()
		if a := e.send(nil, "GET", "/api/dash/v1/version", "", unseen.auth()...); a.status != 503 || a.header.Get("Retry-After") != "1" || a.header.Get("WWW-Authenticate") != "" {
			t.Errorf("a token nobody has seen, the database away: %d %s", a.status, a.raw)
		}
		if a := e.send(nil, "GET", "/api/dash/v1/version", "", k.auth()...); a.status != 200 {
			t.Errorf("a known one: %d %s", a.status, a.raw)
		}
	})
	_, _, e := tokenAnswer(nil, &auth.ThrottledError{RetryAfter: 1500 * time.Millisecond}, "")
	if e.status != 429 || e.retryAfter != "2" {
		t.Errorf("throttled: %+v", e)
	}
}

// itest:service-account-no-login (ENT-002): the name of a service account, which may look like an e-mail, signs nobody in: the answer is an unknown
// e-mail's, whatever the password, its token included.
func TestServiceAccountNoLogin(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		k := e.program("terraform@example.org", core.RoleAdmin, core.RoleAdmin)
		e.turn(true)
		nobody := e.send(nil, "POST", authPasswordPath, signInBody("nobody@example.org", adaPass))
		e.want("nobody", nobody, 401, "sign_in.failed")
		for _, pass := range []string{adaPass, k.text, ""} {
			if a := e.send(nil, "POST", authPasswordPath, signInBody("terraform@example.org", pass)); a.status != 401 || a.raw != nobody.raw || len(a.cookies) != 0 {
				e.t.Errorf("a service account signs in: %d %s", a.status, a.raw)
			}
		}
	})
}
