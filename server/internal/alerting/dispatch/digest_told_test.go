package dispatch

import (
	"math"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// TestWithoutTold (#789 §3): a digest's member without the alerts that were told since is about the rest: its status,
// the labels and annotations they share, and the rules whose pause holds it. A rule that no alert named stays.
func TestWithoutTold(t *testing.T) {
	ra, rb, other := uuid.New(), uuid.New(), uuid.New()
	alert := func(rule uuid.UUID, name, status string) notify.Alert {
		return notify.Alert{Status: status, RuleID: rule, Labels: map[string]string{"alertname": name, "team": "x"}, Annotations: map[string]string{"summary": name}}
	}
	at := time.Date(2026, 12, 23, 9, 0, 0, 0, time.UTC)
	member := func(rules *[]uuid.UUID, as ...notify.Alert) notify.Notification {
		return notify.Notification{V: 1, GroupKey: "g", Status: "firing", Reason: "new_alerts", GroupLabels: map[string]string{"team": "x"}, CommonLabels: map[string]string{"team": "x"},
			CommonAnnotations: map[string]string{}, Alerts: as, PauseCheckRules: rules, CollectedAt: &at}
	}
	a, a2, b, endB := alert(ra, "A", "firing"), alert(ra, "A2", "firing"), alert(rb, "B", "firing"), alert(rb, "B", "resolved")
	all := func() *[]uuid.UUID { return &[]uuid.UUID{ra, rb, other} }
	for _, tc := range []struct {
		name   string
		n      notify.Notification
		told   []bool
		alerts []notify.Alert // nil: nothing is left
		status string
		labels map[string]string
		rules  *[]uuid.UUID
	}{
		{"nothing told", member(all(), a, b), []bool{false, false}, []notify.Alert{a, b}, "firing", map[string]string{"team": "x"}, all()},
		{"one of two", member(all(), a, b), []bool{true, false}, []notify.Alert{b}, "firing", map[string]string{"team": "x", "alertname": "B"}, &[]uuid.UUID{rb, other}},
		{"an end is left", member(all(), a, endB), []bool{true, false}, []notify.Alert{endB}, "resolved", map[string]string{"team": "x", "alertname": "B"}, &[]uuid.UUID{rb, other}},
		{"its rule has another alert", member(all(), a, a2), []bool{true, false}, []notify.Alert{a2}, "firing", map[string]string{"team": "x", "alertname": "A2"}, all()},
		{"no pause rules", member(nil, a, b), []bool{true, false}, []notify.Alert{b}, "firing", map[string]string{"team": "x", "alertname": "B"}, nil},
		{"all told", member(all(), a, b), []bool{true, true}, nil, "", nil, nil},
		{"never had an alert", member(all()), []bool{}, []notify.Alert{}, "firing", map[string]string{"team": "x"}, all()},
	} {
		got, left := notify.Without(tc.n, tc.told)
		if left != (tc.alerts != nil) {
			t.Errorf("%s: left %v", tc.name, left)
			continue
		}
		if !left {
			continue
		}
		if len(got.Alerts) != len(tc.alerts) || (len(got.Alerts) > 0 && !reflect.DeepEqual(got.Alerts, tc.alerts)) || got.Status != tc.status ||
			!reflect.DeepEqual(got.CommonLabels, tc.labels) || !reflect.DeepEqual(got.PauseCheckRules, tc.rules) {
			t.Errorf("%s: %d alerts, status %s, common labels %v, pause rules %v", tc.name, len(got.Alerts), got.Status, got.CommonLabels, got.PauseCheckRules)
		}
		if got.Reason != "new_alerts" || got.GroupKey != "g" || got.GroupLabels["team"] != "x" || got.CollectedAt != &at {
			t.Errorf("%s: the rest of the notification changed: %+v", tc.name, got)
		}
	}
}

// TestNamedAlerts (#789 §2): how many alerts a message can have for each of them to be named in it.
func TestNamedAlerts(t *testing.T) {
	title, text := []byte(`{"title": "x"}`), []byte(`{"text": "x"}`)
	for _, tc := range []struct {
		kind      string
		templates []byte
		want      int64
	}{{"webhook", nil, math.MaxInt64}, {"webhook", text, math.MaxInt64}, {"email", nil, 10}, {"email", title, 10}, {"slack", nil, 10}, {"teams", nil, 10},
		{"slack", text, 1}, {"push", nil, 1}, {"email", []byte("{"), 1}, {"unknown", nil, 1}} {
		if got := namedAlerts(tc.kind, tc.templates); got != tc.want {
			t.Errorf("%s with %q: %d, want %d", tc.kind, tc.templates, got, tc.want)
		}
	}
}
