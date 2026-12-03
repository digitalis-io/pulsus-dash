package notify

import "time"

// backoffCap is the longest backoff (T16-014).
const backoffCap = 300 * time.Second

// Backoff is the full-jitter wait after ordinary attempt k (T16-014): jitter (in [0, 1)) times
// min(300 s, 1 s·2^(k−1)).
func Backoff(k int64, jitter float64) time.Duration {
	limit := backoffCap
	if k < 1 {
		k = 1
	}
	if k-1 < 9 {
		limit = min(limit, time.Second<<(k-1))
	}
	switch {
	case jitter <= 0:
		return 0
	case jitter >= 1:
		jitter = 0.999999
	}
	return time.Duration(jitter * float64(limit))
}
