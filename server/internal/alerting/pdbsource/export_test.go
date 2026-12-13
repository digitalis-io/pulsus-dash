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
