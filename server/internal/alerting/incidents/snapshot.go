package incidents

import (
	"context"
	"errors"
	"time"
)

// GraphEdge is one dependency or runs-on edge between two entity keys. Direction is ignored.
type GraphEdge struct{ From, To string }

// GraphData is an organisation's graph as its loader read it.
type GraphData struct {
	Edges   []GraphEdge
	Aliases map[string]string
	AsOf    time.Time
}

// ErrGraphTooLarge: the graph is over the edge cap.
var ErrGraphTooLarge = errors.New("incidents: topology graph over the edge cap")

// BuildSnapshot is a stub (#707 tests first).
func BuildSnapshot(ctx context.Context, d GraphData, maxEdges int) (*Snapshot, error) {
	return &Snapshot{}, nil
}

// Snapshot is a stub.
type Snapshot struct{}

func (s *Snapshot) Neighbours(e string) []string { return nil }
func (s *Snapshot) Canonical(e string) string    { return "" }
func (s *Snapshot) AsOf() time.Time              { return time.Time{} }
func (s *Snapshot) Edges() int                   { return 0 }
func (s *Snapshot) Hops() Hops                   { return s.hops(0) }
func (s *Snapshot) hops(memoCap int) Hops        { return func(string, []string) int { return -2 } }
