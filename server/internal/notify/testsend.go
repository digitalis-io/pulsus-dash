package notify

import (
	"strings"
	"time"

	"github.com/google/uuid"
)

// TestNotification is the payload of a test send (T16-028): one firing alert marked TEST, with
// group key "test:<contact point uid>", reason and route "test", and fingerprint 16 zeros.
func TestNotification(cpUID, cpName string, now time.Time) Notification {
	labels := map[string]string{"alertname": "TEST", "contact_point": cpUID}
	annotations := map[string]string{"summary": "TEST notification",
		"description": "A test notification sent to contact point " + cpName + "."}
	return Notification{V: 1, GroupKey: "test:" + cpUID, Status: "firing", RouteID: "test", Reason: "test", RoutePath: []string{"test"},
		GroupLabels: map[string]string{"alertname": "TEST"}, CommonLabels: labels, CommonAnnotations: annotations,
		Alerts: []Alert{{Status: "firing", Labels: labels, Annotations: annotations, StartsAt: now.UTC(),
			Fingerprint: strings.Repeat("0", 16), RuleID: uuid.Nil}}}
}

// testReasons maps the worker's fixed messages to the reason of a test that was not sent or whose
// outcome is unknown (T16-028).
var testReasons = map[string]string{
	msgDeleted:          "contact_point_deleted",
	msgRemoved:          "integration_removed",
	msgDisabled:         "integration_disabled",
	msgKind:             "kind_unsupported",
	msgKindChanged:      "integration_removed",
	msgSettings:         "settings_invalid",
	msgPayload:          "settings_invalid",
	msgRender:           "settings_invalid",
	msgRedaction:        "redaction_failed",
	msgTestMarker:       "redaction_failed",
	msgPushLink:         "settings_invalid",
	msgPushLinkRedacted: "redaction_failed",
	msgSecret:           "secret_unusable",
	msgTestUnknown:      "outcome_unknown",
	msgNotSent:          "expired",
	msgTokenNotSent:     "expired",
	msgBeyondLifetime:   "expired",
}

// TestReason is the test reason of a job's last_error: the reason of one of the worker's fixed
// messages, else "internal".
func TestReason(lastErr string) string {
	if r, ok := testReasons[lastErr]; ok {
		return r
	}
	return "internal"
}

// UnsentReason is the reason of a notification that was never sent (#765): TestReason, and the
// causes that no test has: the two that a notification waits out until its lifetime ends, and a push
// subscription known to be gone (a test is sent to it anyway).
func UnsentReason(lastErr string) string {
	switch lastErr {
	case msgSecretStore:
		return "secrets_unavailable"
	case msgRedactionRead:
		return "redaction_unavailable"
	case msgPushGone:
		return "subscription_gone"
	}
	return TestReason(lastErr)
}
