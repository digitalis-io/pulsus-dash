package notify

import "time"

// Backoff is the full-jitter wait after ordinary attempt k (T16-014): jitter (in [0, 1)) times
// min(300 s, 1 s·2^(k−1)).
func Backoff(k int64, jitter float64) time.Duration { return -1 }
