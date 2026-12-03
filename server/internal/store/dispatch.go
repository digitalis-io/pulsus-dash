package store

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// DispatchEvent is one pending outbox event (stub).
type DispatchEvent struct {
	ID         int64
	Rule       uuid.UUID
	HasRule    bool
	LabelsHash [8]byte
	Kind       string
	Body       []byte
	Visible    time.Time
}

// RouteSnapshot is the route revision and the default contact point (stub).
type RouteSnapshot struct {
	Revision     int64
	Found        bool
	Receiver     uuid.UUID
	Name         string
	Delivery     []byte
	Integrations []byte
}

// PruneDispatchCounts are the rows one retention run deleted (stub).
type PruneDispatchCounts struct {
	Events, Nflog, Lineages, Episodes int64
}

// RouteSnapshot is a stub.
func (t *OrgTx) RouteSnapshot(context.Context) (RouteSnapshot, error) { return RouteSnapshot{}, nil }

// StampEventsVisible is a stub.
func (t *OrgTx) StampEventsVisible(context.Context, []int64) error { return nil }
