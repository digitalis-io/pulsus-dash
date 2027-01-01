//go:build itest

package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-address (ENT-017, T11-017): an entry has the address of the client, as the sign-in counts it: never one that the client wrote itself, and none
// while the server can't tell. The server's own work and the commands have none.
func TestAuditAddress(t *testing.T) {
	proxy := auth.NewProxies([]netip.Prefix{netip.MustParsePrefix("10.0.4.0/30"), netip.MustParsePrefix("fd00::4/128")})
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		n := 0
		for _, x := range []struct {
			name, peer, sent, want string
			p                      auth.Proxies
		}{
			{"directly", "192.0.2.7:5000", "", "192.0.2.7", auth.NewProxies(nil)},
			{"directly, with a made-up header", "192.0.2.7:5000", "203.0.113.9", "192.0.2.7", auth.NewProxies(nil)},
			{"not through the proxy, with a made-up header", "192.0.2.7:5000", "203.0.113.9", "192.0.2.7", proxy},
			{"through the proxy", "10.0.4.1:5000", "203.0.113.9", "203.0.113.9", proxy},
			{"through the proxy, with a made-up header", "10.0.4.1:5000", "198.51.100.1, 203.0.113.9", "203.0.113.9", proxy},
			{"through two", "10.0.4.1:5000", "198.51.100.1, 203.0.113.9:4711, 10.0.4.2", "203.0.113.9", proxy},
			{"IPv6 with a port", "[fd00::4]:5000", "[2001:db8::7]:443", "2001:db8::7", proxy},
			{"rubbish", "10.0.4.1:5000", "203.0.113.9, ada@example.org", "10.0.4.1", proxy},
			{"the setting isn't there", "10.0.4.1:5000", "203.0.113.9", "", auth.Proxies{}},
		} {
			svc, srv := e.serve(x.p)
			for deadline := time.Now().Add(5 * time.Second); !svc.On(); time.Sleep(20 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatal("the server doesn't see the switch")
				}
			}
			n++
			r := httptest.NewRequest("POST", "/api/dash/v1/boards", strings.NewReader(auditBoard("root", fmt.Sprint("Board ", n))))
			r.RemoteAddr = x.peer
			r.Header.Set("Content-Type", "application/json")
			if x.sent != "" {
				r.Header.Set("X-Forwarded-For", x.sent)
			}
			r.AddCookie(&http.Cookie{Name: sessionCookie, Value: e.sessions[core.RoleAdmin]}) //nolint:gosec // a request's cookie has no flags
			w := httptest.NewRecorder()
			srv.Config.Handler.ServeHTTP(w, r)
			if w.Code != 201 {
				t.Fatalf("%s: %d %s", x.name, w.Code, w.Body)
			}
			if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT action || ' ' || coalesce(host(ip), '') FROM audit_events ORDER BY at DESC LIMIT 1"); got != "board.create "+x.want {
				t.Errorf("%s: %q, want the address %q", x.name, got, x.want)
			}
		}
	})
}

// Every way to write has it, those of the sign-in service too, which makes its own actors. A command has none.
func TestAuditAddressEverywhere(t *testing.T) {
	rolesClusters(t, func(t *testing.T, e *rolesEnv) {
		var since string
		mark := func() {
			since = storetest.QueryString(t, e.tdb.SuperURL, "SELECT extract(epoch FROM max(at))::text FROM audit_events")
		}
		jar, program := map[string]string{}, e.program("terraform", core.RoleAdmin, core.RoleAdmin)
		if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT count(*)::text FROM audit_events WHERE actor_kind = 'system' AND ip IS NOT NULL"); got != "0" {
			t.Errorf("%s entries of commands have an address", got)
		}
		mark()
		// Through the test's own server, whose peer is a listed proxy.
		do := func(k []string, method, path, body string, kv ...string) string {
			t.Helper()
			a := e.send(jar, method, path, body, append(append([]string{"X-Forwarded-For", "203.0.113.9"}, k...), kv...)...)
			if a.status >= 300 {
				t.Fatalf("%s %s: %d %s", method, path, a.status, a.raw)
			}
			return a.raw
		}
		id := func(raw, name string) string {
			t.Helper()
			var v map[string]any
			if err := json.Unmarshal([]byte(raw), &v); err != nil {
				t.Fatal(err)
			}
			if u, ok := v["user"].(map[string]any); ok {
				v = u
			}
			s, _ := v[name].(string)
			if s == "" {
				t.Fatalf("no %s in %s", name, raw)
			}
			return s
		}
		const own = `"password":"` + adaPass + `"`
		do(nil, "POST", authPasswordPath, signInBody(adaMail, adaPass))
		for _, k := range [][]string{nil, program.auth()} {
			b := id(do(k, "POST", "/api/dash/v1/boards", auditBoard("root", "Checkout")), "uid")
			do(k, "DELETE", "/api/dash/v1/boards/"+b, "", "If-Match", `"1"`)
			do(k, "POST", "/api/dash/v1/folders", `{"title":"Payments `+fmt.Sprint(len(k))+`","parent":"root"}`)
		}
		u := id(do(nil, "POST", usersRoute, `{"email":"new@example.org","name":"New","role":"viewer",`+own+`}`), "id")
		do(nil, "PATCH", usersRoute+"/"+u, `{"name":"Newer"}`, "If-Match", `"1"`)
		do(nil, "POST", "/api/dash/v1/service-accounts", `{"name":"ci","role":"viewer"}`)
		do(nil, "POST", authChangePath, `{"current":"`+adaPass+`","new":"`+vicPass+` too"}`)
		do(nil, "POST", authLogoutPath, `{"everywhere":true}`)
		rows := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT action, coalesce(host(ip), '') FROM audit_events WHERE extract(epoch FROM at) > $1::text::numeric ORDER BY at", since)
		var actions []string
		for _, r := range rows {
			if r[1] != "203.0.113.9" {
				t.Errorf("%s has the address %q", r[0], r[1])
			}
			actions = append(actions, r[0])
		}
		for _, a := range []string{"session.open", "board.create", "board.delete", "folder.create", "user.create", "user.update", "service_account.create", "user.password_change", "session.close"} {
			if !slices.Contains(actions, a) {
				t.Errorf("no %s among %v", a, actions)
			}
		}
		if _, err := e.svc.AddServiceAccount(context.Background(), asSystem, "by a command", core.RoleViewer, ""); err != nil {
			t.Fatal(err)
		}
		if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT action || ' ' || coalesce(host(ip), '-') FROM audit_events ORDER BY at DESC LIMIT 1"); got != "service_account.create -" {
			t.Errorf("a command: %s", got)
		}
	})
}
