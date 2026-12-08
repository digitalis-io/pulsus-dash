package templates

import (
	"maps"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
)

// The sample notification's fixed values (§3.2).
const (
	SampleURL   = "https://dash.example.test"
	sampleRule  = "Checkout error rate"
	sampleUID   = "checkout-errors"
	sampleStart = "2026-01-01T00:00:00Z"
)

// SampleAt is the sample's render time (2026-01-01T00:30Z): the preview's and the goldens' At,
// which ends the firing alert's push window (#630).
var SampleAt = time.Date(2026, 1, 1, 0, 30, 0, 0, time.UTC)

// Sample is the notification previews and save-time checks render: rule "Checkout error rate"
// (checkout-errors) with team=payments, severity=critical and owner=oncall@example.test; from
// 2026-01-01T00:00Z one firing alert, one NoData and one resolved at 00:30Z, each with a
// summary. Its RCA is empty. Each call returns a new value.
func Sample() *model.Notification {
	start, _ := time.Parse(time.RFC3339, sampleStart)
	end := start.Add(30 * time.Minute)
	rule := uuid.MustParse("01940000-0000-7000-8000-00000000c0de")
	base := map[string]string{"alertname": sampleRule, "pulsus_rule_uid": sampleUID, "alertstate": "firing", "team": "payments",
		"severity": "critical", "owner": "oncall@example.test"}
	alert := func(status, state, instance, fp, summary string, ends *time.Time) model.Alert {
		l := maps.Clone(base)
		l["pulsus_state"], l["instance"] = state, instance
		return model.Alert{Status: status, Labels: l, Annotations: map[string]string{"summary": summary}, StartsAt: start, EndsAt: ends,
			GeneratorURL: SampleURL + "/alerting/rules/" + sampleUID, Fingerprint: fp, RuleID: rule}
	}
	n := &model.Notification{V: 1, GroupKey: "{}:{alertname=\"" + sampleRule + "\"}", Status: "firing", RouteID: "default", Reason: "first",
		RoutePath: []string{"default"}, GroupLabels: map[string]string{"alertname": sampleRule},
		Alerts: []model.Alert{
			alert("firing", "firing", "checkout-1", "00000000000000a1", "5xx ratio 4.2% over 5 minutes", nil),
			alert("firing", "nodata", "checkout-2", "00000000000000b2", "no samples for 5 minutes", nil),
			alert("resolved", "normal", "checkout-3", "00000000000000c3", "5xx ratio back under 1%", &end),
		}}
	n.CommonLabels = maps.Clone(base)
	delete(n.CommonLabels, "pulsus_state")
	n.CommonAnnotations = map[string]string{}
	return n
}
