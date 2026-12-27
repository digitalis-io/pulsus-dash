package pdbsource

import (
	"time"

	"github.com/google/uuid"
)

// BurnPhase is rule id's reconcile phase within burnReconcile (tests).
func BurnPhase(id uuid.UUID) time.Duration {
	return time.Duration(burnPhaseMs(id)) * time.Millisecond
}

// BurnLastRead is the reservation and the slot of the source's last burn read (tests).
func (s *Source) BurnLastRead() (int64, string) {
	s.burn.mu.Lock()
	defer s.burn.mu.Unlock()
	return s.burn.lastReserve, s.burn.lastSlot
}

// BurnOverdrafts counts ring and label draws past a read's reservation (tests: always 0).
func (s *Source) BurnOverdrafts() int64 { return s.burn.overdrafts.Load() }

// SetBurnScoreHook calls f with the bytes counted for the read whenever an answer is scored
// (tests).
func (s *Source) SetBurnScoreHook(f func(rule uuid.UUID, reserved int64)) {
	s.burn.mu.Lock()
	s.burn.scoreHook = f
	s.burn.mu.Unlock()
}

// BurnPeak is the most bytes ever counted against the budget (tests).
func (s *Source) BurnPeak() int64 {
	s.burn.mu.Lock()
	defer s.burn.mu.Unlock()
	return s.burn.peak
}

// BurnHeld is the sum of the installed buffers' held bytes (tests).
func (s *Source) BurnHeld() int64 {
	s.burn.mu.Lock()
	defer s.burn.mu.Unlock()
	var n int64
	for _, b := range s.burn.bufs {
		n += b.bytes
	}
	return n
}

// BurnHas reports whether rule id has a buffer installed (tests).
func (s *Source) BurnHas(id uuid.UUID) bool {
	s.burn.mu.Lock()
	defer s.burn.mu.Unlock()
	_, ok := s.burn.bufs[id]
	return ok
}

// BurnOrphans counts dropped buffers still pinned by an answer (tests).
func (s *Source) BurnOrphans() int {
	s.burn.mu.Lock()
	defer s.burn.mu.Unlock()
	return s.burn.orphans
}

// DataInterval is dataInterval (tests).
var DataInterval = dataInterval
