package teams

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// TestTeamsSend (ALR-055, T16-014, #755): the stored card is posted as it is, as JSON, once; 202 is
// delivered; 429 (Retry-After kept), 408 and 5xx are retried, a redirect and every other 4xx are
// not. The URL is in no error, and one that is not https is refused before any request, whatever
// the egress policy allows.
func TestTeamsSend(t *testing.T) {
	var mu sync.Mutex
	var got *http.Request
	var gotBody []byte
	status, retryAfter := http.StatusAccepted, ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		got, gotBody = r.Clone(context.Background()), b
		if retryAfter != "" {
			w.Header().Set("Retry-After", retryAfter)
		}
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(status)
		_, _ = w.Write([]byte("RECEIVER-TEXT"))
	}))
	defer srv.Close()
	org, _ := core.NewOrgID()
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
	const secret = "SENTINEL-sig-9b7Q"
	u := srv.URL + "/workflows/1/invoke?api-version=1&sig=" + secret
	var key [32]byte
	key[0] = 7
	dc := &notify.DeliveryCtx{Org: org, IdemKey: key, Attempt: 1, Timeout: 5 * time.Second,
		Settings: json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000aa"}}`), Body: []byte(`{"type":"message"}`),
		Secrets: map[string][]byte{"url": []byte(u)}, Egress: eg, Version: "1.2.3"}
	n := New(Options{AllowHTTP: true})
	rc, err := n.Send(context.Background(), nil, dc)
	if err != nil || rc.Status != http.StatusAccepted {
		t.Fatalf("Send: %+v, %v; want 202", rc, err)
	}
	mu.Lock()
	if got.Method != http.MethodPost || got.URL.Query().Get("sig") != secret || string(gotBody) != string(dc.Body) {
		t.Errorf("request %s, body %s", got.Method, gotBody)
	}
	if got.Header.Get("Content-Type") != "application/json" || got.Header.Get("User-Agent") != "pulsus-dash/1.2.3" ||
		got.Header.Get("Idempotency-Key") != `"`+hex.EncodeToString(key[:])+`"` {
		t.Errorf("headers %v", got.Header)
	}
	mu.Unlock()
	for _, c := range []struct {
		code int
		ra   string
		want notify.Kind
	}{{429, "3", notify.KindRateLimited}, {408, "", notify.KindRetryable}, {502, "", notify.KindRetryable}, {302, "", notify.KindPermanent},
		{400, "", notify.KindPermanent}, {401, "", notify.KindPermanent}, {404, "", notify.KindPermanent}} {
		mu.Lock()
		status, retryAfter = c.code, c.ra
		mu.Unlock()
		rc, err := n.Update(context.Background(), notify.Receipt{}, nil, dc)
		var hs *secrets.HTTPStatus
		if !errors.As(err, &hs) || hs.Code != c.code || rc.Status != c.code || hs.Reason != "" {
			t.Errorf("%d: %+v, %v; want HTTPStatus %d without a reason", c.code, rc, err, c.code)
			continue
		}
		if c.ra != "" && hs.RetryAfter != 3*time.Second {
			t.Errorf("%d: Retry-After %v, want 3s", c.code, hs.RetryAfter)
		}
		o := notify.Classify(secrets.UseAll(nil, func([][]byte) error { return err }), false)
		if o.Kind != c.want || strings.Contains(o.Error, "SENTINEL") || strings.Contains(o.Error, "RECEIVER") {
			t.Errorf("%d: outcome %+v, want kind %d and no receiver text", c.code, o, c.want)
		}
	}
	mu.Lock()
	got = nil
	mu.Unlock()
	if _, err := New(Options{}).Send(context.Background(), nil, dc); err == nil || strings.Contains(err.Error(), "SENTINEL") {
		t.Errorf("an http URL: %v, want a fixed error", err)
	}
	dc.Secrets = nil
	if _, err := n.Send(context.Background(), nil, dc); err == nil {
		t.Error("no URL: sent")
	}
	mu.Lock()
	if got != nil {
		t.Error("a refused send reached the receiver")
	}
	mu.Unlock()
	srv.Close()
	dc.Secrets = map[string][]byte{"url": []byte(u)}
	if _, err := n.Send(context.Background(), nil, dc); err == nil || strings.Contains(err.Error(), "SENTINEL") {
		t.Errorf("a refused connection: %v, want an error without the URL", err)
	}
}
