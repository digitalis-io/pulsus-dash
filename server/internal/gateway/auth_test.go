package gateway

import (
	"crypto/ed25519"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static/statictest"
)

// unit:cross-origin (#60 §2, T18 §4): every write of another site's page is refused before anything reads it,
// whether sign-in is on or not; the application's own requests pass, through the development proxy too.
func TestCrossOrigin(t *testing.T) {
	h := New(Deps{})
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
		for name, kv := range map[string][]string{
			"another site":             {"Sec-Fetch-Site", "cross-site", "Origin", "https://evil.example.net"},
			"a sibling":                {"Sec-Fetch-Site", "same-site", "Origin", "https://other.example.org"},
			"an older browser":         {"Origin", "https://evil.example.net"},
			"a page without an origin": {"Origin", "null"},
		} {
			if w := send(method, path, kv...); refused(w) == (path == cspReportPath) {
				t.Errorf("%s %s from %s: %d", method, path, name, w.Code)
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
