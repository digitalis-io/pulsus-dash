package dispatch

import (
	"testing"
)

// TestBuildPayload (ALR-007): NoData and Error reach the wire as pulsus_state; every alert says
// alertstate=firing; a resolved alert carries the sent episode's start and its actual end.
func TestBuildPayload(t *testing.T) {
	a, b, c, d := key(ruleR, 1), key(ruleR, 2), key(ruleR, 3), key(ruleR, 4)
	r := ruleInfo{ID: ruleR, UID: "high-latency", Title: "High latency", Severity: "SEV2", Annotations: map[string]string{"summary": "slow"}}
	win := Window{
		Active:   []Episode{ep(a, "firing", 1, nil, 1), ep(b, "nodata", 2, nil, 2), ep(c, "error", 3, nil, 3)},
		Resolved: []Episode{ep(d, "firing", 0, tp(9), 4)},
	}
	n := buildNotification(r, Decision{Send: true, Reason: "new_alerts", Status: "firing"}, win, true, "https://dash.example.test")
	if n.V != 1 || n.GroupKey != GroupKey(ruleR) || n.RouteID != "default" || len(n.RoutePath) != 1 || n.RoutePath[0] != "default" ||
		n.Reason != "new_alerts" || n.Status != "firing" || n.GroupLabels["alertname"] != "High latency" {
		t.Fatalf("envelope %+v", n)
	}
	if len(n.Alerts) != 4 {
		t.Fatalf("alerts %d, want 4", len(n.Alerts))
	}
	for i, want := range []struct{ status, state string }{{"firing", "firing"}, {"firing", "nodata"}, {"firing", "error"}, {"resolved", "firing"}} {
		al := n.Alerts[i]
		if al.Status != want.status || al.Labels["pulsus_state"] != want.state || al.Labels["alertstate"] != "firing" ||
			al.Labels["alertname"] != "High latency" || al.Labels["pulsus_rule_uid"] != "high-latency" || al.Labels["severity"] != "SEV2" ||
			al.Labels["job"] != "a" || al.Annotations["summary"] != "slow" || al.RuleID != ruleR ||
			al.GeneratorURL != "https://dash.example.test/alerting/rules/high-latency" {
			t.Errorf("alert %d: %+v", i, al)
		}
	}
	res := n.Alerts[3]
	if !res.StartsAt.Equal(at(0)) || res.EndsAt == nil || !res.EndsAt.Equal(at(9)) || res.Fingerprint != "0000000000000004" {
		t.Errorf("resolved alert starts %v ends %v fingerprint %s, want t0, t9, 0000000000000004", res.StartsAt, res.EndsAt, res.Fingerprint)
	}
	if n.Alerts[1].EndsAt != nil || !n.Alerts[1].StartsAt.Equal(at(2)) {
		t.Errorf("nodata alert %+v", n.Alerts[1])
	}
	if n.CommonLabels["alertname"] != "High latency" || n.CommonLabels["job"] != "a" || n.CommonLabels["pulsus_state"] != "" ||
		n.CommonAnnotations["summary"] != "slow" {
		t.Errorf("common labels %v annotations %v", n.CommonLabels, n.CommonAnnotations)
	}

	// The episode's own severity label wins; without sendResolved no resolved alert is sent; no
	// public URL is an empty generator URL.
	win.Active[0].Labels = map[string]string{"severity": "page"}
	n = buildNotification(r, Decision{Send: true, Reason: "first", Status: "firing"}, win, false, "")
	if len(n.Alerts) != 3 || n.Alerts[0].Labels["severity"] != "page" || n.Alerts[0].GeneratorURL != "" {
		t.Errorf("without sendResolved: %+v", n.Alerts)
	}
}
