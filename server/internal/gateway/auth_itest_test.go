//go:build itest

package gateway

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	boardsvc "github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static/statictest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// Only these throwaway databases have these users.
const (
	adaMail = "ada@example.org"
	adaPass = "correct horse battery"
	vicMail = "vic@example.org"
	vicPass = "zebra teich 41 lampe" // #nosec G101 -- a password of a throwaway database
)

type authEnv struct {
	t        *testing.T
	tdb      *storetest.TestDB
	org      core.OrgID
	svc      *auth.Service
	gather   *auditlog.Gatherer // of the first server
	srv      *httptest.Server
	log      *bytes.Buffer
	ada, vic core.User
	assets   *static.Set
	closeDB  func() // of the last server started
	still    atomic.Pointer[time.Time]
}

// elapsed is the clock of the servers' memory of sessions and tokens.
func (e *authEnv) elapsed() time.Time {
	if t := e.still.Load(); t != nil {
		return *t
	}
	return time.Now()
}

// stop stops that clock: what a server remembers from now on stays fresh, however long the test takes.
func (e *authEnv) stop() {
	now := time.Now()
	e.still.Store(&now)
}

func authClusters(t *testing.T, f func(e *authEnv)) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			t.Cleanup(cancel)
			e := &authEnv{t: t, tdb: storetest.NewDB(t, c), log: &bytes.Buffer{}}
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, e.tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatal(err)
			}
			e.svc, e.srv = e.serve(auth.NewProxies([]netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}))
			add := func(mail, name, role, password string) core.User {
				u, err := e.svc.AddUser(ctx, core.Actor{Kind: core.ActorSystem}, auth.NewUser{Email: mail, Name: name, Role: role, Password: password}, "")
				if err != nil {
					t.Fatal(err)
				}
				return u
			}
			e.ada, e.vic = add(adaMail, "Ada Okafor", core.RoleAdmin, adaPass), add(vicMail, "Vic Marsh", core.RoleViewer, vicPass)
			f(e)
		})
	}
}

// serve starts a server on the test's database.
func (e *authEnv) serve(p auth.Proxies) (*auth.Service, *httptest.Server) {
	e.t.Helper()
	db, err := store.Open(context.Background(), e.tdb.AppURL, 8)
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(db.Close)
	e.closeDB = db.Close
	install, err := db.InstallState(context.Background())
	if err != nil {
		e.t.Fatal(err)
	}
	e.org = install.BootstrapOrg
	log := slog.New(slog.NewJSONHandler(e.log, &slog.HandlerOptions{Level: slog.LevelDebug}))
	g := auditlog.NewGatherer(db, e.org, log)
	if e.gather == nil {
		e.gather = g
	}
	svc, err := auth.New(auth.Options{DB: db, Org: e.org, Logger: log, Proxies: p, Elapsed: e.elapsed, Refused: g.Note})
	if err != nil {
		e.t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	e.t.Cleanup(stop)
	go svc.Watch(ctx)
	bs := boardsvc.New(db, nil)
	srv := httptest.NewServer(New(Deps{Logger: log, Assets: e.assets, Auth: svc, Refused: g.Note, Leavers: bs, Org: e.org, Bootstrap: db.BootstrapView, Boards: bs, Folders: bs, Now: time.Now,
		AlertFeed: feed.New(feed.Options{RuleRead: core.AllRuleIDsReadable})}))
	e.t.Cleanup(srv.Close)
	return svc, srv
}

// turn sets the switch and waits until the server holds to it.
func (e *authEnv) turn(on bool) {
	e.t.Helper()
	storetest.Exec(e.t, e.tdb.SuperURL, "UPDATE install_state SET sign_in_since = CASE WHEN $1 THEN now() END", on)
	for deadline := time.Now().Add(5 * time.Second); e.svc.On() != on; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			e.t.Fatal("the server doesn't see the switch")
		}
	}
}

type answer struct {
	status  int
	header  http.Header
	raw     string
	cookies map[string]*http.Cookie
}

func (a answer) reason() string {
	var v struct {
		Error struct {
			Hint map[string]any `json:"hint"`
		} `json:"error"`
	}
	_ = json.Unmarshal([]byte(a.raw), &v)
	s, _ := v.Error.Hint["reason"].(string)
	return s
}

// send sends one request; jar holds the browser's cookies and takes the new ones.
func (e *authEnv) send(jar map[string]string, method, path, body string, kv ...string) answer {
	e.t.Helper()
	return e.sendTo(e.srv.URL, jar, method, path, body, kv...)
}

func (e *authEnv) sendTo(base string, jar map[string]string, method, path, body string, kv ...string) answer {
	e.t.Helper()
	r, err := http.NewRequest(method, base+path, strings.NewReader(body))
	if err != nil {
		e.t.Fatal(err)
	}
	for k, v := range jar {
		r.AddCookie(&http.Cookie{Name: k, Value: v}) //nolint:gosec // a request's cookie has no flags
	}
	for i := 0; i+1 < len(kv); i += 2 {
		r.Header.Add(kv[i], kv[i+1])
	}
	resp, err := http.DefaultClient.Do(r) // #nosec G704 -- the test's own server
	if err != nil {
		e.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	a := answer{status: resp.StatusCode, header: resp.Header, raw: string(b), cookies: map[string]*http.Cookie{}}
	for _, c := range resp.Cookies() {
		a.cookies[c.Name] = c
		if jar != nil {
			if jar[c.Name] = c.Value; c.MaxAge < 0 {
				delete(jar, c.Name)
			}
		}
	}
	return a
}

func (e *authEnv) want(what string, a answer, status int, reason string) {
	e.t.Helper()
	if a.status != status || a.reason() != reason {
		e.t.Errorf("%s: %d %q %s, want %d %q", what, a.status, a.reason(), a.raw, status, reason)
	}
}

func signInBody(mail, password string) string {
	b, _ := json.Marshal(map[string]string{"email": mail, "password": password})
	return string(b)
}

const bootstrapPath = "/api/dash/v1/bootstrap"

// Off, everything is as before: the bootstrap's bytes, the local principal, and no way to try a password (#60).
func TestSignInOff(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		a := e.send(nil, "GET", bootstrapPath, "")
		if a.status != 200 || !strings.Contains(a.raw, `"id":"local"`) || !strings.Contains(a.raw, `"can_sign_out":false`) || strings.Contains(a.raw, "sign_in") {
			t.Errorf("the bootstrap while off: %d %s", a.status, a.raw)
		}
		e.want("sign-in while off", e.send(nil, "POST", authPasswordPath, signInBody(adaMail, adaPass)), 409, "sign_in.off")
		e.want("change while off", e.send(nil, "POST", authChangePath, `{"current":"x","new":"y"}`), 409, "sign_in.off")
		e.want("a page of the local user", e.send(nil, "GET", bootstrapPath, "", userHeader, "local"), 200, "")
		e.want("a page of a user from before", e.send(nil, "GET", bootstrapPath, "", userHeader, e.ada.ID.String()), 401, "user_changed")
		if a := e.send(nil, "GET", authOptionsPath, ""); a.status != 200 || a.raw != `{"sign_in":false,"ready":true,"methods":["password"]}`+"\n" {
			t.Errorf("options: %d %s", a.status, a.raw)
		}
	})
}

// On, nobody gets past the gateway without a session, and with one only as far as the role goes (#60).
// Sign-in turned on, and a server that hasn't read it yet: from that moment no request is served for the local user, since the database
// refuses it (#60 part E).
func TestSignInNotReadYet(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		paths := []string{"/api/dash/v1/boards", "/api/dash/v1/board-tree", "/api/dash/v1/me/starred-boards", bootstrapPath}
		for _, p := range paths {
			e.want("off, "+p, e.send(nil, "GET", p, ""), 200, "")
		}
		unread := 0
		for round := range 8 {
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE install_state SET sign_in_since = now()")
			for i := range paths {
				p := paths[(i+round)%len(paths)] // each is the first once
				off := !e.svc.On()
				a := e.send(nil, "GET", p, "")
				if a.status != 401 && (a.status != 503 || p != bootstrapPath) {
					t.Errorf("GET %s, the switch not read %v: %d %s", p, off, a.status, a.raw)
				}
				if off {
					unread++
					// The page that was turned away asks this next, and would go on if it heard that sign-in is off.
					if o := e.send(nil, "GET", authOptionsPath, ""); p != "/api/dash/v1/me/starred-boards" && !strings.Contains(o.raw, `"sign_in":true`) {
						t.Errorf("after GET %s: %s", p, o.raw)
					}
				}
			}
			e.want("a write", e.send(nil, "POST", "/api/dash/v1/boards", `{"spec":{"title":"x","panels":[],"sections":[]},"folder":"personal"}`), 401, "signed_out")
			e.turn(false)
		}
		if unread == 0 {
			t.Error("the server had always read the switch: nothing was tested")
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM boards"); n != 0 {
			t.Errorf("%d boards were written", n)
		}
	})
}

func TestSignInOn(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		e.turn(true)
		for _, x := range [][2]string{{"GET", bootstrapPath}, {"GET", "/api/dash/v1/boards"}, {"POST", "/api/dash/v1/boards"}, {"POST", "/api/dash/v1/query/promql/range"},
			{"GET", "/"}, {"GET", "/index.html"}, {"GET", "/b/x"}, {"GET", "/%61uth/options"}, {"GET", "/nothing"}, {"GET", "/api/dash/v1/alerting/feed"},
			{"POST", authChangePath}} {
			a := e.send(map[string]string{sessionCookie: "made up"}, x[0], x[1], "{}")
			e.want(x[0]+" "+x[1]+" without a session", a, 401, "signed_out")
			if strings.Contains(a.raw, "html") {
				t.Errorf("%s: %s", x[1], a.raw)
			}
		}
		for _, p := range []string{"/healthz", "/startupz", authOptionsPath} {
			if a := e.send(nil, "GET", p, ""); a.status != 200 {
				t.Errorf("GET %s = %d, want 200", p, a.status)
			}
		}
		if a := e.send(nil, "POST", cspReportPath, "[]", "Content-Type", "application/reports+json", "Sec-Fetch-Site", "cross-site"); a.status == 401 || a.status == 403 {
			t.Errorf("a CSP report = %d", a.status)
		}

		for what, body := range map[string]string{ // #nosec G101 -- passwords of a throwaway database
			"an unknown property": `{"email":"a@b","password":"x","` + adaPass + `":1}`, "no password": `{"email":"a@b"}`,
			"an array": `[]`, "two documents": signInBody(adaMail, "x") + "{}", "a property twice": `{"email":"a@b","password":"x","password":"y"}`} {
			if a := e.send(nil, "POST", authPasswordPath, body); a.status != 400 || strings.Contains(a.raw, adaPass) {
				t.Errorf("%s: %d %s", what, a.status, a.raw)
			}
		}
		// 8 KB is the limit, and one byte more is refused.
		full := signInBody(adaMail, "x")
		full += strings.Repeat(" ", 8192-len(full))
		e.want("a body of 8 KB", e.send(nil, "POST", authPasswordPath, full), 401, "sign_in.failed")
		if a := e.send(nil, "POST", authPasswordPath, full+" "); a.status != 413 {
			t.Errorf("a body over 8 KB: %d", a.status)
		}
		// itest:sign-in-same-answer over HTTP: equal but the request's id.
		wrong, unknown := e.send(nil, "POST", authPasswordPath, signInBody(adaMail, "not the password")), e.send(nil, "POST", authPasswordPath, signInBody("nobody@example.org", "not the password"))
		e.want("a wrong password", wrong, 401, "sign_in.failed")
		for _, a := range []answer{wrong, unknown} {
			a.header.Del("X-Request-Id")
			a.header.Del("Date")
		}
		if wrong.raw != unknown.raw || fmt.Sprint(wrong.header) != fmt.Sprint(unknown.header) || len(wrong.cookies) != 0 {
			t.Errorf("a wrong password and an unknown user differ:\n%v %s\n%v %s", wrong.header, wrong.raw, unknown.header, unknown.raw)
		}

		ada := map[string]string{}
		a := e.send(ada, "POST", authPasswordPath, signInBody("ADA@example.org", adaPass))
		if a.status != 200 || strings.TrimSpace(a.raw) != `{"user_id":"`+e.ada.ID.String()+`"}` || a.header.Get("Cache-Control") != "no-store" {
			t.Fatalf("sign in: %d %v %s", a.status, a.header.Get("Cache-Control"), a.raw)
		}
		for name, age := range map[string]int{sessionCookie: 14 * 86400, deviceCookie: 180 * 86400} {
			c := a.cookies[name]
			if c == nil || !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" || c.MaxAge != age || len(c.Value) != 43 {
				t.Errorf("the cookie %s isn't as it should be (value left out)", name)
			}
		}
		b := e.send(ada, "GET", bootstrapPath, "", userHeader, e.ada.ID.String())
		var boot struct {
			Principal  map[string]string `json:"principal"`
			SignIn     bool              `json:"sign_in"`
			CanSignOut bool              `json:"can_sign_out"`
		}
		if err := json.Unmarshal([]byte(b.raw), &boot); err != nil || b.status != 200 || !boot.SignIn || !boot.CanSignOut ||
			fmt.Sprint(boot.Principal) != fmt.Sprint(map[string]string{"id": e.ada.ID.String(), "name": "Ada Okafor", "email": adaMail, "role": "admin"}) {
			t.Errorf("Ada's bootstrap: %d %s", b.status, b.raw)
		}
		// What she writes is hers.
		if a := e.send(ada, "POST", "/api/dash/v1/boards", `{"spec":{"title":"Lag","panels":[],"sections":[]}}`); a.status != 201 {
			t.Errorf("Ada's board: %d %s", a.status, a.raw)
		}
		if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT author_kind || ' ' || author_id FROM board_versions"); got != "user "+e.ada.ID.String() {
			t.Errorf("the board's author: %s", got)
		}
		e.want("a write from another site with her cookie", e.send(ada, "POST", "/api/dash/v1/boards", "{}", "Sec-Fetch-Site", "cross-site"), 403, "cross_origin")
		e.want("a page of somebody else", e.send(ada, "GET", bootstrapPath, "", userHeader, e.vic.ID.String()), 401, "user_changed")
		e.want("a page from before the switch", e.send(ada, "GET", bootstrapPath, "", userHeader, "local"), 401, "user_changed")

		vic := map[string]string{}
		if a := e.send(vic, "POST", authPasswordPath, signInBody(vicMail, vicPass)); a.status != 200 {
			t.Fatalf("Vic: %d %s", a.status, a.raw)
		}
		e.want("a viewer", e.send(vic, "GET", bootstrapPath, ""), 200, "")
		e.want("a viewer's board", e.send(vic, "POST", "/api/dash/v1/boards", "{}"), 403, "board.write")

		// Ada's old tab doesn't sign Vic out; Vic's does.
		e.want("sign-out from somebody else's page", e.send(vic, "POST", authLogoutPath, "", userHeader, e.ada.ID.String()), 401, "user_changed")
		e.want("Vic's session after it", e.send(vic, "GET", bootstrapPath, ""), 200, "")
		id := vic[sessionCookie]
		if a := e.send(vic, "POST", authLogoutPath, `{"everywhere":true}`, userHeader, e.vic.ID.String()); a.status != 204 || a.cookies[sessionCookie] == nil || a.cookies[sessionCookie].MaxAge >= 0 {
			t.Errorf("sign-out: %d %s", a.status, a.raw)
		}
		e.want("the session after sign-out", e.send(map[string]string{sessionCookie: id}, "GET", bootstrapPath, ""), 401, "signed_out")
		if a := e.send(vic, "POST", authLogoutPath, ""); a.status != 204 {
			t.Errorf("sign-out again: %d %s", a.status, a.raw)
		}

		// The user's own new password.
		old := ada[sessionCookie]
		a = e.send(ada, "POST", authChangePath, `{"current":"not the password","new":"a quite other sentence"}`)
		if a.status != 400 || !strings.Contains(a.raw, `"/current"`) || !strings.Contains(a.raw, "password.wrong") {
			t.Errorf("a wrong current password: %d %s", a.status, a.raw)
		}
		if a = e.send(ada, "POST", authChangePath, `{"current":"`+adaPass+`","new":"short"}`); a.status != 400 || !strings.Contains(a.raw, "password.weak.length") || a.reason() != "password.weak" {
			t.Errorf("a short one: %d %s", a.status, a.raw)
		}
		if a = e.send(ada, "POST", authChangePath, `{"current":"`+adaPass+`","new":"a quite other sentence"}`); a.status != 204 || ada[sessionCookie] == old {
			t.Errorf("the change: %d %s", a.status, a.raw)
		}
		e.want("the session before", e.send(map[string]string{sessionCookie: old}, "GET", bootstrapPath, ""), 401, "signed_out")
		if a = e.send(ada, "GET", bootstrapPath, ""); a.status != 200 {
			t.Errorf("the session after: %d %s", a.status, a.raw)
		}
		for what, secret := range map[string]string{"a password": adaPass, "a typed password": "not the password", "a new password": "quite other", "Vic's password": vicPass,
			"a session's id": old, "Vic's session": id, "a device's id": ada[deviceCookie], "a hash": "argon2id", "a typed e-mail": "nobody@example.org"} {
			if strings.Contains(e.log.String(), secret) {
				t.Errorf("the log holds %s", what)
			}
		}
		if !strings.Contains(e.log.String(), `"result":"failed","reason":"wrong","address":"127.0.0.1"`) {
			t.Error("the log says nothing of a failed sign-in")
		}
	})
}

// A temporary password and the limits over HTTP; row 1 of the second plan review: behind a proxy that is
// trusted, 300 failures of one client keep out nobody else, and without the setting nobody signs in.
func TestSignInHTTPLimits(t *testing.T) {
	authClusters(t, func(e *authEnv) {
		e.turn(true)
		const from = "X-Forwarded-For"
		statuses := map[int]int{}
		for i := range 300 {
			// What the client wrote itself stands before what the proxy added.
			a := e.send(nil, "POST", authPasswordPath, signInBody(fmt.Sprintf("u%d@example.org", i), "not the password"), from, fmt.Sprintf("10.9.8.%d, 203.0.113.66", i%250))
			statuses[a.status]++
		}
		if statuses[401] != 30 || statuses[429] != 270 {
			t.Errorf("300 failures of one client: %v, want 30 × 401 and 270 × 429", statuses)
		}
		a := e.send(nil, "POST", authPasswordPath, signInBody(adaMail, adaPass), from, "203.0.113.66")
		e.want("that client, with a right password", a, 429, "sign_in.throttled")
		if s := a.header.Get("Retry-After"); s == "" || s == "0" {
			t.Errorf("Retry-After %q", s)
		}
		if a := e.send(nil, "POST", authPasswordPath, signInBody(adaMail, adaPass), from, "203.0.113.7"); a.status != 200 {
			t.Errorf("another client behind the same proxy: %d %s", a.status, a.raw)
		}

		temporary, err := e.svc.ResetPassword(context.Background(), core.Actor{Kind: core.ActorSystem}, e.vic, "")
		if err != nil {
			t.Fatal(err)
		}
		a = e.send(nil, "POST", authPasswordPath, signInBody(vicMail, temporary), from, "203.0.113.7")
		e.want("a temporary password", a, 403, "password.change_required")
		if len(a.cookies) != 0 {
			t.Error("a temporary password sets a cookie")
		}
		body, _ := json.Marshal(map[string]string{"email": vicMail, "password": temporary, "new_password": "vic marsh was here"}) // #nosec G101 -- a password of a throwaway database
		if a = e.send(nil, "POST", authPasswordPath, string(body), from, "203.0.113.7"); a.status != 400 || !strings.Contains(a.raw, "/new_password") || !strings.Contains(a.raw, "password.weak.name") {
			t.Errorf("a weak own password: %d %s", a.status, a.raw)
		}
		body, _ = json.Marshal(map[string]string{"email": vicMail, "password": temporary, "new_password": "a quite other sentence"}) // #nosec G101 -- a password of a throwaway database
		if a = e.send(nil, "POST", authPasswordPath, string(body), from, "203.0.113.7"); a.status != 200 || a.cookies[sessionCookie] == nil {
			t.Errorf("an own password: %d %s", a.status, a.raw)
		}

		// A server that can't tell clients apart lets nobody sign in; sessions from elsewhere hold on it.
		_, blind := e.serve(auth.Proxies{})
		ada := map[string]string{}
		time.Sleep(2100 * time.Millisecond) // its switch was read as off when it started
		e.want("without server.trusted_proxies", e.sendTo(blind.URL, nil, "POST", authPasswordPath, signInBody(adaMail, adaPass)), 503, "sign_in.trusted_proxies")
		e.send(ada, "POST", authPasswordPath, signInBody(adaMail, adaPass), from, "203.0.113.7")
		if a := e.sendTo(blind.URL, ada, "GET", bootstrapPath, ""); a.status != 200 {
			t.Errorf("a session on that server: %d %s", a.status, a.raw)
		}
	})
}

// The live feed ends with 4401 when its session does, or the switch moves (#60); a page of somebody else gets none.
func TestFeedSession(t *testing.T) {
	old := feedSessionCheck
	feedSessionCheck = 50 * time.Millisecond
	t.Cleanup(func() { feedSessionCheck = old })
	authClusters(t, func(e *authEnv) {
		url := "ws" + strings.TrimPrefix(e.srv.URL, "http") + "/api/dash/v1/alerting/feed"
		dial := func(user string, jar map[string]string) (*feedtest.Conn, error) {
			return feedtest.Dial(url+"?user="+user, e.srv.URL, "Cookie", sessionCookie+"="+jar[sessionCookie])
		}
		closes := func(what string, c *feedtest.Conn) {
			t.Helper()
			defer func() { _ = c.Close() }()
			var closed *feedtest.Closed
			if _, err := c.Read(10 * time.Second); !errors.As(err, &closed) || closed.Code != feed.CloseSignedOut {
				t.Errorf("%s: %v, want close 4401", what, err)
			}
		}
		stays := func(what string, c *feedtest.Conn) {
			t.Helper()
			time.Sleep(4 * feedSessionCheck)
			if err := c.Send([]byte(`{"type":"ping"}`)); err != nil {
				t.Fatal(err)
			}
			if m, err := c.Read(5 * time.Second); err != nil || string(m) != `{"type":"pong"}` {
				t.Errorf("%s: %s %v, want a pong", what, m, err)
			}
		}
		local, err := dial("local", nil)
		if err != nil {
			t.Fatal(err)
		}
		stays("the local user's feed", local)
		e.turn(true)
		closes("the local user's feed once sign-in is on", local)
		var refused *feedtest.ErrRefused
		if _, err := dial("", nil); !errors.As(err, &refused) || refused.Status != 401 {
			t.Errorf("a feed without a session: %v", err)
		}
		ada := map[string]string{}
		e.send(ada, "POST", authPasswordPath, signInBody(adaMail, adaPass))
		if _, err := dial(uuid.NewString(), ada); !errors.As(err, &refused) || refused.Status != 401 || !strings.Contains(refused.Body, "user_changed") {
			t.Errorf("a feed for somebody else's page: %v", err)
		}
		mine, err := dial(e.ada.ID.String(), ada)
		if err != nil {
			t.Fatal(err)
		}
		stays("Ada's feed", mine)
		e.send(ada, "POST", authLogoutPath, "")
		closes("Ada's feed after sign-out", mine)
	})
}

// itest:document-choice: what a browser gets that opens an address. Signed out it is the sign-in page there, with the
// headers of a document and never stored; what isn't a navigation, and the API whoever asks, stay 401.
func TestDocumentChoice(t *testing.T) {
	const page = "<!doctype html><title>sign in</title>"
	authClusters(t, func(e *authEnv) {
		files := statictest.DefaultFiles()
		files["signin.html"], files["favicon.svg"] = []byte(page), []byte("<svg/>")
		set, err := static.Verify(statictest.Build(files, statictest.Key()), []ed25519.PublicKey{statictest.Public(statictest.Key())})
		if err != nil {
			t.Fatal(err)
		}
		e.assets = set
		e.log = &bytes.Buffer{} // the server before goes on writing to its own
		e.svc, e.srv = e.serve(auth.NewProxies(nil))
		html := []string{"Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"}
		app := string(statictest.IndexHTML)
		open := func(jar map[string]string, path string, status int, body, cache string) {
			t.Helper()
			a := e.send(jar, "GET", path, "", html...)
			if a.status != status || a.raw != body || a.header.Get("Cache-Control") != cache {
				t.Errorf("%s: %d %s %q, want %d %s %q", path, a.status, a.header.Get("Cache-Control"), a.raw, status, cache, body)
			}
			for _, kv := range documentHeaders {
				if kv[0] != "Cache-Control" && a.header.Get(kv[0]) != kv[1] {
					t.Errorf("%s: %s is %q", path, kv[0], a.header.Get(kv[0]))
				}
			}
		}
		pages := []string{"/", "/t/default/board/x?from=now-1h&to=now", "/a/r1/0011223344556677/x", "/index.html", "/signin.html", "/nope"}
		open(nil, "/t/default/boards", 200, app, "no-cache")
		open(nil, "/signin.html", 200, app, "no-cache") // off: as any address that names nothing

		e.turn(true)
		for _, p := range pages {
			open(nil, p, 200, page, "no-store")
			open(map[string]string{sessionCookie: strings.Repeat("A", 43)}, p, 200, page, "no-store")
		}
		if a := e.send(nil, "HEAD", "/", "", html...); a.status != 200 || a.raw != "" {
			t.Errorf("HEAD /: %d %q", a.status, a.raw)
		}
		for _, p := range pages { // no navigation
			if a := e.send(nil, "GET", p, ""); a.status != 401 || a.reason() != "signed_out" {
				t.Errorf("%s without Accept: %d %s", p, a.status, a.raw)
			}
		}
		for _, p := range []string{"/api/dash/v1/bootstrap", "/api/nope", "/%61pi/dash/v1/bootstrap", "/api", "/auth/password/change"} {
			if a := e.send(nil, "GET", p, "", html...); a.status != 401 || a.reason() != "signed_out" {
				t.Errorf("%s: %d %s, want 401 for the API", p, a.status, a.raw)
			}
		}
		if a := e.send(nil, "POST", "/t/default/boards", "", html...); a.status != 401 {
			t.Errorf("a POST: %d", a.status)
		}
		for _, p := range []string{"/healthz", "/startupz", "/readyz", "/auth/options", "/assets/app.js", "/asset-manifest.json", "/favicon.svg"} {
			if a := e.send(nil, "GET", p, "", html...); strings.Contains(a.raw, "<title>") || a.status == 401 {
				t.Errorf("%s: %d %q, want its own answer", p, a.status, a.raw)
			}
		}

		jar := map[string]string{}
		if a := e.send(jar, "POST", "/auth/password", `{"email":"`+adaMail+`","password":"`+adaPass+`"}`); a.status != 200 {
			t.Fatalf("sign-in: %d", a.status)
		}
		open(jar, "/t/default/boards", 200, app, "no-cache")
		open(jar, "/signin.html", 200, app, "no-cache")

		e.closeDB() // nobody is told that they are signed out while nobody can know
		open(map[string]string{sessionCookie: strings.Repeat("A", 43)}, "/t/default/boards", 200, app, "no-store")
		if a := e.send(nil, "GET", "/api/dash/v1/bootstrap", "", html...); a.status != 503 && a.status != 401 {
			t.Errorf("the bootstrap: %d", a.status)
		}

		delete(files, "signin.html")
		if e.assets, err = static.Verify(statictest.Build(files, statictest.Key()), []ed25519.PublicKey{statictest.Public(statictest.Key())}); err != nil {
			t.Fatal(err)
		}
		e.log = &bytes.Buffer{} // the server before goes on writing to its own
		e.svc, e.srv = e.serve(auth.NewProxies(nil))
		e.turn(true)
		open(nil, "/t/default/boards", 200, app, "no-store")
	})
}
