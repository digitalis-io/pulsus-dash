package pdbsource

import (
	"sync"
	"time"
)

// Outcome is what one PulsusDB call says about reaching PulsusDB (#593, ADR-0073 §8).
type Outcome uint8

// The outcomes: None says nothing (the call never left, or was cancelled); Reached is an answer
// (HTTP headers of any status); NoResponse is a sent call that received no headers.
const (
	OutcomeNone Outcome = iota
	OutcomeReached
	OutcomeNoResponse
)

// Classify is the outcome of a call that returned err.
func Classify(err error) Outcome {
	return OutcomeNone
}

// Health is this process's PulsusDB reachability window (#593): partitioned when no call got
// headers for the window while at least one call in it got none. Safe for concurrent use.
type Health struct {
	window time.Duration
	now    func() time.Time

	mu sync.Mutex
}

// NewHealth returns a window of length window on the clock now.
func NewHealth(window time.Duration, now func() time.Time) *Health {
	return &Health{window: window, now: now}
}

// Reached records headers received at `at` (the client's header hook).
func (h *Health) Reached(at time.Time) {}

// Record records a call's outcome at its end.
func (h *Health) Record(o Outcome) {}

// Partitioned reports whether the window is partitioned, since when, and the generation.
func (h *Health) Partitioned() (since time.Time, gen uint64, ok bool) {
	return time.Time{}, 0, false
}

// Still reports whether the window is partitioned now with generation gen unchanged.
func (h *Health) Still(gen uint64) bool { return false }

// FailingSince is the start of the current no-response streak.
func (h *Health) FailingSince() (time.Time, bool) { return time.Time{}, false }
