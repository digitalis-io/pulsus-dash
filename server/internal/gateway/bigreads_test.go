package gateway

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

func isBusy(err error) string {
	var e *pulsusdb.Error
	if errors.As(err, &e) && e.Kind == pulsusdb.KindBusy && e.RetryAfter != "" {
		return e.Reason
	}
	return ""
}

func fewPlaces() bigReadLimits {
	return bigReadLimits{places: 4, tenant: 2, large: 1, waiting: 1, wait: 200 * time.Millisecond, waitLarge: 600 * time.Millisecond}
}

// unit:big-reads (T06-031): the places of a server and of a tenant, of tokens and of large reads.
func TestBigReads(t *testing.T) {
	ctx := context.Background()
	b := newBigReads(fewPlaces(), nil)
	ada, bob, cy := uuid.New(), uuid.New(), uuid.New()
	enter := func(who uuid.UUID, token bool) *Place {
		t.Helper()
		p, err := b.Enter(ctx, who, token)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	a1, a2 := enter(ada, false), enter(ada, false)
	start := time.Now()
	if _, err := b.Enter(ctx, ada, false); isBusy(err) != "read_places" || time.Since(start) < 160*time.Millisecond {
		t.Errorf("a tenant's third: %v after %v", err, time.Since(start))
	}
	b1 := enter(bob, true)
	if _, err := b.Enter(ctx, bob, true); isBusy(err) != "read_places" { // half of two, for all tokens
		t.Errorf("a second token: %v", err)
	}
	b2 := enter(bob, false)
	if _, err := b.Enter(ctx, cy, false); isBusy(err) != "read_places" {
		t.Errorf("the server's fifth: %v", err)
	}
	// Who waits gets a place as soon as one is free. Given back twice, it is free once.
	got := make(chan error, 2)
	go func() { _, err := b.Enter(ctx, cy, false); got <- err }()
	time.Sleep(50 * time.Millisecond)
	a1.Release()
	a1.Release()
	if err := <-got; err != nil {
		t.Errorf("who waited: %v", err)
	}
	if _, err := b.Enter(ctx, ada, false); isBusy(err) == "" {
		t.Error("a place given back twice is free twice")
	}
	// Large ones.
	if err := a2.Large(ctx); err != nil {
		t.Fatal(err)
	}
	go func() { got <- b1.Large(ctx) }()
	time.Sleep(80 * time.Millisecond)
	start = time.Now()
	if err := b2.Large(ctx); isBusy(err) != "large_read_places" || time.Since(start) > 300*time.Millisecond {
		t.Errorf("one more than may wait: %v after %v", err, time.Since(start))
	}
	a2.Release()
	if err := <-got; err != nil {
		t.Errorf("who waited for a large place: %v", err)
	}
	start = time.Now()
	if err := b2.Large(ctx); isBusy(err) != "large_read_places" || time.Since(start) < 550*time.Millisecond {
		t.Errorf("waited in vain: %v after %v", err, time.Since(start))
	}
	gone, cancel := context.WithCancel(ctx)
	cancel()
	if err := b2.Large(gone); !errors.Is(err, context.Canceled) {
		t.Errorf("gone: %v", err)
	}
	if _, err := b.Enter(gone, ada, false); err != nil && !errors.Is(err, context.Canceled) {
		t.Errorf("gone: %v", err)
	}
}

// Whatever happens at once, never more than the limits have a place, and all are free in the end.
func TestBigReadsRace(t *testing.T) {
	l := bigReadLimits{places: 5, tenant: 3, large: 2, waiting: 3, wait: 5 * time.Millisecond, waitLarge: 5 * time.Millisecond}
	b := newBigReads(l, nil)
	tenants := []uuid.UUID{uuid.New(), uuid.New(), uuid.New()}
	var mu sync.Mutex
	in, large, most, mostLarge := 0, 0, 0, 0
	count := func(n *int, top *int, by int) {
		mu.Lock()
		defer mu.Unlock()
		*n += by
		*top = max(*top, *n)
	}
	var wg sync.WaitGroup
	for i := range 40 {
		wg.Go(func() {
			for range 30 {
				p, err := b.Enter(context.Background(), tenants[i%3], i%2 == 0)
				if err != nil {
					continue
				}
				count(&in, &most, 1)
				if i%3 != 0 && p.Large(context.Background()) == nil {
					count(&large, &mostLarge, 1)
					time.Sleep(time.Millisecond)
					count(&large, &mostLarge, -1)
				}
				count(&in, &most, -1)
				p.Release()
			}
		})
	}
	wg.Wait()
	if most != l.places || mostLarge != l.large {
		t.Errorf("%d at once of %d, %d large of %d", most, l.places, mostLarge, l.large)
	}
	var held []*Place
	for i := range l.places {
		p, err := b.Enter(context.Background(), tenants[i%3], false)
		if err != nil {
			t.Fatalf("place %d isn't free: %v", i, err)
		}
		held = append(held, p)
	}
	for i := range l.large {
		if err := held[i].Large(context.Background()); err != nil {
			t.Errorf("large place %d isn't free: %v", i, err)
		}
	}
}

// What the operator sees: places taken, who waits, who was refused.
func TestBigReadsMetrics(t *testing.T) {
	reg := prometheus.NewRegistry()
	b := newBigReads(fewPlaces(), reg)
	ada := uuid.New()
	p, _ := b.Enter(context.Background(), ada, false)
	_ = p.Large(context.Background())
	_, _ = b.Enter(context.Background(), ada, false)
	_, _ = b.Enter(context.Background(), ada, false)
	want := `
# HELP dash_big_reads_refused_total Large reads (traces) refused because no place was free in time, by kind of place.
# TYPE dash_big_reads_refused_total counter
dash_big_reads_refused_total{kind="large"} 0
dash_big_reads_refused_total{kind="read"} 1
# HELP dash_big_reads_taken Places taken by large reads (traces), by kind of place.
# TYPE dash_big_reads_taken gauge
dash_big_reads_taken{kind="large"} 1
dash_big_reads_taken{kind="read"} 2
# HELP dash_big_reads_waiting Large reads (traces) that wait for a place, by kind of place.
# TYPE dash_big_reads_waiting gauge
dash_big_reads_waiting{kind="large"} 0
dash_big_reads_waiting{kind="read"} 0
`
	if err := testutil.GatherAndCompare(reg, strings.NewReader(want), "dash_big_reads_refused_total", "dash_big_reads_taken", "dash_big_reads_waiting"); err != nil {
		t.Error(err)
	}
}
