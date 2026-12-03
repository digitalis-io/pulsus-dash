package notify

import (
	"testing"
	"time"
)

// TestBackoffFullJitter: after attempt k the wait is below min(300 s, 2^(k−1) s) and reaches it
// as the jitter approaches 1; zero jitter waits nothing (T16-014).
func TestBackoffFullJitter(t *testing.T) {
	caps := []time.Duration{1, 2, 4, 8, 16, 32, 64, 128, 256, 300}
	for i, c := range caps {
		k := int64(i + 1)
		limit := c * time.Second
		w := Backoff(k, 0.999999)
		if w >= limit || w < limit*999/1000 {
			t.Errorf("Backoff(%d, 0.999999) = %v, want just under %v", k, w, limit)
		}
		if w := Backoff(k, 0); w != 0 {
			t.Errorf("Backoff(%d, 0) = %v, want 0", k, w)
		}
	}
	if w := Backoff(64, 0.5); w != 150*time.Second {
		t.Errorf("Backoff(64, 0.5) = %v, want 150s (no overflow)", w)
	}
}
