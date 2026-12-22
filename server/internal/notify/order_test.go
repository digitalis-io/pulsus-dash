package notify

import (
	"bytes"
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
