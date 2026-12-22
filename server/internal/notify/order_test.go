package notify

import (
	"bytes"
	"maps"
	"slices"
	"testing"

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
