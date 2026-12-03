package webhook

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

func at(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return t
}

// testKey is the fixed idempotency key of the golden bodies: bytes 0x01 … 0x20.
func testKey() [32]byte {
	var k [32]byte
	for i := range k {
		k[i] = byte(i + 1)
	}
	return k
}

func alert(status, instance, starts string, ends *time.Time, fp string) notify.Alert {
	return notify.Alert{Status: status, Labels: map[string]string{"alertname": "HighLatency", "instance": instance, "team": "sre"},
		Annotations: map[string]string{"summary": "p99 latency above 500 ms"}, StartsAt: at(starts), EndsAt: ends,
		GeneratorURL: "https://dash.example.test/alerting/rules/high-latency", Fingerprint: fp, RuleID: uuid.MustParse("01890000-0000-7000-8000-000000000001")}
}

func fixture(status, reason string, alerts ...notify.Alert) *notify.RenderedNotification {
	return &notify.RenderedNotification{Notification: notify.Notification{V: 1, GroupKey: `{}:{alertname="HighLatency"}`, Status: status,
		RouteID: "root", Reason: reason, RoutePath: []string{"root"},
		GroupLabels:       map[string]string{"alertname": "HighLatency"},
		CommonLabels:      map[string]string{"alertname": "HighLatency", "team": "sre"},
		CommonAnnotations: map[string]string{"summary": "p99 latency above 500 ms"}, Alerts: alerts}}
}

func renderCtx(maxAlerts int) *notify.DeliveryCtx {
	s, _ := json.Marshal(map[string]any{"url": map[string]string{"ref": "01890000-0000-7000-8000-0000000000aa"}, "maxAlerts": maxAlerts})
	return &notify.DeliveryCtx{IdemKey: testKey(), Receiver: "SRE pager", Settings: s, PublicURL: "https://dash.example.test", Version: "1.0.0"}
}

func schema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "wire", "schemas", "webhook-v4.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatalf("compile schema: %v", err)
	}
	return sch
}

// TestWebhookBodyGolden: the rendered body equals the recorded contract and validates against
// wire/schemas/webhook-v4.schema.json (contract:endpoints-v1, ALR-055).
func TestWebhookBodyGolden(t *testing.T) {
	sch := schema(t)
	ended := at("2026-12-03T11:30:00Z")
	cases := []struct {
		golden string
		max    int
		n      *notify.RenderedNotification
	}{
		{"firing.json", 2, fixture("firing", "first",
			alert("resolved", "c", "2026-12-03T11:00:00Z", &ended, "00000000000000c3"),
			alert("firing", "b", "2026-12-03T12:05:00Z", nil, "00000000000000b2"),
			alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1"))},
		{"resolved.json", 0, fixture("resolved", "resolved", alert("resolved", "c", "2026-12-03T11:00:00Z", &ended, "00000000000000c3"))},
	}
	for _, tc := range cases {
		t.Run(tc.golden, func(t *testing.T) {
			got, err := New(Options{}).Render(tc.n, renderCtx(tc.max), redact.Default())
			if err != nil {
				t.Fatalf("Render: %v", err)
			}
			want, err := os.ReadFile(filepath.Join("testdata", tc.golden))
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, bytes.TrimRight(want, "\n")) {
				t.Errorf("body:\n got %s\nwant %s", got, want)
			}
			inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(got))
			if err != nil {
				t.Fatalf("body is not JSON: %v", err)
			}
			if err := sch.Validate(inst); err != nil {
				t.Errorf("body does not validate: %v", err)
			}
		})
	}
}

// TestRenderRedactsDefault: the default policy masks addresses in every value and the whole value
// of secret-named keys (T16-019, T18-024).
func TestRenderRedactsDefault(t *testing.T) {
	a := alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1")
	a.Labels = map[string]string{"owner": "ops@example.test", "token": "abc123def456"}
	a.Annotations = map[string]string{"description": "contact ana@example.test now"}
	n := &notify.RenderedNotification{Notification: notify.Notification{V: 1, GroupKey: "g", Status: "firing",
		Reason: "first, escalated by lee@example.test", Alerts: []notify.Alert{a}}}
	dc := renderCtx(0)
	dc.PublicURL = "https://dash.example.test/?contact=kim@example.test"
	body, err := New(Options{}).Render(n, dc, redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	s := string(body)
	if c := strings.Count(s, "[redacted-email]"); c != 4 {
		t.Errorf("[redacted-email] %d times, want 4 (label, annotation, notificationReason, externalURL): %s", c, s)
	}
	if c := strings.Count(s, "[redacted]"); c != 1 {
		t.Errorf("[redacted] %d times, want 1: %s", c, s)
	}
	for _, leak := range []string{"ops@example.test", "ana@example.test", "abc123def456", "lee@example.test", "kim@example.test"} {
		if strings.Contains(s, leak) {
			t.Errorf("body contains %q", leak)
		}
	}
}

// TestRenderGroupKeyHashed: the body's groupKey is the hex SHA-256 of the internal group key, so
// a group label value never leaves through it; the group label itself passes the policy
// (#604 plan review).
func TestRenderGroupKeyHashed(t *testing.T) {
	const protected = "C-998877"
	n := fixture("firing", "first", alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1"))
	n.GroupKey = `{}:{token="` + protected + `"}`
	n.GroupLabels = map[string]string{"token": protected}
	body, err := New(Options{}).Render(n, renderCtx(0), redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	if strings.Contains(string(body), protected) {
		t.Errorf("body contains the protected value: %s", body)
	}
	sum := sha256.Sum256([]byte(n.GroupKey))
	if !strings.Contains(string(body), `"groupKey":"`+hex.EncodeToString(sum[:])+`"`) {
		t.Errorf("groupKey is not the hex SHA-256 of the internal group key: %s", body)
	}
}

// TestRenderRedactsKeys: label and annotation keys pass the policy too; two keys that mask alike
// are both kept with a deterministic suffix (review r3).
func TestRenderRedactsKeys(t *testing.T) {
	a := alert("firing", "a", "2026-12-03T12:00:00Z", nil, "00000000000000a1")
	a.Labels = map[string]string{"b@example.test": "2", "a@example.test": "1"}
	a.Annotations = map[string]string{"c@example.test": "note"}
	n := &notify.RenderedNotification{Notification: notify.Notification{V: 1, GroupKey: "g", Status: "firing", Reason: "first", Alerts: []notify.Alert{a}}}
	var first []byte
	for i := range 2 {
		body, err := New(Options{}).Render(n, renderCtx(0), redact.Default())
		if err != nil {
			t.Fatalf("Render: %v", err)
		}
		s := string(body)
		for _, leak := range []string{"a@example.test", "b@example.test", "c@example.test"} {
			if strings.Contains(s, leak) {
				t.Errorf("body contains %q", leak)
			}
		}
		if !strings.Contains(s, `"labels":{"[redacted-email]":"1","[redacted-email]#2":"2"}`) ||
			!strings.Contains(s, `"annotations":{"[redacted-email]":"note"}`) {
			t.Errorf("redacted keys not kept with suffixes: %s", s)
		}
		if i == 0 {
			first = body
		} else if string(first) != s {
			t.Error("two renders differ")
		}
	}
}
