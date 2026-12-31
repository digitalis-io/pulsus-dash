package gateway

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// BigReads bounds the reads whose size nobody knows before they are done: one trace, later the trees of profiles (T06-031).
// Each has a place from before the source is asked until its last line is written. A read that turns out to be large needs
// one of the few large places as well. It asks for that once and never for another small one, so no two wait for each other.
// Of both kinds a tenant has a share, so that none keeps the others from theirs.
type BigReads struct {
	limits  bigReadLimits
	places  chan struct{}
	large   chan struct{}
	seats   chan struct{} // to wait for a large place on
	tenants sync.Map      // binding ID → *tenantPlaces
	small   readCount
	big     readCount
}

// bigReadLimits are the places of a server, and how long somebody waits for one.
type bigReadLimits struct {
	places, tenant int // read at once; of those a tenant's
	large, waiting int // that keep more than a small read may; that wait for such a place
	// A tenant's share of those.
	tenantLarge, tenantWaiting int
	wait, waitLarge            time.Duration
}

type tenantPlaces struct{ all, tokens, large, seats chan struct{} }

// readCount is what the operator sees of one kind of place.
type readCount struct {
	taken, waiting atomic.Int64
	refused        atomic.Int64
}

func newBigReads(l bigReadLimits, reg prometheus.Registerer) *BigReads {
	b := &BigReads{limits: l, places: make(chan struct{}, l.places), large: make(chan struct{}, l.large), seats: make(chan struct{}, l.waiting)}
	if reg == nil {
		return b
	}
	for kind, c := range map[string]*readCount{"read": &b.small, "large": &b.big} {
		labels := prometheus.Labels{"kind": kind}
		value := func(v *atomic.Int64) func() float64 { return func() float64 { return float64(v.Load()) } }
		reg.MustRegister(
			prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "dash_big_reads_taken", ConstLabels: labels,
				Help: "Places taken by large reads (traces), by kind of place."}, value(&c.taken)),
			prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "dash_big_reads_waiting", ConstLabels: labels,
				Help: "Large reads (traces) that wait for a place, by kind of place."}, value(&c.waiting)),
			prometheus.NewCounterFunc(prometheus.CounterOpts{Name: "dash_big_reads_refused_total", ConstLabels: labels,
				Help: "Large reads (traces) refused because no place was free in time, by kind of place."}, value(&c.refused)))
	}
	return b
}

// Place is one read's place.
type Place struct {
	b    *BigReads
	own  *tenantPlaces
	mu   sync.Mutex
	held []chan struct{}
	big  bool
	over bool
}

// Enter waits for a place, before the source is asked. token: an access token asks; all of them together get half of a tenant's.
// A tenant's own places come first, so who waits for those keeps none of the server's.
func (b *BigReads) Enter(ctx context.Context, binding uuid.UUID, token bool) (*Place, error) {
	v, ok := b.tenants.Load(binding)
	if !ok {
		v, _ = b.tenants.LoadOrStore(binding, &tenantPlaces{all: make(chan struct{}, b.limits.tenant), tokens: make(chan struct{}, max(1, b.limits.tenant/2)),
			large: make(chan struct{}, b.limits.tenantLarge), seats: make(chan struct{}, b.limits.tenantWaiting)})
	}
	own := v.(*tenantPlaces)
	lanes := []chan struct{}{own.all, b.places}
	if token {
		lanes = []chan struct{}{own.tokens, own.all, b.places}
	}
	p := &Place{b: b, own: own}
	b.small.waiting.Add(1)
	defer b.small.waiting.Add(-1)
	wait := time.NewTimer(b.limits.wait)
	defer wait.Stop()
	for _, lane := range lanes {
		if err := take(ctx, lane, wait.C); err != nil {
			p.free()
			if err == errNoPlace {
				b.small.refused.Add(1)
				err = &pulsusdb.Error{Kind: pulsusdb.KindBusy, Reason: "read_places", RetryAfter: "5", Message: "too many traces are being read at the moment"}
			}
			return nil, err
		}
		p.held = append(p.held, lane)
	}
	b.small.taken.Add(1)
	return p, nil
}

type placeError struct{}

func (placeError) Error() string { return "gateway: no place in time" }

var errNoPlace error = placeError{}

// free puts one into lane if there is room at once.
func free(lane chan struct{}) bool {
	select {
	case lane <- struct{}{}:
		return true
	default:
		return false
	}
}

// take puts one into lane, or fails when the wait is over or ctx ends. Who came first is served first.
func take(ctx context.Context, lane chan struct{}, over <-chan time.Time) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if free(lane) {
		return nil
	}
	select {
	case lane <- struct{}{}:
		return nil
	case <-over:
		return errNoPlace
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Large takes one of the large places, once the read keeps more than a small one may: the tenant's first, then the server's. Only a
// few may wait for one, of a tenant fewer still: each of them holds what it has read so far, and its call at the source.
func (p *Place) Large(ctx context.Context) error {
	b := p.b
	lanes := []chan struct{}{p.own.large, b.large}
	var got, seats []chan struct{}
	leave := func(of []chan struct{}) {
		for _, lane := range of {
			<-lane
		}
	}
	refuse := func(err error) error {
		leave(got)
		if err != errNoPlace {
			return err
		}
		b.big.refused.Add(1)
		return &pulsusdb.Error{Kind: pulsusdb.KindBusy, Reason: "large_read_places", RetryAfter: "10", Message: "too many large traces are being read at the moment"}
	}
	for len(got) < len(lanes) && free(lanes[len(got)]) {
		got = append(got, lanes[len(got)])
	}
	if len(got) < len(lanes) {
		for _, seat := range []chan struct{}{p.own.seats, b.seats} {
			if !free(seat) {
				leave(seats)
				return refuse(errNoPlace)
			}
			seats = append(seats, seat)
		}
		b.big.waiting.Add(1)
		wait := time.NewTimer(b.limits.waitLarge)
		var err error
		for _, lane := range lanes[len(got):] {
			if err = take(ctx, lane, wait.C); err != nil {
				break
			}
			got = append(got, lane)
		}
		wait.Stop()
		b.big.waiting.Add(-1)
		leave(seats)
		if err != nil {
			return refuse(err)
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.held, p.big = append(p.held, got...), true
	b.big.taken.Add(1)
	return nil
}

// Release gives back all that p holds. It may be called again.
func (p *Place) Release() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.over {
		return
	}
	p.over = true
	p.b.small.taken.Add(-1)
	if p.big {
		p.b.big.taken.Add(-1)
	}
	p.free()
}

func (p *Place) free() {
	for _, lane := range p.held {
		<-lane
	}
	p.held = nil
}
