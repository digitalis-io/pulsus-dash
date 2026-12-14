package eval

import (
	"time"

	"github.com/google/uuid"
	"github.com/zeebo/xxh3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
)

// OffsetOf is the rule's offset within its interval (ADR-0073 §6): xxh3(id) mod interval, in
// whole milliseconds. It depends only on the id and the interval, so every replica computes the
// same grid.
func OffsetOf(id uuid.UUID, interval time.Duration) time.Duration {
	iv := interval.Milliseconds()
	if iv <= 0 {
		return 0
	}
	return time.Duration(xxh3.Hash(id[:])%uint64(iv)) * time.Millisecond //nolint:gosec // iv > 0
}

// onGrid reports whether t is a tick of the grid (offset, interval).
func onGrid(t time.Time, offset, interval time.Duration) bool {
	iv := interval.Milliseconds()
	r := (t.UnixMilli() - offset.Milliseconds()) % iv
	return r == 0
}

// dueTick returns the tick to evaluate at now (zero when none) and the range of ticks missed before
// it (nil when none; its Reason is the caller's). Only the newest due tick is evaluated (T16-037):
// when lastDone is zero or off this grid (a new rule, a changed interval) it is due with nothing
// missed; otherwise the n − 1 grid ticks between lastDone and it are missed.
func dueTick(now time.Time, offset, interval time.Duration, lastDone time.Time) (time.Time, *core.MissedRange) {
	if interval <= 0 {
		return time.Time{}, nil
	}
	newest := lease.TickAt(now.Add(-offset), interval).Add(offset).UTC()
	if !lastDone.IsZero() && !newest.After(lastDone) {
		return time.Time{}, nil
	}
	if lastDone.IsZero() || !onGrid(lastDone, offset, interval) {
		return newest, nil
	}
	n := int(newest.Sub(lastDone) / interval)
	if n <= 1 {
		return newest, nil
	}
	return newest, &core.MissedRange{First: lastDone.Add(interval).UTC(), Last: newest.Add(-interval), N: n - 1}
}

// dueTickFloor is dueTick with no tick below the organisation's frontier floor (#694 §3.3): a due
// tick before floor runs at ceilMs(floor) instead, unless that is after now (not due yet) or not
// after lastDone (done). The clamped tick is off the grid, so the next one realigns (dueTick's
// off-grid rule); the grid ticks it skips after an on-grid lastDone are missed (notRun).
func dueTickFloor(now time.Time, offset, interval time.Duration, lastDone, floor time.Time) (time.Time, *core.MissedRange) {
	tick, missed := dueTick(now, offset, interval, lastDone)
	if tick.IsZero() || floor.IsZero() {
		return tick, missed
	}
	f := ceilMs(floor)
	if !tick.Before(f) {
		return tick, missed
	}
	if f.After(now) || (!lastDone.IsZero() && !f.After(lastDone)) {
		return time.Time{}, nil
	}
	if lastDone.IsZero() || !onGrid(lastDone, offset, interval) {
		return f, nil
	}
	n := int(tick.Sub(lastDone) / interval)
	return f, &core.MissedRange{First: lastDone.Add(interval).UTC(), Last: tick, N: n, Reason: core.MissedNotRun}
}

// ceilMs is t rounded up to the next whole millisecond (unchanged when whole), in UTC.
func ceilMs(t time.Time) time.Time {
	tr := t.Truncate(time.Millisecond)
	if tr.Before(t) {
		tr = tr.Add(time.Millisecond)
	}
	return tr.UTC()
}
