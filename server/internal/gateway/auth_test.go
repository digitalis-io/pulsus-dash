package gateway

import (
	"bytes"
	"crypto/ed25519"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static/statictest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// authOf is a sign-in service whose database is never asked.
func authOf(t *testing.T, on bool) *auth.Service {
	t.Helper()
	db, err := store.Open(t.Context(), "postgres://nobody@127.0.0.1:1/none", 4)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	s, err := auth.New(auth.Options{DB: db, On: on})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// unit:cross-origin (#60 §2, T18 §4): every write of another site's page is refused before anything reads it. Where
// the browser doesn't say, Origin against Host decides, but only while sign-in is on: a proxy that sets its own
// Host must not empty the boards. The application's own requests pass, through the development proxy too.
func TestCrossOrigin(t *testing.T) {
	off, on := New(Deps{Auth: authOf(t, false)}), New(Deps{Auth: authOf(t, true)})
	h := off
	send := func(method, path string, kv ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://dash.example.org"+path, strings.NewReader("{}"))
		for i := 0; i+1 < len(kv); i += 2 {
			r.Header.Set(kv[i], kv[i+1])
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	refused := func(w *httptest.ResponseRecorder) bool {
		return w.Code == http.StatusForbidden && strings.Contains(w.Body.String(), `"reason":"cross_origin"`)
	}
	n := 0
	err := chi.Walk(h.(chi.Routes), func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions || strings.Contains(route, "*") {
			return nil
		}
		n++
		path := strings.NewReplacer("{", "", "}", "").Replace(route)
		for _, sw := range []bool{false, true} {
			h = off
			if sw {
				h = on
			}
			for name, x := range map[string]struct {
				off bool // refused while sign-in is off too
				kv  []string
			}{
				"another site":             {true, []string{"Sec-Fetch-Site", "cross-site", "Origin", "https://evil.example.net"}},
				"a sibling":                {true, []string{"Sec-Fetch-Site", "same-site", "Origin", "https://other.example.org"}},
				"a proxy's own Host":       {false, []string{"Origin", "http://boards.example.org"}},
				"a page without an origin": {false, []string{"Origin", "null"}},
			} {
				if w, want := send(method, path, x.kv...), (sw || x.off) && path != cspReportPath; refused(w) != want {
					t.Errorf("%s %s from %s, sign-in %v: %d, want refused %v", method, path, name, sw, w.Code, want)
				}
			}
		}
		for name, kv := range map[string][]string{
			"the application":                     {"Sec-Fetch-Site", "same-origin", "Origin", "http://dash.example.org"},
			"an older browser on the application": {"Origin", "http://dash.example.org"},
			"the development proxy":               {"Sec-Fetch-Site", "same-origin", "Origin", "http://localhost:5173"},
			"a program":                           nil,
		} {
			if w := send(method, path, kv...); refused(w) {
				t.Errorf("%s %s from %s is refused", method, path, name)
			}
		}
		return nil
	})
	if err != nil || n < 30 {
		t.Fatalf("%d writing routes, %v", n, err)
	}
	if w := send(http.MethodGet, "/api/dash/v1/bootstrap", "Sec-Fetch-Site", "cross-site"); refused(w) {
		t.Error("a link from another site is refused")
	}
}

// The operator learns why: both hosts and what to do, at most once a minute, whether it was served or refused.
func TestHostMismatchLogged(t *testing.T) {
	for _, on := range []bool{false, true} {
		var log bytes.Buffer
		now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		svc := authOf(t, on)
		h := New(Deps{Auth: svc, Logger: slog.New(slog.NewJSONHandler(&log, nil)), Now: func() time.Time { return now }})
		send := func(kv ...string) {
			r := httptest.NewRequest(http.MethodPost, "http://10.0.0.5:8080/auth/password/change", strings.NewReader("{}"))
			for i := 0; i+1 < len(kv); i += 2 {
				r.Header.Set(kv[i], kv[i+1])
			}
			h.ServeHTTP(httptest.NewRecorder(), r)
		}
		lines := func() int { return strings.Count(log.String(), `"msg":"origin_host_mismatch"`) }
		send()
		send("Origin", "http://10.0.0.5:8080")
		send("Origin", "http://boards.example.org", "Sec-Fetch-Site", "same-origin")
		send("Origin", "https://evil.example.net", "Sec-Fetch-Site", "cross-site")
		if lines() != 0 || len(svc.Stats()) != 0 {
			t.Fatalf("logged without a cause: %s", log.String())
		}
		send("Origin", "http://boards.example.org")
		for _, want := range []string{`"level":"WARN"`, `"origin_host":"boards.example.org"`, `"host":"10.0.0.5:8080"`, fmt.Sprintf(`"refused":%v`, on), "must pass on the Host"} {
			if !strings.Contains(log.String(), want) {
				t.Errorf("sign-in %v: no %s in %s", on, want, log.String())
			}
		}
		if at := svc.Stats()["hostMismatchAtMs"]; at != now.UnixMilli() {
			t.Errorf("noted at %v", at)
		}
		now = now.Add(59 * time.Second)
		send("Origin", "http://boards.example.org")
		if lines() != 1 {
			t.Errorf("%d lines within a minute", lines())
		}
		now = now.Add(time.Second)
		send("Origin", "http://"+strings.Repeat("x", 4000))
		if lines() != 2 || log.Len() > 4000 {
			t.Errorf("%d lines after a minute, %d bytes", lines(), log.Len())
		}
	}
}

// Without the service nothing changes, and the sign-in routes answer 503.
func TestAuthRoutesWithoutService(t *testing.T) {
	h := New(Deps{})
	for _, x := range [][2]string{{"GET", authOptionsPath}, {"POST", authPasswordPath}, {"POST", authLogoutPath}, {"POST", authChangePath}} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(x[0], x[1], strings.NewReader("{}")))
		if w.Code != http.StatusServiceUnavailable {
			t.Errorf("%s %s = %d, want 503", x[0], x[1], w.Code)
		}
	}
}

// Without a session a browser gets the files of the client build, but no document (#60 §7).
func TestPublicFiles(t *testing.T) {
	files := statictest.DefaultFiles()
	files["worker.js"] = []byte("//")
	set, err := static.Verify(statictest.Build(files, statictest.Key()), []ed25519.PublicKey{statictest.Public(statictest.Key())})
	if err != nil {
		t.Fatal(err)
	}
	a := assets{set: set}
	for path, want := range map[string]bool{"/assets/x.js": true, "/worker.js": true, "/": false, "/index.html": false, "/signin.html": false, "/b/abc": false, "/nothing.js": false, "": false} {
		if a.public(path) != want {
			t.Errorf("public(%q) = %v, want %v", path, !want, want)
		}
	}
}
