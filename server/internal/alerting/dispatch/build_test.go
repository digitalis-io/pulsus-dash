package dispatch

import (
	"testing"
	"time"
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
	n := buildNotification(r, Decision{Send: true, Reason: "new_alerts", Status: "firing"}, win, nil, true, "https://dash.example.test")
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
	n = buildNotification(r, Decision{Send: true, Reason: "first", Status: "firing"}, win, nil, false, "")
	if len(n.Alerts) != 3 || n.Alerts[0].Labels["severity"] != "page" || n.Alerts[0].GeneratorURL != "" {
		t.Errorf("without sendResolved: %+v", n.Alerts)
	}
}

// TestRunStart (#783): an alert's run goes on through changes between firing, NoData and Error that
// leave no gap; the payload carries its start only when it is earlier than the alert's own.
func TestRunStart(t *testing.T) {
	k, other := key(ruleR, 1), key(ruleR, 2)
	for _, c := range []struct {
		name string
		eps  []Episode // the last one is the alert's
		want *time.Time
	}{
		{"one episode", []Episode{ep(k, "firing", 1, nil, 1)}, nil},
		{"firing, NoData, firing", []Episode{ep(k, "firing", 1, tp(5), 2), ep(k, "nodata", 5, tp(8), 3), ep(k, "firing", 8, nil, 3)}, tp(1)},
		{"a gap of 1 s", []Episode{ep(k, "firing", 1, tp(5), 2), ep(k, "nodata", 6, nil, 3)}, nil},
		{"a run after a gap", []Episode{ep(k, "firing", 1, tp(5), 2), ep(k, "firing", 6, tp(7), 3), ep(k, "error", 7, nil, 4)}, tp(6)},
		{"another series ends there", []Episode{ep(other, "firing", 1, tp(5), 1), ep(k, "firing", 5, nil, 2)}, nil},
		{"an empty episode", []Episode{ep(k, "nodata", 5, tp(5), 2), ep(k, "firing", 5, nil, 3)}, nil},
	} {
		e := c.eps[len(c.eps)-1]
		h := payloadHead{groupKey: "g", routeID: "r", routePath: []string{"r"}, groupLabels: map[string]string{}, eps: c.eps}
		n := buildPayload(h, Decision{Send: true, Reason: "repeat", Status: "firing"}, []Episode{e}, nil, false, "",
			func(Episode) ruleInfo { return ruleInfo{ID: ruleR} }, routedFingerprint)
		got := n.Alerts[0].RunStart
		if (got == nil) != (c.want == nil) || (got != nil && !got.Equal(*c.want)) {
			t.Errorf("%s: runStart %v, want %v", c.name, got, c.want)
		}
	}
}
