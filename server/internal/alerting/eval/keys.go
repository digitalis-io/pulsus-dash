package eval

import (
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// idemKey is the outbox key of ADR-0073 §4.
func idemKey(org core.OrgID, rule uuid.UUID, lh [8]byte, from, to alertcore.State, tickMs int64) [32]byte {
	return [32]byte{}
}

// transitionID is the deterministic UUIDv8 of a transitions row.
func transitionID(org core.OrgID, rule uuid.UUID, lh [8]byte, from, to alertcore.State, tickMs int64) uuid.UUID {
	return uuid.UUID{}
}

// placeholderHash is the labels_hash of a rule's placeholder instance.
func placeholderHash(rule uuid.UUID) [8]byte { return [8]byte{} }
