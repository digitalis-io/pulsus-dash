package incidents

import (
	"errors"
	"fmt"
	"slices"
	"time"
	"unicode/utf8"
)

// The stage-1 origin results' bounds (ADR-0081, the incident_origin_results CHECKs).
const (
	maxOriginUnit      = 200
	maxOriginEntity    = 256
	maxOriginExplained = 500
)

// ErrOriginInvalid is an origin result outside its bounds (ADR-0081).
var ErrOriginInvalid = errors.New("incidents: invalid origin")

// ValidateOrigin checks a stage-1 result (ADR-0081): unit 1 to 200 characters, entity "" or 1 to
// 256, at most 500 explained entities, each not empty and at most 256 characters; or a clear
// (ADR-0082): unit, entity and explained all empty. It returns the explained entities sorted and
// unique.
func ValidateOrigin(unit, entity string, explained []string) ([]string, error) {
	if unit == "" && entity == "" && len(explained) == 0 {
		return []string{}, nil
	}
	if n := utf8.RuneCountInString(unit); n < 1 || n > maxOriginUnit {
		return nil, fmt.Errorf("%w: unit of %d characters", ErrOriginInvalid, n)
	}
	if n := utf8.RuneCountInString(entity); n > maxOriginEntity {
		return nil, fmt.Errorf("%w: entity of %d characters", ErrOriginInvalid, n)
	}
	if len(explained) > maxOriginExplained {
		return nil, fmt.Errorf("%w: %d explained entities", ErrOriginInvalid, len(explained))
	}
	out := make([]string, 0, len(explained))
	for _, e := range explained {
		if n := utf8.RuneCountInString(e); n < 1 || n > maxOriginEntity {
			return nil, fmt.Errorf("%w: an explained entity of %d characters", ErrOriginInvalid, n)
		}
		out = append(out, e)
	}
	slices.Sort(out)
	return slices.Compact(out), nil
}

// StampAt is a result's event time, set once at the grouper's first read (ADR-0081): the latest of
// its creation, the committed watermark w + 1 µs and the committed frontier f (nil: absent), so a
// fresh stamp is never settled under the bounds already committed.
func StampAt(createdAt time.Time, w, f *time.Time) time.Time {
	at := createdAt
	if w != nil {
		at = later(at, w.Add(time.Microsecond))
	}
	if f != nil {
		at = later(at, *f)
	}
	return at
}

// UnitOnset is the origin episode's start a stage-1 unit names (T15-004: "…@<UTC ms>"); false for
// a unit without one (stub).
func UnitOnset(unit string) (time.Time, bool) { return time.Time{}, false }
