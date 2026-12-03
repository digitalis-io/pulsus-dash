package notify

import "testing"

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
	}
}
