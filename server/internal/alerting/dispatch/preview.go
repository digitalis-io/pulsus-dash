package dispatch

import (
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// PreviewAlert is one backtested firing of the notification preview (#709).
type PreviewAlert struct {
	RuleID                      uuid.UUID
	RuleUID, Title, Severity    string
	Annotations, Series, Labels map[string]string
	Start                       time.Time
}

// PreviewNotification is the payload the dispatcher would build for a (not yet implemented).
func PreviewNotification(a PreviewAlert, m *policy.SimMatch, publicURL string) notify.Notification {
	return notify.Notification{}
}
