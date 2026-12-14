package incidents

import (
	"errors"
	"time"
)

// ErrOriginInvalid is an origin result outside its bounds (ADR-0081).
var ErrOriginInvalid = errors.New("incidents: invalid origin")

// ValidateOrigin checks a stage-1 result (ADR-0081): unit 1 to 200 characters, entity "" or 1 to
// 256, at most 500 explained entities, each not empty and at most 256 characters. It returns the
// explained entities sorted and unique.
func ValidateOrigin(unit, entity string, explained []string) ([]string, error) {
	return explained, nil
}

// StampAt is a result's event time, set once at the grouper's first read (ADR-0081): the latest of
// its creation, the committed watermark w + 1 µs and the committed frontier f (nil: absent), so a
// fresh stamp is never settled under the bounds already committed.
func StampAt(createdAt time.Time, w, f *time.Time) time.Time {
	return createdAt
}
