package silences

import (
	"slices"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The limits of the windows.
const (
	MaxMute      = 30 * 24 * time.Hour // without a break
	MaxAheadDays = 366                 // of a start, and of a repeat's last day
	MaxWindows   = 400                 // in progress and ahead
	// JoinGap: a shorter time between two windows is no break, and they are one.
	JoinGap = 15 * time.Minute
)

// Window is one window of a silence, from Start until before End. PlannedEnd is set only on one that a person ended: the
// end that it would have had.
type Window = store.SilenceWindow

// Windows are those of a new silence at now, the database's time. A start in the past becomes now.
func Windows(s Schedule, now time.Time) ([]Window, error) { return Change(nil, s, now) }

// Change is what the stored windows become when the schedule of a silence becomes s. It is not for a change of the
// reason or the scope, which touches no window (Schedule.Same).
//
//   - A window that is over stays as it is, and so does one that a person ended.
//   - The one in progress keeps its start. It ends with the window of s that holds now, else now.
//   - Those ahead are written from s, none before now or before the planned end of a window that a person ended.
//
// Then windows less than JoinGap apart are joined.
func Change(stored []Window, s Schedule, now time.Time) ([]Window, error) {
	return nil, nil
}

// join sorts the windows and joins those less than JoinGap apart.
func join(ws []Window) []Window {
	ws = slices.Clone(ws)
	slices.SortFunc(ws, func(a, b Window) int { return a.Start.Compare(b.Start) })
	var out []Window
	for _, w := range ws {
		if n := len(out); n > 0 && w.Start.Sub(out[n-1].End) < JoinGap {
			if w.End.After(out[n-1].End) {
				out[n-1].End = w.End
			}
			continue
		}
		out = append(out, w)
	}
	return out
}

// finish holds the windows against the limits and puts them together. A window that follows a kept one within JoinGap
// counts from the start of that one, so no change gives a mute more than MaxMute.
func finish(kept, ahead []Window, now time.Time) ([]Window, error) {
	return nil, nil
}

// begin is when the mute began that goes on at start, over the kept windows.
func begin(kept []Window, start time.Time) time.Time {
	ks := slices.Clone(kept)
	slices.SortFunc(ks, func(a, b Window) int { return b.End.Compare(a.End) })
	for _, k := range ks {
		if !k.End.After(start) && start.Sub(k.End) < JoinGap && k.Start.Before(start) {
			start = k.Start
		}
	}
	return start
}

// Current is the index of the window in progress at now, or -1.
func Current(ws []Window, now time.Time) int {
	return slices.IndexFunc(ws, func(w Window) bool { return !w.Start.After(now) && w.End.After(now) })
}

// EndWindow ends the window in progress at now, by hand: it keeps the end that it would have had, before which no
// change starts another one. The windows after it stay.
func EndWindow(ws []Window, now time.Time, by core.Actor) ([]Window, error) {
	return nil, nil
}

// EndAll ends the whole silence at now: the window in progress as EndWindow does, and those ahead are gone.
func EndAll(ws []Window, now time.Time, by core.Actor) []Window {
	return nil
}

// Extend moves the end of a one-off silence, in progress or ahead, by minutes. The new schedule is from its start until
// the end of the window it returns.
func Extend(s Schedule, ws []Window, minutes int64, now time.Time) ([]Window, error) {
	return nil, nil
}

// LastEnd is the end of the last window.
func LastEnd(ws []Window) time.Time {
	return time.Time{}
}
