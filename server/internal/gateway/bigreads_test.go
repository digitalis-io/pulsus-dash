package gateway

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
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

// The tests of what waits have a wait that ends (short) or one that doesn't (never), so that no machine is too slow for them.
const short, never = 100 * time.Millisecond, time.Hour

func fewPlaces() bigReadLimits {
	return bigReadLimits{places: 4, tenant: 2, large: 2, waiting: 4, tenantLarge: 1, tenantWaiting: 2, wait: short, waitLarge: never}
}

func enterOne(t *testing.T, b *BigReads, who uuid.UUID, token bool) *Place {
	t.Helper()
	p, err := b.Enter(context.Background(), who, token)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// until waits for ok, which must come about.
func until(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; !ok(); i++ {
		if i > 6000 {
			t.Fatalf("%s: never", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// unit:big-reads (T06-031): the places of a server, of a tenant and of tokens.
func TestBigReads(t *testing.T) {
	ctx := context.Background()
	b := newBigReads(fewPlaces(), nil)
	ada, bob, cy := uuid.New(), uuid.New(), uuid.New()
	enterOne(t, b, ada, false)
	enterOne(t, b, ada, false)
	start := time.Now()
	if _, err := b.Enter(ctx, ada, false); isBusy(err) != "read_places" || time.Since(start) < short {
		t.Errorf("a tenant's third: %v after %v", err, time.Since(start))
	}
	enterOne(t, b, bob, true)
	if _, err := b.Enter(ctx, bob, true); isBusy(err) != "read_places" { // half of two, for all tokens
		t.Errorf("a second token: %v", err)
	}
	enterOne(t, b, bob, false)
	if _, err := b.Enter(ctx, cy, false); isBusy(err) != "read_places" {
		t.Errorf("the server's fifth: %v", err)
	}
	// Who waits gets a place as soon as one is free. Given back twice, it is free once.
	l := fewPlaces()
	l.wait = never
	b = newBigReads(l, nil)
	a1, _ := enterOne(t, b, ada, false), enterOne(t, b, ada, false)
	got := make(chan error, 1)
	go func() { _, err := b.Enter(ctx, ada, false); got <- err }()
	until(t, "somebody waits", func() bool { return b.small.waiting.Load() == 1 })
	a1.Release()
	a1.Release()
	if err := <-got; err != nil {
		t.Errorf("who waited: %v", err)
	}
	soon, end := context.WithTimeout(ctx, short)
	defer end()
	if _, err := b.Enter(soon, ada, false); err == nil {
		t.Error("a place given back twice is free twice")
	}
	gone, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := b.Enter(gone, ada, false); !errors.Is(err, context.Canceled) {
		t.Errorf("gone: %v", err)
	}
}

// Large places: one a tenant, tokens within it, and a part of the seats to wait on, so that one tenant can't keep the others from theirs.
func TestBigReadsLarge(t *testing.T) {
	ctx := context.Background()
	b := newBigReads(bigReadLimits{places: 20, tenant: 10, large: 2, waiting: 4, tenantLarge: 1, tenantWaiting: 2, wait: short, waitLarge: never}, nil)
	ada, bob, cy := uuid.New(), uuid.New(), uuid.New()
	large := func(who uuid.UUID, token bool) (*Place, chan error) {
		p, got := enterOne(t, b, who, token), make(chan error, 1)
		go func() { got <- p.Large(ctx) }()
		return p, got
	}
	soon := func(what string, got chan error) error {
		t.Helper()
		select {
		case err := <-got:
			return err
		case <-time.After(30 * time.Second):
			t.Fatalf("%s: no answer", what)
			return nil
		}
	}
	a1, got := large(ada, true)
	if err := soon("a tenant's first", got); err != nil {
		t.Fatal(err)
	}
	a2, second := large(ada, true)
	until(t, "the second waits", func() bool { return b.big.waiting.Load() == 1 })
	a3, third := large(ada, false)
	until(t, "the third waits", func() bool { return b.big.waiting.Load() == 2 })
	for _, token := range []bool{true, false} { // its seats are taken
		p, got := large(ada, token)
		if err := soon("a tenant's fourth", got); isBusy(err) != "large_read_places" {
			t.Errorf("a tenant's fourth: %v", err)
		}
		p.Release()
	}
	b1, got := large(bob, false)
	if err := soon("another tenant", got); err != nil {
		t.Errorf("another tenant's first: %v", err)
	}
	_, c1 := large(cy, false)
	until(t, "a third tenant waits", func() bool { return b.big.waiting.Load() == 3 })
	// The first tenant gives its place back: it is for who waited for one of the server's, not for the tenant's next.
	a1.Release()
	if err := soon("the third tenant", c1); err != nil {
		t.Errorf("the third tenant: %v", err)
	}
	select {
	case err := <-second:
		t.Errorf("three have a large place: %v", err)
	case err := <-third:
		t.Errorf("three have a large place: %v", err)
	default:
	}
	b1.Release()
	first := make(chan *Place, 2)
	turn := func(p *Place, got chan error) {
		if err := <-got; err != nil {
			t.Errorf("who waited: %v", err)
		}
		first <- p
	}
	go turn(a2, second)
	go turn(a3, third)
	(<-first).Release()
	(<-first).Release()
	// Who leaves, or waits in vain, leaves nothing behind.
	b.limits.waitLarge = short
	d1, d2 := enterOne(t, b, ada, false), enterOne(t, b, ada, false)
	if err := d1.Large(ctx); err != nil {
		t.Errorf("free again: %v", err)
	}
	for range 3 {
		if err := d2.Large(ctx); isBusy(err) != "large_read_places" {
			t.Errorf("waited in vain: %v", err)
		}
		gone, cancel := context.WithCancel(ctx)
		cancel()
		if err := d2.Large(gone); !errors.Is(err, context.Canceled) {
			t.Errorf("gone: %v", err)
		}
	}
	d1.Release()
	if err := d2.Large(ctx); err != nil || b.big.waiting.Load() != 0 {
		t.Errorf("after all those: %v, %d wait", err, b.big.waiting.Load())
	}
}

// Two tenants that ask for more large traces than they may have wait for themselves alone: a third one is queued for the server's
// place, and gets it as soon as one is free.
func TestBigReadsThirdTenant(t *testing.T) {
	ctx := context.Background()
	b := newBigReads(bigReadLimits{places: 20, tenant: 10, large: 2, waiting: 4, tenantLarge: 1, tenantWaiting: 2, wait: short, waitLarge: never}, nil)
	var first []*Place
	waited := make(chan error, 4)
	for _, who := range []uuid.UUID{uuid.New(), uuid.New()} {
		p := enterOne(t, b, who, false)
		if err := p.Large(ctx); err != nil {
			t.Fatal(err)
		}
		first = append(first, p)
		for range 2 {
			p := enterOne(t, b, who, false)
			go func() {
				err := p.Large(ctx)
				p.Release()
				waited <- err
			}()
		}
	}
	until(t, "two of each wait", func() bool { return b.big.waiting.Load() == 4 })
	third, got := enterOne(t, b, uuid.New(), false), make(chan error, 1)
	go func() { got <- third.Large(ctx) }()
	until(t, "the third tenant waits or is refused", func() bool { return b.big.waiting.Load() == 5 || len(got) == 1 })
	first[0].Release()
	if err := <-got; err != nil {
		t.Errorf("the third tenant: %v", err)
	}
	third.Release()
	first[1].Release()
	for range 4 {
		if err := <-waited; err != nil {
			t.Errorf("who waited: %v", err)
		}
	}
}

// Whatever happens at once, never more than the limits have a place, and all are free in the end.
func TestBigReadsRace(t *testing.T) {
	l := bigReadLimits{places: 5, tenant: 3, large: 2, waiting: 4, tenantLarge: 1, tenantWaiting: 2, wait: 5 * time.Millisecond, waitLarge: 5 * time.Millisecond}
	b := newBigReads(l, nil)
	tenants := []uuid.UUID{uuid.New(), uuid.New(), uuid.New()}
	var in, large [4]atomic.Int64 // of each tenant, and of all
	var once sync.Once
	enter := func(what string, of *[4]atomic.Int64, who, most, all int) func() {
		if of[who].Add(1) > int64(most) || of[3].Add(1) > int64(all) {
			once.Do(func() { t.Errorf("more than %d of a tenant or %d of all are %s", most, all, what) })
		}
		return func() { of[who].Add(-1); of[3].Add(-1) }
	}
	var wg sync.WaitGroup
	for i := range 40 {
		wg.Go(func() {
			for range 30 {
				p, err := b.Enter(context.Background(), tenants[i%3], i%2 == 0)
				if err != nil {
					continue
				}
				leave := enter("read", &in, i%3, l.tenant, l.places)
				if p.Large(context.Background()) == nil {
					less := enter("large", &large, i%3, l.tenantLarge, l.large)
					time.Sleep(time.Millisecond)
					less()
				}
				leave()
				p.Release()
			}
		})
	}
	wg.Wait()
	b.limits.wait, b.limits.waitLarge = never, never // what isn't free now never is
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for i := range l.places {
		p, err := b.Enter(ctx, tenants[i%3], false)
		if err != nil {
			t.Fatalf("place %d isn't free: %v", i, err)
		}
		if i < l.large {
			if err := p.Large(ctx); err != nil {
				t.Errorf("large place %d isn't free: %v", i, err)
			}
		}
	}
	if s, w := b.small.waiting.Load(), b.big.waiting.Load(); s != 0 || w != 0 {
		t.Errorf("%d and %d still wait", s, w)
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
