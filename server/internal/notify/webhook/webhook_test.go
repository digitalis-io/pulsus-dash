package webhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// TestWebhookStoredURLWithSpace (#755 code review r1 #4): a save refuses a URL with whitespace, but
// one stored before that rule with a space in its path, which goes out as %20, is still sent.
func TestWebhookStoredURLWithSpace(t *testing.T) {
	paths := make(chan string, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { paths <- r.RequestURI }))
	defer srv.Close()
	org, _ := core.NewOrgID()
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
	n := New(Options{AllowHTTP: true})
	if err := n.Validate(json.RawMessage(`{"url":{"value":"` + srv.URL + `/my hook"}}`)); err == nil {
		t.Error("a save accepts a URL with a space")
	}
	dc := &notify.DeliveryCtx{Org: org, Attempt: 1, Timeout: 5 * time.Second, Body: []byte(`{}`), Egress: eg,
		Settings: json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"}}`), Secrets: map[string][]byte{"url": []byte(srv.URL + "/my hook")}}
	if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc); err != nil {
		t.Fatalf("a stored URL with a space in its path: %v", err)
	}
	if p := <-paths; p != "/my%20hook" {
		t.Errorf("posted to %q", p)
	}
}

// TestWebhookRequest: the request carries the quoted key, a signature over ts.body, the custom
// header and basic auth, and the stored body verbatim (ALR-055, T16-038).
func TestWebhookRequest(t *testing.T) {
	var mu sync.Mutex
	var got *http.Request
	var gotBody []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		got, gotBody = r.Clone(context.Background()), b
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()
	org, _ := core.NewOrgID()
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
	settings := json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"},
		"headers":[{"name":"X-Team","value":"sre"}],
		"auth":{"kind":"basic","username":"alerts","password":{"ref":"01890000-0000-7000-8000-0000000000a2"}},
		"signing":{"secret":{"ref":"01890000-0000-7000-8000-0000000000a3"}}}`)
	secret := []byte("0123456789abcdef-signing")
	body := []byte(`{"version":"4","stored":"bytes"}`)
	key := testKey()
	dc := &notify.DeliveryCtx{Org: org, IdemKey: key, Attempt: 1, Timeout: 5 * time.Second, Receiver: "r", Settings: settings, Body: body,
		Secrets: map[string][]byte{"url": []byte(srv.URL + "/hook"), "auth.password": []byte("pw-0123"), "signing.secret": secret},
		Egress:  eg, Version: "1.2.3", Now: func() time.Time { return time.Unix(1764763200, 0) }}
	n := New(Options{AllowHTTP: true})
	rc, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc)
	if err != nil {
		t.Fatalf("Send: %v", err)
	}
	if rc.Status != http.StatusOK || rc.Resp.ContentType != notify.ContentJSON || rc.Resp.Length != int64(len(`{"ok":true}`)) {
		t.Errorf("receipt %+v, want 200 json length 11", rc)
	}
	mu.Lock()
	defer mu.Unlock()
	if got == nil {
		t.Fatal("receiver got no request")
	}
	if want := `"` + hex.EncodeToString(key[:]) + `"`; got.Header.Get("Idempotency-Key") != want {
		t.Errorf("Idempotency-Key %q, want %q", got.Header.Get("Idempotency-Key"), want)
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte("1764763200."))
	mac.Write(body)
	if want := "sha256=" + hex.EncodeToString(mac.Sum(nil)); got.Header.Get("X-Pulsus-Signature") != want {
		t.Errorf("signature %q, want %q", got.Header.Get("X-Pulsus-Signature"), want)
	}
	if got.Header.Get("X-Pulsus-Timestamp") != "1764763200" {
		t.Errorf("timestamp %q", got.Header.Get("X-Pulsus-Timestamp"))
	}
	if got.Header.Get("X-Team") != "sre" {
		t.Errorf("X-Team %q, want sre", got.Header.Get("X-Team"))
	}
	if want := "Basic " + base64.StdEncoding.EncodeToString([]byte("alerts:pw-0123")); got.Header.Get("Authorization") != want {
		t.Errorf("Authorization %q, want basic", got.Header.Get("Authorization"))
	}
	if got.Header.Get("Content-Type") != "application/json" || got.Header.Get("User-Agent") != "pulsus-dash/1.2.3" {
		t.Errorf("content type %q, user agent %q", got.Header.Get("Content-Type"), got.Header.Get("User-Agent"))
	}
	if got.Method != http.MethodPost || got.URL.Path != "/hook" {
		t.Errorf("request %s %s, want POST /hook", got.Method, got.URL.Path)
	}
	if string(gotBody) != string(body) {
		t.Errorf("body %q, want the stored bytes %q", gotBody, body)
	}
}

// TestWebhookTruncatedBody: an answer whose body is cut short is still the answer: a 2xx is
// delivered and a 429 keeps its Retry-After (review r1 #3).
func TestWebhookTruncatedBody(t *testing.T) {
	for _, code := range []int{http.StatusOK, http.StatusTooManyRequests} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Retry-After", "7200")
			w.Header().Set("Content-Length", "100")
			w.WriteHeader(code)
			_, _ = w.Write([]byte("short"))
		}))
		org, _ := core.NewOrgID()
		eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
			Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
		dc := &notify.DeliveryCtx{Org: org, IdemKey: testKey(), Attempt: 1, Timeout: 5 * time.Second, Settings: json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"}}`),
			Body: []byte(`{}`), Secrets: map[string][]byte{"url": []byte(srv.URL + "/hook")}, Egress: eg, Version: "1", Now: time.Now}
		rc, err := New(Options{AllowHTTP: true}).Send(context.Background(), &notify.RenderedNotification{}, dc)
		srv.Close()
		if rc.Status != code || rc.Resp.Length != 5 {
			t.Errorf("%d: receipt %+v, want the status and the 5 bytes read", code, rc)
		}
		switch code {
		case http.StatusOK:
			if err != nil {
				t.Errorf("truncated 2xx: %v, want delivered", err)
			}
		default:
			var hs *secrets.HTTPStatus
			if !errors.As(err, &hs) || hs.Code != code || hs.RetryAfter != 7200*time.Second {
				t.Errorf("truncated 429: %v, want HTTPStatus 429 with Retry-After 7200 s", err)
			}
		}
	}
}

// TestWebhookStatusOutOfRange (#600 review r4): a code outside 100-599 is a failed response with
// no kept status, for every job; classified internal, never http_status.
func TestWebhookStatusOutOfRange(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(600) }))
	defer srv.Close()
	org, _ := core.NewOrgID()
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
	dc := &notify.DeliveryCtx{Org: org, IdemKey: testKey(), Attempt: 1, Timeout: 5 * time.Second, Settings: json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"}}`),
		Body: []byte(`{}`), Egress: eg, Version: "1", Now: time.Now}
	dc.Secrets = map[string][]byte{"url": []byte(srv.URL + "/hook")}
	rc, err := New(Options{AllowHTTP: true}).Send(context.Background(), &notify.RenderedNotification{}, dc)
	var hs *secrets.HTTPStatus
	if err == nil || errors.As(err, &hs) {
		t.Errorf("Send = %v, want a failure that is not an HTTP status", err)
	}
	if rc.Status != 0 {
		t.Errorf("receipt status %d, want none kept", rc.Status)
	}
	o := notify.Classify(err, false)
	if o.Kind != notify.KindPermanent || o.Class != secrets.ClassInternal || o.Status != 0 {
		t.Errorf("outcome %+v, want permanent internal without a status", o)
	}
}
