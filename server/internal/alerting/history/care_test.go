package history

import "testing"

// TestCareScore (#695 §3.2, ALR-028 data): open w × (0.5 + 0.05 × min(active, 10)) to 3 decimals,
// w = SEV1 1.0, SEV2 0.7, SEV3 0.4, SEV4 0.2; resolved 0.
func TestCareScore(t *testing.T) {
	for _, c := range []struct {
		sev, status string
		active      int
		want        float64
	}{
		{"SEV1", "open", 3, 0.65}, {"SEV2", "open", 12, 0.7}, {"SEV4", "open", 1, 0.11}, {"SEV1", "resolved", 5, 0},
		{"SEV3", "open", 1, 0.22}, {"SEV3", "open", 3, 0.26},
	} {
		if got := CareScore(c.sev, c.status, c.active); got != c.want {
			t.Errorf("CareScore(%s, %s, %d) = %v, want %v", c.sev, c.status, c.active, got, c.want)
		}
	}
}
