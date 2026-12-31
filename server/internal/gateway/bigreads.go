package gateway

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
)

// BigReads bounds the reads whose size nobody knows before they are done: one trace, later the trees of profiles (T06-031).
type BigReads struct{}

// bigReadLimits are the places of a server, and how long somebody waits for one.
type bigReadLimits struct {
	places, tenant  int // read at once; of those a tenant's
	large, waiting  int // that keep more than a small read may; that wait for such a place
	wait, waitLarge time.Duration
}

func newBigReads(l bigReadLimits, reg prometheus.Registerer) *BigReads { return &BigReads{} }

// Place is one read's place.
type Place struct{}

// Enter waits for a place, before the source is asked. token: an access token asks; all of them together get half of a tenant's.
func (b *BigReads) Enter(ctx context.Context, binding uuid.UUID, token bool) (*Place, error) {
	return &Place{}, nil
}

// Large takes one of the large places, once the read keeps more than a small one may.
func (p *Place) Large(ctx context.Context) error { return nil }

// Release gives back all that p holds. It may be called again.
func (p *Place) Release() {}
