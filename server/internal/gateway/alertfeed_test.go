package gateway

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestFeedLimits (T06-021, the gateway's part, #640 §3.2): an upgrade from another origin or
// without Origin is 403 feed.origin; a restricted scope 403 scope.restricted; without a hub 503;
// a message over 4 KiB closes 1009; 61 s without a message (shortened here) closes 1008; a ping is
// answered with a pong.
func TestFeedLimits(t *testing.T) {
	org := core.OrgID(uuid.MustParse("11111111-1111-1111-1111-111111111111"))
	hub := feed.New(feed.Options{RuleRead: core.AllRuleIDsReadable})
	serve := func(d Deps) *httptest.Server {
		s := httptest.NewServer(New(d))
		t.Cleanup(s.Close)
		return s
	}
	ok := serve(Deps{AlertFeed: hub, Org: org})
	wsURL := "ws" + strings.TrimPrefix(ok.URL, "http") + "/api/dash/v1/alerting/feed"
	refused := func(name, url, origin string, status int, reason string) {
		t.Helper()
		c, err := feedtest.Dial(url, origin)
		var r *feedtest.ErrRefused
		if err == nil {
			_ = c.Close()
		}
		if !errors.As(err, &r) || r.Status != status || (reason != "" && !strings.Contains(r.Body, `"reason":"`+reason+`"`)) {
			t.Errorf("%s: %v, want %d %s", name, err, status, reason)
		}
	}
	refused("cross-origin", wsURL, "https://evil.example.test", 403, "feed.origin")
	refused("no Origin", wsURL, "", 403, "feed.origin")
	restricted := serve(Deps{AlertFeed: hub, Org: org, Scope: func(core.Principal) core.DataScope {
		return core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"a"}}})
	}})
	refused("restricted", "ws"+strings.TrimPrefix(restricted.URL, "http")+"/api/dash/v1/alerting/feed", restricted.URL, 403, "scope.restricted")
	none := serve(Deps{Org: org})
	refused("no hub", "ws"+strings.TrimPrefix(none.URL, "http")+"/api/dash/v1/alerting/feed", none.URL, 503, "")

	c, err := feedtest.Dial(wsURL, ok.URL)
	if err != nil {
		t.Fatalf("same-origin upgrade: %v", err)
	}
	if err := c.Send([]byte(`{"type":"ping"}`)); err != nil {
		t.Fatal(err)
	}
	if m, err := c.Read(5 * time.Second); err != nil || string(m) != `{"type":"pong"}` {
		t.Errorf("ping: %s %v, want a pong", m, err)
	}
	if err := c.Send([]byte(`{"type":"ping","pad":"` + strings.Repeat("x", 5<<10) + `"}`)); err != nil {
		t.Fatal(err)
	}
	var closed *feedtest.Closed
	if _, err := c.Read(5 * time.Second); !errors.As(err, &closed) || closed.Code != 1009 {
		t.Errorf("5 KiB message: %v, want close 1009", err)
	}
	_ = c.Close()

	old := feedReadTimeout
	feedReadTimeout = 300 * time.Millisecond
	t.Cleanup(func() { feedReadTimeout = old })
	c, err = feedtest.Dial(wsURL, ok.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if _, err := c.Read(5 * time.Second); !errors.As(err, &closed) || closed.Code != 1008 {
		t.Errorf("silent socket: %v, want close 1008", err)
	}
}
