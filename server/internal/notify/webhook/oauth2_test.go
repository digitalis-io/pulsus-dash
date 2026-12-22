package webhook

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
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
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/oauth2cc"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/oauth2cc/oauth2cctest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// oauthRig is an OAuth2 webhook's world: a TLS token endpoint and a TLS receiver (httptest's one
// certificate, trusted through tls.caCertPem), an egress client and a token cache.
type oauthRig struct {
	org      core.OrgID
	eg       *egress.Client
	cache    *oauth2cc.Cache
	n        *Notifier
	token    *httptest.Server
	recv     *httptest.Server
	tokens   atomic.Int64
	mu       sync.Mutex
	auths    []string
	answer   func(i int, w http.ResponseWriter, r *http.Request)
	caPEM    string
	settings json.RawMessage
}

func newOAuthRig(t *testing.T, answer func(i int, w http.ResponseWriter, r *http.Request)) *oauthRig {
	t.Helper()
	g := &oauthRig{answer: answer}
	g.org, _ = core.NewOrgID()
	g.token = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := g.tokens.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"tok-` + strconv.FormatInt(n, 10) + `","token_type":"bearer","expires_in":3600}`))
	}))
	t.Cleanup(g.token.Close)
	g.recv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		i := len(g.auths)
		g.auths = append(g.auths, r.Header.Get("Authorization"))
		g.mu.Unlock()
		g.answer(i, w, r)
	}))
	t.Cleanup(g.recv.Close)
	g.caPEM = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: g.token.Certificate().Raw}))
	g.eg = egress.New(egress.Policy{Mode: egress.ModeOpen, Exceptions: map[core.OrgID][]netip.Prefix{g.org: {netip.MustParsePrefix("127.0.0.0/8")}}},
		egress.Options{})
	var err error
	if g.cache, err = oauth2cc.NewCache(oauth2cc.CacheOptions{}); err != nil {
		t.Fatal(err)
	}
	g.n = New(Options{Tokens: g.cache})
	s := map[string]any{"url": map[string]any{"ref": "01890000-0000-7000-8000-0000000000a1"}, "urlScheme": "https",
		"auth": map[string]any{"kind": "oauth2", "tokenUrl": g.token.URL + "/token", "clientId": "dash",
			"clientSecret": map[string]any{"ref": "01890000-0000-7000-8000-0000000000a2"}, "binding": Binding(g.token.URL+"/token", g.caPEM)},
		"tls": map[string]any{"caCertPem": g.caPEM}}
	g.settings, _ = json.Marshal(s)
	return g
}

// dc is a delivery context of the rig with url as the url secret.
func (g *oauthRig) dc(url string, test bool) *notify.DeliveryCtx {
	return &notify.DeliveryCtx{Org: g.org, IdemKey: testKey(), Attempt: 1, Test: test, Timeout: 30 * time.Second, Settings: g.settings,
		Body: []byte(`{}`), Egress: g.eg, Version: "1", Now: time.Now,
		Secrets: map[string][]byte{"url": []byte(url), "auth.client_secret": []byte("s3cret")}}
}

func (g *oauthRig) acquire(t *testing.T, test bool) oauth2cc.Token {
	t.Helper()
	tok, err := g.n.AcquireToken(context.Background(), g.dc(g.recv.URL+"/hook", test))
	if err != nil {
		t.Fatalf("AcquireToken: %v", err)
	}
	tt, ok := tok.(oauth2cc.Token)
	if !ok {
		t.Fatalf("AcquireToken returned %T, want oauth2cc.Token", tok)
	}
	return tt
}

func (g *oauthRig) send(tok any) error {
	dc := g.dc(g.recv.URL+"/hook", false)
	dc.Token = tok
	_, err := g.n.Send(context.Background(), &notify.RenderedNotification{}, dc)
	return err
}

// TestOAuth2NeedsHTTPS (#602 §3): an OAuth2 receiver is https whatever allow_http says; a kept
// URL without a recorded scheme must be entered again; a stored http url is refused before any
// request.
func TestOAuth2NeedsHTTPS(t *testing.T) {
	n := New(Options{AllowHTTP: true})
	httpURL := strings.Replace(oauth2(""), "https://hook", "http://hook", 1)
	if fs := fieldsOf(t, n, httpURL); !hasField(fs, "/url", "contact.url.https_required") {
		t.Errorf("written http url: %+v, want https_required at /url", fs)
	}
	keptNoScheme := strings.Replace(oauth2(""), oauthURL, `"url":{"ref":"01890000-0000-7000-8000-0000000000a1"}`, 1)
	if fs := fieldsOf(t, n, keptNoScheme); !hasField(fs, "/url", "contact.url.https_required") {
		t.Errorf("kept url without urlScheme: %+v, want https_required at /url", fs)
	}
	keptHTTPS := strings.Replace(keptNoScheme, `{"url"`, `{"urlScheme":"https","url"`, 1)
	if fs := fieldsOf(t, n, oauth2("")); len(fs) > 0 {
		t.Errorf("written https url: %+v", fs)
	}
	if fs := fieldsOf(t, n, keptHTTPS); len(fs) > 0 {
		t.Errorf("kept https url: %+v", fs)
	}
	if fs := fieldsOf(t, n, `{"url":{"value":"http://hook.example.test/x"}}`); len(fs) > 0 {
		t.Errorf("an ordinary http webhook with allow_http: %+v", fs)
	}
	g := newOAuthRig(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	g.n = New(Options{AllowHTTP: true, Tokens: g.cache})
	stored := "http://" + strings.TrimPrefix(g.recv.URL, "https://") + "/hook"
	_, err := g.n.AcquireToken(context.Background(), g.dc(stored, false))
	var de *egress.DeniedError
	if !errors.As(err, &de) || de.Reason != egress.ReasonScheme {
		t.Errorf("AcquireToken with an http url: %v, want DeniedError{scheme}", err)
	}
	dc := g.dc(stored, false)
	dc.Token = oauth2cctest.Token("t", time.Now().Add(time.Hour))
	if _, err := g.n.Send(context.Background(), &notify.RenderedNotification{}, dc); !errors.As(err, &de) || de.Reason != egress.ReasonScheme {
		t.Errorf("Send with an http url: %v, want DeniedError{scheme}", err)
	}
	// The same with the notifier serve builds while allow_http is off (#767).
	g.n = New(Options{Tokens: g.cache})
	de = nil
	if _, err := g.n.AcquireToken(context.Background(), g.dc(stored, false)); !errors.As(err, &de) || de.Reason != egress.ReasonScheme {
		t.Errorf("AcquireToken with an http url, allow_http off: %v, want DeniedError{scheme}", err)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.tokens.Load() != 0 || len(g.auths) != 0 {
		t.Errorf("%d token and %d receiver requests, want none", g.tokens.Load(), len(g.auths))
	}
}

// TestSendTokenRejected (#602 §4): a cached token the receiver answers 401 is dropped and the
// attempt retryable (token_rejected); the next acquire fetches a new one and delivers. A fresh
// token's 401 is the receiver's own answer: permanent.
func TestSendTokenRejected(t *testing.T) {
	g := newOAuthRig(t, func(i int, w http.ResponseWriter, _ *http.Request) {
		if i == 0 || i == 2 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	g.acquire(t, false)
	t1 := g.acquire(t, false)
	if !t1.Cached() || g.tokens.Load() != 1 {
		t.Fatalf("second acquire: cached %v after %d token requests, want a cached token", t1.Cached(), g.tokens.Load())
	}
	err := g.send(t1)
	var hs *secrets.HTTPStatus
	if !errors.As(err, &hs) || hs.Code != 401 || hs.Reason != "token_rejected" {
		t.Fatalf("Send with a rejected cached token: %v, want HTTPStatus{401, token_rejected}", err)
	}
	if o := notify.Classify(secrets.UseAll(nil, func([][]byte) error { return err }), false); o.Kind != notify.KindRetryable {
		t.Errorf("token_rejected kind %v, want retryable", o.Kind)
	}
	t2 := g.acquire(t, false)
	if t2.Cached() || g.tokens.Load() != 2 {
		t.Fatalf("acquire after the rejection: cached %v after %d token requests, want a new token", t2.Cached(), g.tokens.Load())
	}
	if err := g.send(t2); err != nil {
		t.Fatalf("Send with the new token: %v", err)
	}
	g.mu.Lock()
	auths := append([]string(nil), g.auths...)
	g.mu.Unlock()
	if len(auths) != 2 || auths[0] != "Bearer tok-1" || auths[1] != "Bearer tok-2" {
		t.Errorf("Authorization headers %q, want Bearer tok-1 then Bearer tok-2", auths)
	}
	fresh := g.acquire(t, true)
	if fresh.Cached() {
		t.Fatal("a test send's token came from the cache")
	}
	err = g.send(fresh)
	if !errors.As(err, &hs) || hs.Code != 401 || hs.Reason != "" {
		t.Fatalf("Send with a rejected fresh token: %v, want a plain HTTPStatus 401", err)
	}
	if o := notify.Classify(secrets.UseAll(nil, func([][]byte) error { return err }), false); o.Kind != notify.KindPermanent {
		t.Errorf("a fresh token's 401 kind %v, want permanent", o.Kind)
	}
}

// TestSendDeadlineAtExpiry (#602 §4): the send's deadline is the token's expiry; a token with less
// than the wire margin left is not sent at all.
func TestSendDeadlineAtExpiry(t *testing.T) {
	seen := make(chan time.Time, 4)
	g := newOAuthRig(t, func(_ int, w http.ResponseWriter, r *http.Request) {
		seen <- time.Now()
		select {
		case <-time.After(20 * time.Second):
		case <-r.Context().Done():
		}
		w.WriteHeader(http.StatusOK)
	})
	start := time.Now()
	exp := start.Add(12 * time.Second)
	err := g.send(oauth2cctest.Token("t", exp))
	took := time.Since(start)
	o := notify.Classify(secrets.UseAll(nil, func([][]byte) error { return err }), false)
	if err == nil || o.Class != secrets.ClassTimeout || took > 12500*time.Millisecond {
		t.Errorf("Send = %v (class %q) after %v, want a timeout within 12.5 s", err, o.Class, took)
	}
	select {
	case at := <-seen:
		if !at.Before(exp) {
			t.Errorf("the request reached the receiver at %v, after the token's expiry %v", at, exp)
		}
	default:
		t.Error("the receiver saw no request")
	}
	if err := g.send(oauth2cctest.Token("t", time.Now().Add(9*time.Second))); !errors.Is(err, notify.ErrNotSent) {
		t.Errorf("Send with 9 s left: %v, want notify.ErrNotSent", err)
	}
	if len(seen) != 0 {
		t.Error("a token under the wire margin reached the receiver")
	}
}
