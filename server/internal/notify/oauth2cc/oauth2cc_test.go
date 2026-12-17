package oauth2cc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// clock is a settable test clock.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func newClock() *clock { return &clock{t: time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)} }

func (c *clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }

func (c *clock) Add(d time.Duration) { c.mu.Lock(); c.t = c.t.Add(d); c.mu.Unlock() }

// tokenServer is a token endpoint whose answer to request i (from 0) is answer(i, w, r); it
// records each request's Authorization header and body.
type tokenServer struct {
	*httptest.Server
	mu     sync.Mutex
	auths  []string
	bodies []string
	n      atomic.Int64
}

func newTokenServer(t *testing.T, answer func(i int, w http.ResponseWriter, r *http.Request)) *tokenServer {
	t.Helper()
	ts := &tokenServer{}
	ts.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		ts.mu.Lock()
		ts.auths = append(ts.auths, r.Header.Get("Authorization"))
		ts.bodies = append(ts.bodies, string(b))
		ts.mu.Unlock()
		i := int(ts.n.Add(1) - 1)
		answer(i, w, r)
	}))
	t.Cleanup(ts.Close)
	return ts
}

func (ts *tokenServer) count() int { return int(ts.n.Load()) }

// grant answers a JSON token with expires_in (nil: absent).
func grant(token string, expiresIn any) func(int, http.ResponseWriter, *http.Request) {
	return func(_ int, w http.ResponseWriter, _ *http.Request) {
		m := map[string]any{"access_token": token, "token_type": "Bearer"}
		if expiresIn != nil {
			m["expires_in"] = expiresIn
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(m)
	}
}

func newOrg(t *testing.T) core.OrgID {
	t.Helper()
	o, err := core.NewOrgID()
	if err != nil {
		t.Fatal(err)
	}
	return o
}

// egressFor is an egress client allowing http and loopback for orgs.
func egressFor(orgs ...core.OrgID) *egress.Client {
	ex := map[core.OrgID][]netip.Prefix{}
	for _, o := range orgs {
		ex[o] = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	}
	return egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true, Exceptions: ex}, egress.Options{})
}

func tctx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func newTestCache(t *testing.T, now func() time.Time) *Cache {
	t.Helper()
	c, err := NewCache(CacheOptions{Now: now, Version: "1.0.0-test"})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// TestTokenRequestShape (#602, RFC 6749 §4.4): the form and the client authentication, basic and
// body, form-encoded.
func TestTokenRequestShape(t *testing.T) {
	ts := newTokenServer(t, grant("tok-1", 3600))
	org := newOrg(t)
	eg := egressFor(org)
	c := newTestCache(t, nil)
	cfg := Config{TokenURL: ts.URL + "/token", ClientID: "a:b", Audience: "aud", Scopes: []string{"x", "y"}}
	for _, auth := range []string{"basic", "body"} {
		cfg.ClientAuth = auth
		if _, err := c.Get(tctx(t), eg, org, cfg, []byte("p@ss word"), true); err != nil {
			t.Fatalf("%s: %v", auth, err)
		}
	}
	ts.mu.Lock()
	defer ts.mu.Unlock()
	if len(ts.bodies) != 2 {
		t.Fatalf("%d requests, want 2", len(ts.bodies))
	}
	if want := "Basic YSUzQWI6cCU0MHNzK3dvcmQ="; ts.auths[0] != want {
		t.Errorf("basic Authorization %q, want %q (base64 of a%%3Ab:p%%40ss+word)", ts.auths[0], want)
	}
	if want := "grant_type=client_credentials&scope=x+y&audience=aud"; ts.bodies[0] != want {
		t.Errorf("basic body %q, want %q", ts.bodies[0], want)
	}
	if ts.auths[1] != "" {
		t.Errorf("body auth sent Authorization %q, want none", ts.auths[1])
	}
	if want := "grant_type=client_credentials&scope=x+y&audience=aud&client_id=a%3Ab&client_secret=p%40ss+word"; ts.bodies[1] != want {
		t.Errorf("body auth body %q, want %q", ts.bodies[1], want)
	}
}

// TestTokenResponses (#602 §3): the token answers and their results.
func TestTokenResponses(t *testing.T) {
	org := newOrg(t)
	eg := egressFor(org)
	type want struct {
		life   time.Duration // > 0: a token expiring at start + life
		code   int
		reason secrets.ReceiverReason
		ra     time.Duration
	}
	raw := func(code int, body string, hdr map[string]string) func(int, http.ResponseWriter, *http.Request) {
		return func(_ int, w http.ResponseWriter, _ *http.Request) {
			for k, v := range hdr {
				w.Header().Set(k, v)
			}
			w.WriteHeader(code)
			_, _ = io.WriteString(w, body)
		}
	}
	cases := []struct {
		name   string
		answer func(int, http.ResponseWriter, *http.Request)
		want   want
	}{
		{"decimal string", grant("tok", "3600"), want{life: time.Hour}},
		{"integer", grant("tok", 3600), want{life: time.Hour}},
		{"absent", grant("tok", nil), want{life: 300 * time.Second}},
		{"capped", grant("tok", 999999), want{life: 24 * time.Hour}},
		{"zero", grant("tok", 0), want{code: 200, reason: "token_expired"}},
		{"negative", grant("tok", -5), want{code: 200, reason: "token_expired"}},
		{"29 s", grant("tok", 29), want{code: 200, reason: "token_expired"}},
		{"mac", raw(200, `{"access_token":"tok","token_type":"mac","expires_in":3600}`, nil), want{code: 200, reason: "token_response_invalid"}},
		{"CR in token", raw(200, `{"access_token":"to\rk","expires_in":3600}`, nil), want{code: 200, reason: "token_response_invalid"}},
		{"empty token", raw(200, `{"access_token":"","expires_in":3600}`, nil), want{code: 200, reason: "token_response_invalid"}},
		{"70 KiB", raw(200, `{"access_token":"tok","pad":"`+strings.Repeat("x", 70<<10)+`"}`, nil), want{code: 200, reason: "token_response_invalid"}},
		{"not JSON", raw(200, `access_token=tok`, nil), want{code: 200, reason: "token_response_invalid"}},
		{"204", raw(204, ``, nil), want{code: 204, reason: "token_response_invalid"}},
		{"invalid_scope", raw(400, `{"error":"invalid_scope"}`, nil), want{code: 400, reason: "invalid_scope"}},
		{"made-up error", raw(401, `{"error":"made_up"}`, nil), want{code: 401, reason: "other"}},
		{"503 retry-after", raw(503, `oops`, map[string]string{"Retry-After": "2"}), want{code: 503, reason: "other", ra: 2 * time.Second}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clk := newClock()
			c := newTestCache(t, clk.Now)
			ts := newTokenServer(t, tc.answer)
			tok, err := c.Get(tctx(t), eg, org, Config{TokenURL: ts.URL, ClientID: "id"}, []byte("s"), false)
			if tc.want.life > 0 {
				if err != nil {
					t.Fatalf("Get: %v, want a token", err)
				}
				if got := tok.ExpiresAt(); !got.Equal(clk.Now().Add(tc.want.life)) {
					t.Errorf("expiresAt %v, want start + %v", got, tc.want.life)
				}
				if c.Len() != 1 {
					t.Errorf("Len %d, want 1", c.Len())
				}
				return
			}
			var te *secrets.TokenEndpoint
			if !errors.As(err, &te) {
				t.Fatalf("Get: %v, want *secrets.TokenEndpoint", err)
			}
			if te.Code != tc.want.code || te.Reason != tc.want.reason || te.RetryAfter != tc.want.ra {
				t.Errorf("TokenEndpoint %+v, want code %d reason %q retry-after %v", te, tc.want.code, tc.want.reason, tc.want.ra)
			}
			if c.Len() != 0 {
				t.Errorf("Len %d, want nothing cached", c.Len())
			}
		})
	}
	t.Run("denied", func(t *testing.T) {
		c := newTestCache(t, nil)
		_, err := c.Get(tctx(t), egress.New(egress.Policy{Mode: egress.ModeOpen}, egress.Options{}), org,
			Config{TokenURL: "http://token.example.test/t", ClientID: "id"}, []byte("s"), false) // #nosec G101 -- a test URL
		var de *egress.DeniedError
		if !errors.As(err, &de) || de.Reason != "scheme" {
			t.Errorf("Get: %v, want *egress.DeniedError{scheme}", err)
		}
	})
	t.Run("refused", func(t *testing.T) {
		ts := httptest.NewServer(http.NotFoundHandler())
		u := ts.URL
		ts.Close()
		c := newTestCache(t, nil)
		_, err := c.Get(tctx(t), eg, org, Config{TokenURL: u, ClientID: "id"}, []byte("s"), false)
		var te *secrets.TokenEndpoint
		if !errors.As(err, &te) || te.Code != 0 || te.Cause == nil {
			t.Errorf("Get: %v, want *secrets.TokenEndpoint{0, cause}", err)
		}
	})
	t.Run("cancelled", func(t *testing.T) {
		ts := newTokenServer(t, grant("tok", 3600))
		c := newTestCache(t, nil)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err := c.Get(ctx, eg, org, Config{TokenURL: ts.URL, ClientID: "id"}, []byte("s"), false)
		if !errors.Is(err, context.Canceled) {
			t.Errorf("Get: %v, want context.Canceled", err)
		}
	})
}

// TestCacheLifetimes (#602 §3): a token is reused until start + L − min(60 s, L/2); a new
// secret, scopes or organisation is another identity.
func TestCacheLifetimes(t *testing.T) {
	a, b := newOrg(t), newOrg(t)
	eg := egressFor(a, b)
	clk := newClock()
	c := newTestCache(t, clk.Now)
	ts := newTokenServer(t, grant("tok", 3600))
	cfg := Config{TokenURL: ts.URL, ClientID: "id", Scopes: []string{"x"}}
	get := func(org core.OrgID, cfg Config, secret string) {
		t.Helper()
		if _, err := c.Get(tctx(t), eg, org, cfg, []byte(secret), false); err != nil {
			t.Fatal(err)
		}
	}
	get(a, cfg, "s")
	clk.Add(3539 * time.Second)
	get(a, cfg, "s")
	if n := ts.count(); n != 1 {
		t.Errorf("%d requests at 3539 s, want 1", n)
	}
	clk.Add(2 * time.Second)
	get(a, cfg, "s")
	if n := ts.count(); n != 2 {
		t.Errorf("%d requests at 3541 s, want 2", n)
	}
	base := ts.count()
	get(a, cfg, "s2")
	other := cfg
	other.Scopes = []string{"y"}
	get(a, other, "s")
	get(b, cfg, "s")
	if n := ts.count() - base; n != 3 {
		t.Errorf("%d requests for a new secret, scopes and organisation, want 3", n)
	}
	// expires_in absent: 300 s, refreshed after 240 s.
	ts2 := newTokenServer(t, grant("tok", nil))
	cfg2 := Config{TokenURL: ts2.URL, ClientID: "id"}
	get(a, cfg2, "s")
	clk.Add(239 * time.Second)
	get(a, cfg2, "s")
	if n := ts2.count(); n != 1 {
		t.Errorf("%d requests at 239 s, want 1", n)
	}
	clk.Add(2 * time.Second)
	get(a, cfg2, "s")
	if n := ts2.count(); n != 2 {
		t.Errorf("%d requests at 241 s, want 2", n)
	}
}

// TestCacheSlowResponse (#602 §3): the lifetime starts before the request, so a token whose
// lifetime ended in transit is token_expired and never cached.
func TestCacheSlowResponse(t *testing.T) {
	org := newOrg(t)
	ts := newTokenServer(t, func(i int, w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(2 * time.Second):
		case <-r.Context().Done():
		}
		grant("tok", 1)(i, w, r)
	})
	c := newTestCache(t, nil)
	_, err := c.Get(tctx(t), egressFor(org), org, Config{TokenURL: ts.URL, ClientID: "id"}, []byte("s"), false)
	var te *secrets.TokenEndpoint
	if !errors.As(err, &te) || te.Reason != "token_expired" {
		t.Errorf("Get: %v, want token_expired", err)
	}
	if c.Len() != 0 {
		t.Errorf("Len %d, want 0", c.Len())
	}
}

// TestCacheConcurrency (#602 §4): concurrent Gets of one identity make one request; a failed
// leader's waiter requests itself; a cancelled waiter returns at once.
func TestCacheConcurrency(t *testing.T) {
	org := newOrg(t)
	eg := egressFor(org)
	t.Run("one request", func(t *testing.T) {
		ts := newTokenServer(t, func(i int, w http.ResponseWriter, r *http.Request) {
			time.Sleep(200 * time.Millisecond)
			grant("tok", 3600)(i, w, r)
		})
		c := newTestCache(t, nil)
		var wg sync.WaitGroup
		var failed atomic.Int64
		for range 50 {
			wg.Go(func() {
				if _, err := c.Get(tctx(t), eg, org, Config{TokenURL: ts.URL, ClientID: "id"}, []byte("s"), false); err != nil {
					failed.Add(1)
				}
			})
		}
		wg.Wait()
		if n := ts.count(); n != 1 || failed.Load() != 0 {
			t.Errorf("%d requests, %d failed Gets; want 1 request and none failed", n, failed.Load())
		}
	})
	t.Run("failed leader", func(t *testing.T) {
		release := make(chan struct{})
		ts := newTokenServer(t, func(i int, w http.ResponseWriter, r *http.Request) {
			if i == 0 {
				<-release
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			grant("tok", 3600)(i, w, r)
		})
		c := newTestCache(t, nil)
		cfg := Config{TokenURL: ts.URL, ClientID: "id"}
		lead := make(chan error, 1)
		go func() {
			_, err := c.Get(tctx(t), eg, org, cfg, []byte("s"), false)
			lead <- err
		}()
		waitCount(t, ts, 1)
		wait := make(chan error, 1)
		go func() {
			_, err := c.Get(tctx(t), eg, org, cfg, []byte("s"), false)
			wait <- err
		}()
		time.Sleep(50 * time.Millisecond)
		close(release)
		if err := <-lead; err == nil {
			t.Error("the leader got a token from a 503")
		}
		if err := <-wait; err != nil {
			t.Errorf("the waiter: %v, want its own token", err)
		}
		if n := ts.count(); n != 2 {
			t.Errorf("%d requests, want 2", n)
		}
	})
	t.Run("cancelled waiter", func(t *testing.T) {
		release := make(chan struct{})
		ts := newTokenServer(t, func(i int, w http.ResponseWriter, r *http.Request) {
			<-release
			grant("tok", 3600)(i, w, r)
		})
		defer close(release)
		c := newTestCache(t, nil)
		cfg := Config{TokenURL: ts.URL, ClientID: "id"}
		go func() { _, _ = c.Get(tctx(t), eg, org, cfg, []byte("s"), false) }()
		waitCount(t, ts, 1)
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() {
			_, err := c.Get(ctx, eg, org, cfg, []byte("s"), false)
			done <- err
		}()
		time.Sleep(20 * time.Millisecond)
		start := time.Now()
		cancel()
		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) {
				t.Errorf("the cancelled waiter: %v, want context.Canceled", err)
			}
			if took := time.Since(start); took > 50*time.Millisecond {
				t.Errorf("the cancelled waiter returned after %v, want within 50 ms", took)
			}
		case <-time.After(time.Second):
			t.Error("the cancelled waiter did not return")
		}
	})
}

func waitCount(t *testing.T, ts *tokenServer, n int) {
	t.Helper()
	end := time.Now().Add(10 * time.Second)
	for ts.count() < n {
		if time.Now().After(end) {
			t.Fatalf("the token endpoint got %d requests, want %d", ts.count(), n)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestCacheCapRedacted (#602, T18-030): at most Cap tokens; Invalidate drops only the current
// entry; a Token prints "[redacted]" in every form.
func TestCacheCapRedacted(t *testing.T) {
	org := newOrg(t)
	eg := egressFor(org)
	var seq atomic.Int64
	ts := newTokenServer(t, func(i int, w http.ResponseWriter, r *http.Request) {
		grant("tok-"+strconv.FormatInt(seq.Add(1), 10)+"-SENTINEL", 3600)(i, w, r)
	})
	c := newTestCache(t, nil)
	for i := range 1025 {
		if _, err := c.Get(tctx(t), eg, org, Config{TokenURL: ts.URL, ClientID: "id-" + strconv.Itoa(i)}, []byte("s"), false); err != nil {
			t.Fatal(err)
		}
	}
	if n := c.Len(); n != 1024 {
		t.Errorf("Len %d after 1,025 identities, want 1024", n)
	}
	cfg := Config{TokenURL: ts.URL, ClientID: "inv"}
	t1, err := c.Get(tctx(t), eg, org, cfg, []byte("s"), false)
	if err != nil {
		t.Fatal(err)
	}
	t2, err := c.Get(tctx(t), eg, org, cfg, []byte("s"), true)
	if err != nil {
		t.Fatal(err)
	}
	before := ts.count()
	c.Invalidate(t1) // stale: the entry is t2's
	if got, err := c.Get(tctx(t), eg, org, cfg, []byte("s"), false); err != nil || !got.Cached() || ts.count() != before {
		t.Errorf("after a stale Invalidate: %v, cached %v, %d new requests; want the kept entry", err, got.Cached(), ts.count()-before)
	}
	c.Invalidate(t2)
	if got, err := c.Get(tctx(t), eg, org, cfg, []byte("s"), false); err != nil || got.Cached() || ts.count() != before+1 {
		t.Errorf("after the current Invalidate: %v, cached %v, %d new requests; want a new request", err, got.Cached(), ts.count()-before)
	}
	var out bytes.Buffer
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x", "%d"} {
		fmt.Fprintf(&out, verb+"\n", t2)
	}
	j, _ := json.Marshal(map[string]any{"t": t2})
	out.Write(j)
	txt, _ := t2.MarshalText()
	out.Write(txt)
	slog.New(slog.NewJSONHandler(&out, nil)).Info("t", "token", t2)
	slog.New(slog.NewTextHandler(&out, nil)).Info("t", "token", t2)
	if strings.Contains(out.String(), "SENTINEL") || !strings.Contains(out.String(), "[redacted]") {
		t.Errorf("a token printed its value: %s", out.String())
	}
	if !strings.Contains(t2.Authorization(), "SENTINEL") {
		t.Error("Authorization does not carry the token")
	}
}

// TestExpiresInBounds (#602 code review r1 #3): non-positive and overflowing expires_in values are
// classified before any duration arithmetic: never a positive lifetime from a negative value.
func TestExpiresInBounds(t *testing.T) {
	org := newOrg(t)
	eg := egressFor(org)
	for _, tc := range []struct {
		raw  string
		life time.Duration // 0: token_expired
	}{
		{"-9223372037", 0}, {"-9223372036854775808", 0}, {"-99999999999999999999", 0}, {`"-9223372037"`, 0}, {"0", 0},
		{"9223372037", 24 * time.Hour}, {"99999999999999999999", 24 * time.Hour}, {`"9223372037"`, 24 * time.Hour}, {"86400", 24 * time.Hour},
	} {
		t.Run(tc.raw, func(t *testing.T) {
			clk := newClock()
			c := newTestCache(t, clk.Now)
			ts := newTokenServer(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				_, _ = io.WriteString(w, `{"access_token":"tok","expires_in":`+tc.raw+`}`)
			})
			tok, err := c.Get(tctx(t), eg, org, Config{TokenURL: ts.URL, ClientID: "id"}, []byte("s"), false)
			if tc.life == 0 {
				var te *secrets.TokenEndpoint
				if !errors.As(err, &te) || te.Reason != "token_expired" || c.Len() != 0 {
					t.Errorf("Get: %v (len %d), want token_expired and nothing cached", err, c.Len())
				}
				return
			}
			if err != nil || !tok.ExpiresAt().Equal(clk.Now().Add(tc.life)) {
				t.Errorf("Get: %v, expiresAt %v; want start + %v", err, tok.ExpiresAt(), tc.life)
			}
		})
	}
}
