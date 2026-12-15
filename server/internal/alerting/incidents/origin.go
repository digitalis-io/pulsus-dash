package incidents

import (
	"errors"
	"fmt"
	"slices"
	"strings"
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

// unitOnsetLayout is a stage-1 unit's onset suffix (T15-004): UTC, milliseconds.
const unitOnsetLayout = "2006-01-02T15:04:05.000Z"

// UnitOnset is the origin episode's start a stage-1 unit names (T15-004: "e<n>:<key>@<onset>" or
// "h:<hex>@<onset>"); false for a unit without one (a test writer's, #693).
func UnitOnset(unit string) (time.Time, bool) {
	i := strings.LastIndexByte(unit, '@')
	if i < 0 || len(unit)-i-1 != len(unitOnsetLayout) {
		return time.Time{}, false
	}
	t, err := time.Parse(unitOnsetLayout, unit[i+1:])
	if err != nil {
		return time.Time{}, false
	}
	return t.UTC(), true
}

// originMaxAge is how long after its episode started an origin scores the origin term (#706
// code review r1 #1): the onset window stage 1 reads (T15 §4.2, rca.Before).
const originMaxAge = 60 * time.Minute

// originHolds reports whether origin o may score the origin term for an alert at t: its episode is
// still live and, when its onset is known, started at most an hour before t.
func originHolds(o *Origin, t time.Time) bool {
	return o != nil && !o.Ended && (o.Onset.IsZero() || !t.After(o.Onset.Add(originMaxAge)))
}
