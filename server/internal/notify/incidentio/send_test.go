package incidentio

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

// receiver is a local HTTP server that answers with a set status and headers and keeps the requests.
type receiver struct {
	*httptest.Server
	mu     sync.Mutex
	status int
	header map[string]string
	reqs   []*http.Request
	bodies []string
}

func newReceiver(t *testing.T) *receiver {
	t.Helper()
	r := &receiver{status: http.StatusAccepted}
	r.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		b, _ := io.ReadAll(req.Body)
		r.mu.Lock()
		defer r.mu.Unlock()
		r.reqs, r.bodies = append(r.reqs, req.Clone(context.Background())), append(r.bodies, string(b))
		w.Header().Set("Content-Type", "application/json")
		for k, v := range r.header {
			w.Header().Set(k, v)
		}
		w.WriteHeader(r.status)
		_, _ = w.Write([]byte(`{"message":"` + testToken + `"}`))
	}))
	t.Cleanup(r.Close)
	return r
}

func (r *receiver) answer(status int, header map[string]string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.status, r.header = status, header
}

// TestIncidentioSend (ALR-055, T16-014, T16-022, #756): the stored bytes are posted to the source's
// path with the token as the bearer; 202 is delivered; 429 keeps its Retry-After; 409, and only 409,
// has the reason conflict and is retried; a redirect is not followed; no error holds the token.
func TestIncidentioSend(t *testing.T) {
	r := newReceiver(t)
	org, _ := core.NewOrgID()
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
	n := New(Options{Base: r.URL, AllowHTTP: true})
	idem := [32]byte{7}
	stored := `{"title":"t","status":"firing"}`
	dc := &notify.DeliveryCtx{Org: org, IdemKey: idem, Attempt: 1, Timeout: 5 * time.Second, Settings: json.RawMessage(settings(goodURL, refA)),
		Body: []byte(stored), Secrets: map[string][]byte{"token": []byte(testToken)}, Egress: eg, Version: "1.2.3", Now: time.Now}
	rc, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc)
	if err != nil || rc.Status != http.StatusAccepted || rc.Resp.ContentType != notify.ContentJSON {
		t.Fatalf("Send: %+v, %v; want 202 json", rc, err)
	}
	req := r.reqs[0]
	if req.Method != http.MethodPost || req.URL.Path != "/v2/alert_events/http/01J8Z3K4M5N6P7Q8R9S0T1V2W3" || req.URL.RawQuery != "" {
		t.Errorf("request %s %s", req.Method, req.URL)
	}
	if req.Header.Get("Authorization") != "Bearer "+testToken || req.Header.Get("Content-Type") != "application/json" ||
		req.Header.Get("User-Agent") != "pulsus-dash/1.2.3" || req.Header.Get("Idempotency-Key") != `"`+hex.EncodeToString(idem[:])+`"` {
		t.Errorf("headers %v", req.Header)
	}
	if r.bodies[0] != stored {
		t.Errorf("body %s, want the stored bytes", r.bodies[0])
	}

	for _, c := range []struct {
		status int
		header map[string]string
		want   notify.Kind
		reason secrets.ReceiverReason
	}{
		{429, map[string]string{"Retry-After": "7"}, notify.KindRateLimited, ""},
		{429, nil, notify.KindRateLimited, ""},
		{409, nil, notify.KindRetryable, "conflict"},
		{408, nil, notify.KindRetryable, ""},
		{503, nil, notify.KindRetryable, ""},
		{302, map[string]string{"Location": r.URL + "/elsewhere"}, notify.KindPermanent, ""},
		{400, nil, notify.KindPermanent, ""},
		{401, nil, notify.KindPermanent, ""},
		{402, nil, notify.KindPermanent, ""},
		{404, nil, notify.KindPermanent, ""},
		{422, nil, notify.KindPermanent, ""},
	} {
		r.answer(c.status, c.header)
		before := len(r.reqs)
		rc, err := n.Send(context.Background(), &notify.RenderedNotification{}, dc)
		var hs *secrets.HTTPStatus
		if !errors.As(err, &hs) || hs.Code != c.status || rc.Status != c.status || hs.Reason != c.reason {
			t.Errorf("%d: %+v, %v; want HTTPStatus with the reason %q", c.status, rc, err, c.reason)
			continue
		}
		if len(r.reqs) != before+1 {
			t.Errorf("%d: %d requests, want 1", c.status, len(r.reqs)-before)
		}
		want := time.Duration(0)
		if c.header["Retry-After"] != "" {
			want = 7 * time.Second
		}
		if hs.RetryAfter != want {
			t.Errorf("%d: Retry-After %v, want %v", c.status, hs.RetryAfter, want)
		}
		o := notify.Classify(secrets.UseAll(nil, func([][]byte) error { return err }), false)
		if o.Kind != c.want || strings.Contains(o.Error, testToken) || strings.Contains(err.Error(), testToken) {
			t.Errorf("%d: outcome %+v, want kind %d without the token", c.status, o, c.want)
		}
	}

	// A stored setting or token that is not acceptable fails before any request.
	r.answer(http.StatusAccepted, nil)
	before := len(r.reqs)
	for _, k := range []string{"", "a b", "a\r\nX-Injected: 1", strings.Repeat("a", 513)} {
		bad := *dc
		bad.Secrets = map[string][]byte{"token": []byte(k)}
		if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, &bad); err == nil || (k != "" && strings.Contains(err.Error(), k)) {
			t.Errorf("token %.20q: %v, want a fixed error", k, err)
		}
	}
	bad := *dc
	bad.Settings = json.RawMessage(settings("https://events.example.test/v2/alert_events/http/abc", refA))
	if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, &bad); err == nil {
		t.Error("another host's URL was sent to")
	}
	bad = *dc
	bad.Secrets = nil
	if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, &bad); err == nil {
		t.Error("sent without a token")
	}
	if len(r.reqs) != before {
		t.Error("a refused send reached the receiver")
	}
}
