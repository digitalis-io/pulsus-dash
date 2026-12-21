package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var errNotImplemented = errors.New("store: not implemented")

// OrgDataKey names one data key and the KEK that wraps it.
type OrgDataKey struct {
	Org    core.OrgID
	ID     uuid.UUID
	KekRef string
}

// ScanDataKeys is a stub.
func (d *Db) ScanDataKeys(context.Context, OrgDataKey, int) ([]OrgDataKey, error) {
	return nil, errNotImplemented
}

// KEKCensus is a stub.
func (d *Db) KEKCensus(context.Context) (map[string]int, error) { return nil, errNotImplemented }
