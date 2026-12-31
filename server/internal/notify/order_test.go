package notify

import (
	"bytes"
	"encoding/json"
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestOrderKey (#754): one lane per contact point, integration and lineage thread; none without a
// thread.
func TestOrderKey(t *testing.T) {
	cp, other := uuid.New(), uuid.New()
	a := OrderKey(cp, "pd", "t1")
	if len(a) != 32 || !bytes.Equal(a, OrderKey(cp, "pd", "t1")) {
		t.Fatalf("order key %x not stable", a)
	}
	for _, k := range [][]byte{OrderKey(other, "pd", "t1"), OrderKey(cp, "pd2", "t1"), OrderKey(cp, "pd", "t2"), OrderKey(cp, "pdt", "1")} {
		if bytes.Equal(a, k) {
			t.Errorf("distinct lanes share the key %x", a)
		}
	}
	if OrderKey(cp, "pd", "") != nil {
		t.Error("a job without a thread has a lane")
	}
}

// TestIncidentInternal (#754): the incident key's input separates its parts, so no two
// (group, uid, thread) triples share it.
func TestIncidentInternal(t *testing.T) {
	a := incidentInternal("pagerduty", "g", "pd", "t")
	for _, b := range []string{incidentInternal("pagerduty", "g", "pd", "t2"), incidentInternal("pagerduty", "g", "pd2", "t"),
		incidentInternal("pagerduty", "gpd", "", "t"), incidentInternal("other", "g", "pd", "t")} {
		if a == b {
			t.Errorf("%q collides", a)
		}
	}
}

// kindOnly is a registered kind without a notifier; orderedKind one whose notifier is Ordered.
type kindOnly struct {
	Notifier
	kind string
}

func (k kindOnly) Kind() string { return k.kind }

type orderedKind struct{ kindOnly }

func (orderedKind) Ordered() {}

// TestJobOrderKey (#772 §1): a lane is a group of an integration, whatever its lineage; PagerDuty's stays
// one lineage of it (#754), and it is the only kind that never waits at the claim.
func TestJobOrderKey(t *testing.T) {
	registryMu.Lock()
	was := maps.Clone(registry)
	registry = map[string]Notifier{}
	registryMu.Unlock()
	t.Cleanup(func() {
		registryMu.Lock()
		registry = was
		registryMu.Unlock()
	})
	if got := latestKinds(); got == nil || len(got) != 0 {
		t.Errorf("latest kinds without one: %#v, want an empty list", got)
	}
	inOrder := []string{"webhook", "slack", "teams", "email", "push"}
	for _, k := range inOrder {
		Register(kindOnly{kind: k})
	}
	Register(orderedKind{kindOnly{kind: "pagerduty"}})
	if got := latestKinds(); !slices.Equal(got, []string{"pagerduty"}) {
		t.Errorf("latest kinds %v, want pagerduty", got)
	}
	cp := uuid.New()
	for _, k := range inOrder {
		a := JobOrderKey(k, cp, "u1", "g1", "t1")
		if len(a) != 32 || !bytes.Equal(a, JobOrderKey(k, cp, "u1", "g1", "t2")) {
			t.Errorf("%s: lane %x changes with the lineage", k, a)
		}
		if bytes.Equal(a, JobOrderKey(k, cp, "u1", "g2", "t1")) || bytes.Equal(a, JobOrderKey(k, cp, "u2", "g1", "t1")) ||
			bytes.Equal(a, JobOrderKey(k, uuid.New(), "u1", "g1", "t1")) {
			t.Errorf("%s: distinct groups or integrations share a lane", k)
		}
	}
	pd := JobOrderKey("pagerduty", cp, "u1", "g1", "t1")
	if !bytes.Equal(pd, OrderKey(cp, "u1", "t1")) || !bytes.Equal(pd, JobOrderKey("pagerduty", cp, "u1", "g2", "t1")) ||
		bytes.Equal(pd, JobOrderKey("pagerduty", cp, "u1", "g1", "t2")) || bytes.Equal(pd, JobOrderKey("pagerduty", cp, "u2", "g1", "t1")) {
		t.Errorf("pagerduty: lane %x is not its lineage's", pd)
	}
}

// TestOwnPart (#790): a message without what it took over is the message the dispatcher made: its alerts, its
// status, and the labels and annotations they all share.
func TestOwnPart(t *testing.T) {
	start := time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)
	alert := func(name, status, severity string) Alert {
		return Alert{Status: status, Key: name, StartsAt: start, Labels: map[string]string{"alertname": name, "pulsus_state": "firing", "severity": severity, "team": "a"},
			Annotations: map[string]string{"summary": severity, "runbook": "r"}}
	}
	// With the takeover, only what all of them share is common.
	common, commonAnn := map[string]string{"pulsus_state": "firing", "team": "a"}, map[string]string{"runbook": "r"}
	b, c := alert("B", "firing", "low"), alert("C", "firing", "low")
	endB, endC := alert("B", "resolved", "low"), alert("C", "resolved", "low")
	endA, a := alert("A", "resolved", "high"), alert("A", "firing", "high")
	// The same alert in another state is another alert: B's own end stays when B/nodata was taken over.
	bNoData := alert("B", "resolved", "high")
	bNoData.Labels["pulsus_state"] = "nodata"
	restarted := alert("B", "resolved", "high")
	restarted.StartsAt = start.Add(-time.Hour)
	ref := func(x Alert) AlertRef {
		return AlertRef{Key: x.Key, State: x.Labels["pulsus_state"], StartsAt: x.StartsAt}
	}
	shared := map[string]string{"pulsus_state": "firing", "severity": "low", "team": "a"}
	for _, tc := range []struct {
		name   string
		alerts []Alert
		took   []AlertRef
		status string
		own    []Alert
		labels map[string]string
	}{
		{"an end", []Alert{b, c, endA}, []AlertRef{ref(endA)}, "firing", []Alert{b, c}, shared},
		{"a firing alert, ended ones left", []Alert{a, endB, endC}, []AlertRef{ref(a)}, "resolved", []Alert{endB, endC}, shared},
		{"one alert left", []Alert{b, endA}, []AlertRef{ref(endA)}, "firing", []Alert{b}, map[string]string{"alertname": "B", "pulsus_state": "firing", "severity": "low", "team": "a"}},
		{"another state and another start", []Alert{endB, endC, bNoData, restarted}, []AlertRef{ref(bNoData), ref(restarted)}, "resolved", []Alert{endB, endC}, shared},
	} {
		n := Notification{V: 1, GroupKey: "g", Status: "firing", Reason: "new_alerts", CommonLabels: maps.Clone(common), CommonAnnotations: maps.Clone(commonAnn),
			Alerts: tc.alerts, Carried: []AlertRef{{Key: "X"}}, Took: tookOf(tc.took)}
		before, _ := json.Marshal(n)
		want := n
		want.Status, want.Alerts, want.CommonLabels, want.Took, want.Alone = tc.status, tc.own, tc.labels, nil, true
		want.CommonAnnotations = map[string]string{"summary": "low", "runbook": "r"}
		got, _ := json.Marshal(ownPart(n))
		if w, _ := json.Marshal(want); !bytes.Equal(got, w) {
			t.Errorf("%s:\n got %s\nwant %s", tc.name, got, w)
		}
		if after, _ := json.Marshal(n); !bytes.Equal(before, after) {
			t.Errorf("%s: the message itself changed", tc.name)
		}
	}
}

func tookOf(refs []AlertRef) (out []TookRef) {
	for _, r := range refs {
		out = append(out, TookRef{AlertRef: r})
	}
	return out
}
