package store

import (
	"context"
	"errors"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// RedactionPolicyRow is an organisation's redaction_policies row.
type RedactionPolicyRow struct {
	Version, SchemaVersion int64
	Doc                    []byte
	UpdatedAt              time.Time
	UpdatedBy              core.Actor
}

var errRedactionTODO = errors.New("store: redaction policies not implemented")

// RedactionPolicyIfChanged reads the organisation's policy version, with its document only when
// the version differs from known.
func (t *OrgTx) RedactionPolicyIfChanged(ctx context.Context, known int64) (int64, []byte, error) {
	return 0, nil, errRedactionTODO
}

// RedactionPolicy reads the organisation's row.
func (t *OrgTx) RedactionPolicy(ctx context.Context, forUpdate bool) (RedactionPolicyRow, bool, error) {
	return RedactionPolicyRow{}, false, errRedactionTODO
}

// InsertRedactionPolicy inserts the organisation's first row.
func (t *OrgTx) InsertRedactionPolicy(ctx context.Context, r RedactionPolicyRow) (bool, error) {
	return false, errRedactionTODO
}

// UpdateRedactionPolicy replaces the row at version prev.
func (t *OrgTx) UpdateRedactionPolicy(ctx context.Context, prev int64, r RedactionPolicyRow) (int64, error) {
	return 0, errRedactionTODO
}
