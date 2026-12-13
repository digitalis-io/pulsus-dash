package pdbsource

import (
	"errors"
	"sync"
	"sync/atomic"

	"github.com/google/uuid"
)

// The burn read refusals (#684 §3.3). Stub.
var (
	ErrBurnTooLarge = errors.New("pdbsource: the burn read is over its series, label or sample cap")
	ErrBurnBudget   = errors.New("pdbsource: the burn buffer budget is exhausted")
)

// burnState is the source's burn buffers. Stub.
type burnState struct {
	mu          sync.Mutex
	lastReserve int64
	lastSlot    string
	overdrafts  atomic.Int64
}

func burnPhaseMs(uuid.UUID) int64 { return 0 }
