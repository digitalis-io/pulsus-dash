package push

import (
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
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
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webpush/webpushtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

const testLink = "https://dash.example.test/a/high-latency/0000000000000001/hjamc.hjap9"

var storedSettings = json.RawMessage(`{"subscription":{"endpoint":{"ref":"01890000-0000-7000-8000-0000000000a1"},
	"keys":{"p256dh":{"ref":"01890000-0000-7000-8000-0000000000a2"},"auth":{"ref":"01890000-0000-7000-8000-0000000000a3"}}}}`)

func wantTag(groupID string) string {
	h := sha256.Sum256([]byte("pulsus-push-tag\x00" + groupID))
	return base64.RawURLEncoding.EncodeToString(h[:24])
}

func decoded(t *testing.T, res notify.RenderResult) Envelope {
	t.Helper()
	e, err := DecodeEnvelope(res.Body)
	if err != nil {
		t.Fatalf("DecodeEnvelope: %v", err)
	}
	return e
}

// TestPushRender (ALR-065, §3.3): the envelope carries #630's push as its body, the link as its
// url, the tag of the group id, the lowest SEVn of the firing alerts, the flags; an empty push is
// ErrPushLink; a push without a space links with its whole text; a test job sets flag 1.
func TestPushRender(t *testing.T) {
	n := New(Options{PublicURL: "https://dash.example.test"})
	push := "● Firing (1): HighLatency " + testLink
	rn := &notify.RenderedNotification{Notification: notify.Notification{Status: "firing",
		Alerts: []notify.Alert{{Status: "firing", Labels: map[string]string{"severity": "sev2"}}}}, Push: push, GroupID: "g1"}
	dc := &notify.DeliveryCtx{Settings: storedSettings}
	res, err := n.Render(rn, dc, nil)
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	e := decoded(t, res)
	if e.Body != push || e.URL != testLink || e.Tag != wantTag("g1") || len(e.Tag) != 32 || e.Sev != 2 || e.Flags != 0 || e.Title != "" || res.Kept != 1 {
		t.Errorf("envelope %+v kept %d", e, res.Kept)
	}
	empty := *rn
	empty.Push = ""
	if _, err := n.Render(&empty, dc, nil); !errors.Is(err, model.ErrPushLink) {
		t.Errorf("empty push: %v, want ErrPushLink", err)
	}
	only := *rn
	only.Push = testLink
	if res, err := n.Render(&only, dc, nil); err != nil || decoded(t, res).URL != testLink {
		t.Errorf("link-only push: %v", err)
	}
	test := &notify.DeliveryCtx{Settings: storedSettings, Test: true}
	if res, err := n.Render(rn, test, nil); err != nil || decoded(t, res).Flags != FlagTest {
		t.Errorf("test job: %v", err)
	}
	resolved := *rn
	resolved.Status = "resolved"
	resolved.Alerts = []notify.Alert{{Status: "resolved", Labels: map[string]string{"severity": "SEV4"}},
		{Status: "resolved", Labels: map[string]string{"severity": "SEV3"}}}
	if res, err := n.Render(&resolved, dc, nil); err != nil || decoded(t, res).Flags != FlagResolved || decoded(t, res).Sev != 3 {
		t.Errorf("resolved: %v", err)
	}
	// A digest's composition has no single link: not a push link failure, so its first member is
	// sent alone (notify's packDigest).
	digest := *rn
	digest.Push, digest.Digest = "", &model.Digest{}
	if _, err := n.Render(&digest, dc, nil); err == nil || errors.Is(err, model.ErrPushLink) {
		t.Errorf("digest composition: %v, want a non-link failure", err)
	}
	mixed := *rn
	mixed.Alerts = []notify.Alert{{Status: "resolved", Labels: map[string]string{"severity": "SEV1"}},
		{Status: "firing", Labels: map[string]string{"severity": "sev3"}}, {Status: "firing", Labels: map[string]string{"severity": "P1"}}}
	if res, err := n.Render(&mixed, dc, nil); err != nil || decoded(t, res).Sev != 3 {
		t.Errorf("firing alerts first: %v", err)
	}
	// Firing alerts without a severity: a resolved SEV1 never raises the push (review r1 #2).
	unlabelled := *rn
	unlabelled.Alerts = []notify.Alert{{Status: "resolved", Labels: map[string]string{"severity": "SEV1"}},
		{Status: "firing", Labels: map[string]string{"alertname": "x"}}}
	if res, err := n.Render(&unlabelled, dc, nil); err != nil || decoded(t, res).Sev != 0 {
		t.Errorf("unlabelled firing beside a resolved SEV1: %v", err)
	}
}

// TestPushUrgency (§3.4): auto maps test, resolved and the severity; a set urgency is sent as is.
func TestPushUrgency(t *testing.T) {
	for _, c := range []struct {
		set  string
		e    Envelope
		want string
	}{
		{"auto", Envelope{Flags: FlagTest, Sev: 1}, "normal"},
		{"auto", Envelope{Flags: FlagResolved, Sev: 1}, "low"},
		{"auto", Envelope{Sev: 1}, "high"},
		{"auto", Envelope{Sev: 2}, "high"},
		{"auto", Envelope{Sev: 3}, "normal"},
		{"auto", Envelope{Sev: 4}, "low"},
		{"auto", Envelope{}, "normal"},
		{"", Envelope{Sev: 1}, "high"},
		{"very-low", Envelope{Sev: 1}, "very-low"},
		{"high", Envelope{Flags: FlagResolved}, "high"},
	} {
		if got := urgencyOf(c.set, c.e); got != c.want {
			t.Errorf("urgencyOf(%q, %+v) = %q, want %q", c.set, c.e, got, c.want)
		}
	}
}

// vapidScalar is the RFC 8291 example's sender key (base64url); the VAPID secret holds its hex.
const vapidScalar = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"

type got struct {
	header http.Header
	body   []byte
}

// TestPushSend (§3.4): a 201 is nil with the aes128gcm body that decrypts to the stored envelope,
// TTL, Urgency, the job's Topic and a verifying VAPID JWT; 410, 429 with Retry-After and 413 are
// HTTPStatus; a body that is not an envelope is errBadBody with no request; Gone is 404 and 410.
func TestPushSend(t *testing.T) {
	var mu sync.Mutex
	var reqs []got
	answers := []int{201, 410, 429, 413}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b := make([]byte, r.ContentLength)
		_, _ = r.Body.Read(b)
		mu.Lock()
		i := len(reqs)
		reqs = append(reqs, got{header: r.Header.Clone(), body: b})
		mu.Unlock()
		if answers[i] == 429 {
			w.Header().Set("Retry-After", "3")
		}
		w.WriteHeader(answers[i])
	}))
	defer srv.Close()
	org, _ := core.NewOrgID()
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{})
	ua, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	_, _ = rand.Read(auth)
	scalar, _ := base64.RawURLEncoding.DecodeString(vapidScalar)
	env, err := Envelope{Sev: 1, Body: "b", Tag: "t", URL: "u"}.Encode()
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	var k1, k2 [32]byte
	k1[0], k2[0] = 1, 2
	n := New(Options{AllowHTTP: true, PublicURL: "https://dash.example.test"})
	dcOf := func(body []byte) *notify.DeliveryCtx {
		return &notify.DeliveryCtx{Org: org, IdemKey: k1, Attempt: 1, Timeout: 5 * time.Second, Settings: storedSettings, Body: body,
			Secrets: map[string][]byte{"endpoint": []byte(srv.URL + "/push/abc"), "p256dh": []byte(base64.RawURLEncoding.EncodeToString(ua.PublicKey().Bytes())),
				"auth": []byte(base64.RawURLEncoding.EncodeToString(auth)), "vapid": []byte(hex.EncodeToString(scalar))},
			Egress: eg, Version: "1", Now: time.Now}
	}
	rc, err := n.Send(context.Background(), &notify.RenderedNotification{}, dcOf(env))
	if err != nil || rc.Status != 201 {
		t.Fatalf("201: %+v, %v", rc, err)
	}
	mu.Lock()
	first := reqs[0]
	mu.Unlock()
	h := first.header
	topic := topicOf(k1)
	if h.Get("Content-Encoding") != "aes128gcm" || h.Get("Content-Type") != "application/octet-stream" || h.Get("TTL") != "14400" ||
		h.Get("Urgency") != "high" || h.Get("Topic") != topic || len(topic) != 32 || topicOf(k2) == topic || h.Get("User-Agent") != "pulsus-dash/1" {
		t.Errorf("headers %v (topic %q)", h, topic)
	}
	plain, err := webpushtest.Decrypt(ua, auth, first.body)
	if err != nil || string(plain) != string(env) {
		t.Errorf("decrypt: %q, %v", plain, err)
	}
	verifyVAPID(t, h.Get("Authorization"), scalar, srv.URL)
	for i, want := range []secrets.HTTPStatus{{Code: 410}, {Code: 429, RetryAfter: 3 * time.Second}, {Code: 413}} {
		rc, err := n.Send(context.Background(), &notify.RenderedNotification{}, dcOf(env))
		var hs *secrets.HTTPStatus
		if !errors.As(err, &hs) || hs.Code != want.Code || hs.RetryAfter != want.RetryAfter || rc.Status != want.Code {
			t.Errorf("answer %d: %+v, %v; want %+v", i+1, rc, err, want)
		}
	}
	if _, err := n.Send(context.Background(), &notify.RenderedNotification{}, dcOf([]byte("xx"))); !errors.Is(err, errBadBody) {
		t.Errorf("body xx: %v, want errBadBody", err)
	}
	mu.Lock()
	if len(reqs) != 4 {
		t.Errorf("%d requests, want 4", len(reqs))
	}
	mu.Unlock()
	for _, c := range []int{200, 201, 400, 403, 404, 410, 413, 429, 500} {
		if n.Gone(c) != (c == 404 || c == 410) {
			t.Errorf("Gone(%d) = %v", c, n.Gone(c))
		}
	}
	if n.EndpointKey() != "endpoint" {
		t.Errorf("EndpointKey = %q", n.EndpointKey())
	}
}

// verifyVAPID checks an Authorization header against the key of scalar: k, aud and the signature.
func verifyVAPID(t *testing.T, h string, scalar []byte, origin string) {
	t.Helper()
	priv, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), scalar)
	if err != nil {
		t.Fatal(err)
	}
	pub, _ := priv.PublicKey.Bytes()
	rest, ok := strings.CutPrefix(h, "vapid t=")
	jwt, k, ok2 := strings.Cut(rest, ", k=")
	if !ok || !ok2 || k != base64.RawURLEncoding.EncodeToString(pub) {
		t.Fatalf("Authorization %q", h)
	}
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		t.Fatalf("jwt %q", jwt)
	}
	claims, _ := base64.RawURLEncoding.DecodeString(parts[1])
	var c struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
		Sub string `json:"sub"`
	}
	if err := json.Unmarshal(claims, &c); err != nil || c.Aud != origin || c.Sub != "https://dash.example.test" {
		t.Errorf("claims %s", claims)
	}
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	d := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if len(sig) != 64 || !ecdsa.Verify(&priv.PublicKey, d[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Error("the VAPID signature does not verify")
	}
}
