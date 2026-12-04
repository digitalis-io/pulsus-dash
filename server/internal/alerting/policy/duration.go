package policy

import (
	"errors"
	"time"
)

// MaxDuration bounds every duration of a policy (ADR-0077).
const MaxDuration = 365 * 24 * time.Hour

// ErrDuration is a duration that is not <int><unit> terms; ErrDurationRange one past MaxDuration.
var (
	ErrDuration      = errors.New("policy: invalid duration")
	ErrDurationRange = errors.New("policy: duration out of range")
)

// ParseDuration reads a duration written as <int><unit> terms (ADR-0077).
func ParseDuration(s string) (time.Duration, error) { return 0, ErrDuration }
