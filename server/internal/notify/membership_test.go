package notify

import (
	"encoding/hex"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
)

// TestFrozenJobDedupe (#633 §4.5): a digest body that carries one alert firing (an earlier member)
// and then resolved (a later member) records it once, as the later member sent it.
func TestFrozenJobDedupe(t *testing.T) {
	rule := uuid.New()
	key := hex.EncodeToString(append(rule[:], 0, 0, 0, 0, 0, 0, 0, 1))
	start := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	firing := Alert{Status: "firing", Labels: map[string]string{"pulsus_state": "firing"}, StartsAt: start, RuleID: rule, Key: key}
	resolved := firing
	resolved.Status = "resolved"
	n := Notification{V: 1, GroupKey: model.DigestGroupKeyPrefix + "cp|hook", RouteID: "digest", Reason: "digest",
		Alerts: []Alert{firing, resolved}, Digest: &model.Digest{Cause: "rate_limit"}}
	fj, ok := frozenJob(&n, n.Alerts, "webhook")
	if !ok {
		t.Fatal("frozenJob refused the digest")
	}
	if fj.Reason != "digest" || len(fj.Members) != 1 || fj.Members[0].SentAs != "resolved" {
		t.Errorf("reason %q members %+v, want digest and one member sent as resolved", fj.Reason, fj.Members)
	}
}
