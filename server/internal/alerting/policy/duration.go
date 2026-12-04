package policy

import (
	"errors"
	"math"
	"time"
)

// MaxDuration bounds every duration of a policy (ADR-0077).
const MaxDuration = 365 * 24 * time.Hour

// ErrDuration is a duration that is not <int><unit> terms; ErrDurationRange one past MaxDuration.
var (
	ErrDuration      = errors.New("policy: invalid duration")
	ErrDurationRange = errors.New("policy: duration out of range")
)

// durationUnits are the units in the order terms must follow (each at most once).
var durationUnits = []struct {
	name string
	d    time.Duration
}{
	{"y", 365 * 24 * time.Hour}, {"w", 7 * 24 * time.Hour}, {"d", 24 * time.Hour}, {"h", time.Hour}, {"m", time.Minute},
	{"s", time.Second}, {"ms", time.Millisecond},
}

// ParseDuration reads a duration written as <int><unit> terms (ADR-0077): units y (365 days), w,
// d, h, m, s and ms, each at most once and in that order, e.g. "1h30m" or "500ms". The value is
// exact; one past MaxDuration (or one that overflows) is ErrDurationRange.
func ParseDuration(s string) (time.Duration, error) {
	if s == "" {
		return 0, ErrDuration
	}
	var total time.Duration
	next := 0 // the first unit the next term may use
	for i := 0; i < len(s); {
		j := i
		for j < len(s) && s[j] >= '0' && s[j] <= '9' {
			j++
		}
		if j == i || j == len(s) {
			return 0, ErrDuration
		}
		k := j
		for k < len(s) && s[k] >= 'a' && s[k] <= 'z' {
			k++
		}
		unit := s[j:k]
		u := -1
		for x := next; x < len(durationUnits); x++ {
			if durationUnits[x].name == unit {
				u = x
				break
			}
		}
		if u < 0 {
			return 0, ErrDuration
		}
		next = u + 1
		var n int64
		for _, c := range s[i:j] {
			if n > (math.MaxInt64-9)/10 {
				return 0, ErrDurationRange
			}
			n = n*10 + int64(c-'0')
		}
		d := durationUnits[u].d
		if n > int64(MaxDuration/d)+1 {
			return 0, ErrDurationRange
		}
		total += time.Duration(n) * d
		if total > MaxDuration {
			return 0, ErrDurationRange
		}
		i = k
	}
	return total, nil
}
