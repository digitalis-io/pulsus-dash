package pagerduty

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

// TestPagerDutySend (ALR-055, T16-014, #754): the request posts the stored event with the routing
// key added as its first member, as JSON, to the region's endpoint; 202 is delivered; 429 and 500
// are HTTP statuses the pipeline retries (Retry-After kept) and 400 one it does not; the routing
// key is in no error. A stored key that is not one fails before any request.
func TestPagerDutySend(t *testing.T) {
	var mu sync.Mutex
	var got *http.Request
	var gotBody []byte
	status, retryAfter := http.StatusAccepted, ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		got, gotBody = r.Clone(context.Background()), b
		code, ra := status, retryAfter
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if ra != "" {
			w.Header().Set("Retry-After", ra)
		}
		w.WriteHeader(code)
		_, _ = w.Write([]byte(`{"status":"success","message":"Event processed","dedup_key":"` + testKey + `"}`))
	}))
	defer srv.Close()
	org, _ := core.NewOrgID()
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
	n := New(Options{AllowHTTP: true, URLs: map[string]string{"us": srv.URL + "/v2/enqueue", "eu": srv.URL + "/eu/v2/enqueue"}})
	stored := render(t, rn("firing", groupA, alert("firing", "SEV2", start)), renderCtx("")).Body
	var key [32]byte
	key[0] = 7
	dc := &notify.DeliveryCtx{Org: org, IdemKey: key, Attempt: 1, Timeout: 5 * time.Second, Receiver: "r",
		Settings: json.RawMessage(`{"routingKey":` + refA + `}`), Body: stored, Secrets: map[string][]byte{"routing_key": []byte(testKey)},
		Egress: eg, Version: "1.2.3", Now: func() time.Time { return time.Unix(1764763200, 0) }}
	rc, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc)
	if err != nil || rc.Status != http.StatusAccepted || rc.Resp.ContentType != notify.ContentJSON {
		t.Fatalf("Send: %+v, %v; want 202 json", rc, err)
	}
	mu.Lock()
	if got == nil || got.Method != http.MethodPost || got.URL.Path != "/v2/enqueue" {
		t.Fatalf("request %v", got)
	}
	if got.Header.Get("Content-Type") != "application/json" || got.Header.Get("User-Agent") != "pulsus-dash/1.2.3" ||
		got.Header.Get("Idempotency-Key") != `"`+hex.EncodeToString(key[:])+`"` {
		t.Errorf("headers %v", got.Header)
	}
	if want := `{"routing_key":"` + testKey + `",` + string(stored[1:]); string(gotBody) != want {
		t.Errorf("body\n got %s\nwant %s", gotBody, want)
	}
	valid(t, schema(t), stored)
	mu.Unlock()

	dc.Settings = json.RawMessage(`{"routingKey":` + refA + `,"region":"eu"}`)
	if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc); err != nil {
		t.Fatalf("eu Send: %v", err)
	}
	mu.Lock()
	if got.URL.Path != "/eu/v2/enqueue" {
		t.Errorf("eu path %s", got.URL.Path)
	}
	mu.Unlock()
	dc.Settings = json.RawMessage(`{"routingKey":` + refA + `}`)

	for _, c := range []struct {
		code int
		ra   string
		want notify.Kind
	}{{429, "3", notify.KindRateLimited}, {500, "", notify.KindRetryable}, {503, "", notify.KindRetryable}, {400, "", notify.KindPermanent},
		{404, "", notify.KindPermanent}} {
		mu.Lock()
		status, retryAfter = c.code, c.ra
		mu.Unlock()
		rc, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc)
		var hs *secrets.HTTPStatus
		if !errors.As(err, &hs) || hs.Code != c.code || rc.Status != c.code {
			t.Errorf("%d: %+v, %v; want HTTPStatus %d", c.code, rc, err, c.code)
			continue
		}
		if c.ra != "" && hs.RetryAfter != 3*time.Second {
			t.Errorf("%d: Retry-After %v, want 3s", c.code, hs.RetryAfter)
		}
		if strings.Contains(err.Error(), testKey) {
			t.Errorf("%d: the error names the routing key", c.code)
		}
		// The pipeline's classification of the same answer (secrets.UseAll wraps it).
		werr := secrets.UseAll(nil, func([][]byte) error { return err })
		if o := notify.Classify(werr, false); o.Kind != c.want || strings.Contains(o.Error, testKey) {
			t.Errorf("%d: outcome %+v, want kind %d", c.code, o, c.want)
		}
	}

	mu.Lock()
	got, status, retryAfter = nil, http.StatusAccepted, ""
	mu.Unlock()
	for _, k := range []string{"", "short", testKey + "x", strings.Repeat("é", 16)} {
		dc.Secrets = map[string][]byte{"routing_key": []byte(k)}
		if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc); err == nil || (k != "" && strings.Contains(err.Error(), k)) {
			t.Errorf("key %q: %v, want a fixed error", k, err)
		}
	}
	delete(dc.Secrets, "routing_key")
	if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc); err == nil {
		t.Error("no key: sent")
	}
	dc.Secrets = map[string][]byte{"routing_key": []byte(testKey)}
	dc.Body = []byte(`not an object`)
	if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc); err == nil {
		t.Error("a stored body that is not an object was sent")
	}
	mu.Lock()
	if got != nil {
		t.Error("a refused send reached the receiver")
	}
	mu.Unlock()
}
