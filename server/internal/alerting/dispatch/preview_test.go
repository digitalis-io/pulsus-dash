package dispatch

import (
	"encoding/binary"
	"encoding/json"
	"maps"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
)

// TestPreviewMatchesDispatcher (#709, ALR-013): a backtested firing's preview payload is the
// flush's payload of the same episode (the evaluator's key of its series labels): legacy at
// version 0, and routed through a match with its group key, route and group labels.
func TestPreviewMatchesDispatcher(t *testing.T) {
	series := map[string]string{"instance": "a", "team": "payments"}
	labels := maps.Clone(series)
	labels["tier"] = "web" // a rule label
	var lh [8]byte
	binary.BigEndian.PutUint64(lh[:], keyhash.Labels([]keyhash.Label{{Name: "team", Value: "payments"}, {Name: "instance", Value: "a"}}))
	var k [24]byte
	copy(k[:16], ruleR[:])
	copy(k[16:], lh[:])
	e := Episode{Member: Member{Key: k, State: "firing", Start: at(3)}, Labels: labels}
	r := ruleInfo{ID: ruleR, UID: "checkout-5xx", Title: "checkout 5xx", Severity: "SEV2", Annotations: map[string]string{"summary": "s"}}
	a := PreviewAlert{RuleID: ruleR, RuleUID: r.UID, Title: r.Title, Severity: r.Severity, Annotations: r.Annotations, Series: series,
		Labels: labels, Start: at(3)}
	dec := Decision{Send: true, Reason: "first", Status: "firing"}
	same := func(name string, got, want any) {
		t.Helper()
		g, _ := json.Marshal(got)
		w, _ := json.Marshal(want)
		if string(g) != string(w) {
			t.Errorf("%s:\n got %s\nwant %s", name, g, w)
		}
	}
	legacy := buildNotification(r, dec, Window{Active: []Episode{e}}, false, "https://dash.example.test")
	got := PreviewNotification(a, nil, "https://dash.example.test")
	same("legacy alerts", got.Alerts, legacy.Alerts)
	same("legacy group", []any{got.GroupKey, got.RouteID, got.RoutePath, got.GroupLabels, got.Status, got.Reason},
		[]any{legacy.GroupKey, legacy.RouteID, legacy.RoutePath, legacy.GroupLabels, legacy.Status, legacy.Reason})
	gk := `{}:{team="payments"}`
	m := &policy.SimMatch{RouteID: "r1", RoutePath: []string{"root", "r1"}, GroupLabels: map[string]string{"team": "payments"}, GroupKey: &gk}
	h := payloadHead{groupKey: gk, routeID: "r1", routePath: []string{"root", "r1"}, groupLabels: map[string]string{"team": "payments"}}
	routed := buildPayload(h, dec, []Episode{e}, nil, false, "https://dash.example.test", func(Episode) ruleInfo { return r }, routedFingerprint)
	got = PreviewNotification(a, m, "https://dash.example.test")
	same("routed alerts", got.Alerts, routed.Alerts)
	same("routed group", []any{got.GroupKey, got.RouteID, got.RoutePath, got.GroupLabels, got.CommonLabels},
		[]any{routed.GroupKey, routed.RouteID, routed.RoutePath, routed.GroupLabels, routed.CommonLabels})
	if len(got.Alerts) != 1 {
		t.Fatalf("%d alerts, want 1", len(got.Alerts))
	}
	if got.Alerts[0].Key != "1111111111111111111111111111111111111111111111111111111111111111"[:32]+hexOf(lh) {
		t.Errorf("key %s is not the rule id and the series' labels hash", got.Alerts[0].Key)
	}
}

func hexOf(b [8]byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 0, 16)
	for _, c := range b {
		out = append(out, digits[c>>4], digits[c&15])
	}
	return string(out)
}
