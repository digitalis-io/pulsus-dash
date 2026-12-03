package webhook

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// TestSecretLayoutRegistered (#600 §3.2): every registered notifier with secret settings
// declares their layout.
func TestSecretLayoutRegistered(t *testing.T) {
	notify.Register(New(Options{}))
	found := false
	for _, kind := range notify.Kinds() {
		n, _ := notify.Lookup(kind)
		if _, ok := n.(notify.SecretFields); !ok {
			continue
		}
		if kind == Kind {
			found = true
		}
		if _, ok := n.(notify.SecretLayout); !ok {
			t.Errorf("kind %s has SecretFields but no SecretLayout", kind)
		}
	}
	if !found {
		t.Errorf("kinds %v: the webhook is not registered as a SecretFields notifier", notify.Kinds())
	}
}

// TestTestNotification (T16-028): the test payload is one firing TEST alert, rendered by the
// webhook as a valid v4 body with reason test.
func TestTestNotification(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	n := notify.TestNotification("cp-1", "SRE pager", now)
	if n.V != 1 || n.GroupKey != "test:cp-1" || n.Status != "firing" || n.Reason != "test" || n.RouteID != "test" {
		t.Fatalf("notification %+v, want v1 test:cp-1 firing, reason and route test", n)
	}
	if len(n.Alerts) != 1 {
		t.Fatalf("%d alerts, want 1", len(n.Alerts))
	}
	a := n.Alerts[0]
	if a.Labels["alertname"] != "TEST" || a.Labels["contact_point"] != "cp-1" || a.Annotations["summary"] != "TEST notification" ||
		a.Fingerprint != "0000000000000000" || a.Status != "firing" || !a.StartsAt.Equal(now) {
		t.Errorf("alert %+v", a)
	}
	body, err := New(Options{}).Render(&notify.RenderedNotification{Notification: n, GroupID: groupID(n.GroupKey)}, renderCtx(0), redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("body is not JSON: %v", err)
	}
	if err := schema(t).Validate(inst); err != nil {
		t.Errorf("body does not validate: %v", err)
	}
	var b struct {
		NotificationReason string `json:"notificationReason"`
		Alerts             []struct {
			Labels map[string]string `json:"labels"`
		} `json:"alerts"`
	}
	if err := json.Unmarshal(body, &b); err != nil {
		t.Fatal(err)
	}
	if b.NotificationReason != "test" || len(b.Alerts) != 1 || b.Alerts[0].Labels["alertname"] != "TEST" {
		t.Errorf("body %s, want reason test and alertname TEST", body)
	}
}
