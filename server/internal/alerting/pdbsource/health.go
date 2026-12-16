package pdbsource

import (
	"errors"
	"sync"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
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

// Classify is the outcome of a call that returned err: nil and a *pulsusdb.Error with GotHeaders
// are Reached (a 4xx or 5xx is an answer); a sent call without headers (a transport error, a
// deadline before headers) is NoResponse; anything else (a plan refusal, the scope, the
// configuration, a slot wait, context.Canceled) is None.
func Classify(err error) Outcome {
	if err == nil {
		return OutcomeReached
	}
	var pe *pulsusdb.Error
	switch {
	case !errors.As(err, &pe):
		return OutcomeNone
	case pe.GotHeaders:
		return OutcomeReached
	case pe.Sent:
		return OutcomeNoResponse
	}
	return OutcomeNone
}

// Health is this process's PulsusDB reachability window (#593, ADR-0073 §8): partitioned when no
// call got headers for the window while at least one call in it got none. Headers count at their
// receipt (Reached, the client's header hook), so a call cancelled after its headers is still an
// answer; a no response counts at the call's end (Record). Every change of the streak by an answer
// moves the generation, which a yield re-checks at its acceptance (Still). Safe for concurrent
// use; it never takes another lock while holding its own.
type Health struct {
	window time.Duration
	now    func() time.Time

	mu             sync.Mutex
	failingSince   time.Time // the first no response since the last answer; zero: none
	lastNoResponse time.Time
	gen            uint64 // incremented by every answer
}

// NewHealth returns a window of length window on the clock now (serve: 60 s, time.Now).
func NewHealth(window time.Duration, now func() time.Time) *Health {
	return &Health{window: window, now: now}
}

// Reached records headers received at `at` (the client's header hook): the streak ends and the
// generation moves. It does not block.
func (h *Health) Reached(at time.Time) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.failingSince = time.Time{}
	h.gen++
	h.mu.Unlock()
}

// Record records a call's outcome at its end. Only NoResponse has an effect: Reached was counted
// by the hook at header receipt, and None says nothing.
func (h *Health) Record(o Outcome) {
	if h == nil || o != OutcomeNoResponse {
		return
	}
	h.mu.Lock()
	now := h.now()
	if h.failingSince.IsZero() {
		h.failingSince = now
	}
	h.lastNoResponse = now
	h.mu.Unlock()
}

// partitioned is the window's test under h.mu: a streak at least window long with a no response
// within the window.
func (h *Health) partitioned(now time.Time) bool {
	return !h.failingSince.IsZero() && now.Sub(h.failingSince) >= h.window && now.Sub(h.lastNoResponse) <= h.window
}

// Partitioned reports whether the window is partitioned now, the streak's start and the
// generation.
func (h *Health) Partitioned() (since time.Time, gen uint64, ok bool) {
	if h == nil {
		return time.Time{}, 0, false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.partitioned(h.now()) {
		return time.Time{}, 0, false
	}
	return h.failingSince, h.gen, true
}

// Still reports, under the window's lock, whether it is partitioned now with generation gen
// unchanged: no headers arrived since Partitioned returned gen.
func (h *Health) Still(gen uint64) bool {
	if h == nil {
		return false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.partitioned(h.now()) && h.gen == gen
}

// FailingSince is the start of the current no-response streak, if any.
func (h *Health) FailingSince() (time.Time, bool) {
	if h == nil {
		return time.Time{}, false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.failingSince, !h.failingSince.IsZero()
}
