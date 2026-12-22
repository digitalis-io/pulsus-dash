package notify

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// TestTestReason (#600 §3.2): each fixed worker message maps to its test reason; anything else is
// internal.
func TestTestReason(t *testing.T) {
	cases := map[string]string{
		msgDeleted: "contact_point_deleted", msgRemoved: "integration_removed", msgDisabled: "integration_disabled",
		msgKind: "kind_unsupported", msgSettings: "settings_invalid", msgPayload: "settings_invalid", msgRender: "settings_invalid",
		msgRedaction: "redaction_failed", msgSecret: "secret_unusable", msgTestUnknown: "outcome_unknown",
		msgNotSent: "expired", msgBeyondLifetime: "expired", msgSecretStore: "internal", msgInternal: "internal",
		"": "internal", "boom": "internal", msgMarkFailed: "internal",
	}
	for msg, want := range cases {
		if got := TestReason(msg); got != want {
			t.Errorf("TestReason(%q) = %q, want %q", msg, got, want)
		}
		// A notification that was never sent names two more causes (#765).
		if unsent := map[string]string{msgSecretStore: "secrets_unavailable"}[msg]; unsent != "" {
			want = unsent
		}
		if got := UnsentReason(msg); got != want {
			t.Errorf("UnsentReason(%q) = %q, want %q", msg, got, want)
		}
	}
	if got := UnsentReason(msgRedactionRead); got != "redaction_unavailable" {
		t.Errorf("UnsentReason(%q) = %q", msgRedactionRead, got)
	}
}

// TestTestNotificationPush (#630 review r4 #1, T16-028): the real test payload, rendered as a test
// job with a 40-rune base, gets the "[TEST] " marker and the rules page, never ErrPushLink.
func TestTestNotificationPush(t *testing.T) {
	at := time.Date(2026, 1, 1, 0, 30, 0, 0, time.UTC)
	n := TestNotification("payments", "Payments", at)
	base := "https://" + strings.Repeat("x", 32)
	out, err := templates.New().Render(context.Background(), model.RenderInput{Kind: "webhook", N: &n, Receiver: "Payments",
		ExternalURL: base, Test: true, PushBase: base, At: at}, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(out.Push, "[TEST] ") || !strings.HasSuffix(out.Push, " "+base+"/alerts/rules") ||
		utf8.RuneCountInString(out.Push) > 178 {
		t.Errorf("push %q", out.Push)
	}
}
