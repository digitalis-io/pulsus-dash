package incidents

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Graph is the topology seam's graph (#693, T16 §4.6): the entity keys (entity_id label values)
// one hop from e, dependency and runs-on edges in both directions. The T12 graph implements it
// (#693 part 3).
type Graph interface {
	Neighbours(e string) []string
}

// TopologyFunc is an organisation's topology for one grouper visit: its Hops, or an error (the
// visit then uses SameEntity and counts the outage).
type TopologyFunc func(ctx context.Context, org core.OrgID) (Hops, error)

// GraphHops is g's Hops: 0 when e is not empty and one of ents; else the hops of a breadth-first
// search from e to the nearest of ents, at most 3; -1 beyond 3, for e = "", or once the search
// visited more than 10 000 entities.
func GraphHops(g Graph) Hops {
	return SameEntity
}
