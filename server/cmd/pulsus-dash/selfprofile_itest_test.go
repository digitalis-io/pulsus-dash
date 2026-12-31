//go:build itest

package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:self-profiles (T19-019): serve sends its own profiles, once an interval, only when it is told to; a source
// that refuses changes nothing for the server.
func TestServeSendsItsProfiles(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			var mu sync.Mutex
			var names []string
			src := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				names = append(names, r.URL.Query().Get("name")+" "+r.Header.Get("X-Scope-OrgID"))
				mu.Unlock()
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			defer src.Close()
			_, cfg, env := migratedDB(t, c, "selftelemetry:\n  url: "+src.URL+"\n  node: n-1\n")
			off := startServe(t, cfg, env)
			off.waitReady(t)
			off.stop(t)
			if s := off.stderr.String(); strings.Contains(s, "own profiles") {
				t.Errorf("without the option: %s", s)
			}

			s := startServe(t, cfg, append(env, "PULSUS_DASH_SELFTELEMETRY_PROFILES_ENABLED=true", "PULSUS_DASH_SELFTELEMETRY_PROFILES_INTERVAL=15s"))
			s.waitReady(t)
			for end := time.Now().Add(40 * time.Second); !strings.Contains(s.stderr.String(), "self_profiles_dropped"); time.Sleep(100 * time.Millisecond) {
				if time.Now().After(end) {
					t.Fatalf("nothing is sent: %s", s.stderr.String())
				}
			}
			if code, m := s.get(t, "/readyz"); code != 200 {
				t.Errorf("/readyz %d %v", code, m)
			}
			s.stop(t)
			mu.Lock()
			defer mu.Unlock()
			if len(names) < 2 {
				t.Errorf("%d requests", len(names))
			}
			for _, n := range names {
				if !strings.HasPrefix(n, "pulsus-dash{node=n-1,service_version=") || !strings.HasSuffix(n, " pulsus-dash-self") {
					t.Errorf("sent as %q", n)
				}
			}
			if strings.Contains(s.stderr.String(), strings.TrimPrefix(src.URL, "http://")) {
				t.Error("the log names the source")
			}
		})
	}
}
