package secrets

import (
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

func aadBytes(org core.OrgID, o Owner) []byte            { return nil }
func aadText(org core.OrgID, o Owner) string             { return "" }
func seal(dek, nonce, value, aad []byte) ([]byte, error) { return nil, nil }
func open(dek, nonce, ct, aad []byte) ([]byte, error)    { return nil, ErrBinding }
func wrapAAD(org core.OrgID, dekID uuid.UUID) []byte     { return nil }
