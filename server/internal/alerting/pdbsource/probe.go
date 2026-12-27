package pdbsource

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// The prober (#593 §4.3, ADR-0073 §8, T16-010): every candidate probes every PulsusDB binding of
// every organisation with a rule, each binding in its own slot at phase + k·Every, through the
// binding's reserved probe slot in the alerting lane. Headers count at receipt (the header hook);
// the latest is the heartbeat's okAtMs, in Postgres time, which the leader's peers are judged by.

const (
	// probeEvery and probeTimeout are the defaults of ProberOptions.Every and Timeout.
	probeEvery   = 15 * time.Second
	probeTimeout = 5 * time.Second
	// probeBound is the supported scale: bindings per process (ProberOptions.MaxBindings).
	probeBound = 1500
	// probeReread is how often the binding set is read again.
	probeReread = time.Second
)

// ProberOptions configure a Prober.
type ProberOptions struct {
	PulsusDB *pulsusdb.Client
	// Call is one probe; nil is PulsusDB.RuntimeInfo. ctx carries the header hook.
	Call     func(ctx context.Context, rc *core.RequestCtx) error
	Bindings func() []core.TenantBinding // eval.(*Evaluator).Bindings
	Health   *Health
	PGNow    func() time.Time // lease.(*PGClock).Now
	Now      func() time.Time // the client's wall clock; nil: time.Now
	Rand     func() float64   // [0,1), the slots' phases; nil: math/rand/v2
	// Every and Timeout: 0 is 15 s and 5 s; Timeout must be below Every, so a probe ends before
	// its binding's next slot.
	Every, Timeout time.Duration
	// MaxBindings is the supported scale bound; 0 is 1,500. Above it the probes still run, with a
	// log and dash_alerting_probe_over_capacity 1.
	MaxBindings int
	Registerer  prometheus.Registerer // takes dash_alerting_probe_over_capacity; nil registers nothing
	Logger      *slog.Logger          // nil discards
}

// Prober probes every binding of every organisation with a rule (#593). Run owns the slots; Stats
// is safe from any goroutine.
type Prober struct {
	o     ProberOptions
	log   *slog.Logger
	call  func(ctx context.Context, rc *core.RequestCtx) error
	gauge prometheus.Gauge

	mu         sync.Mutex
	lastAnswer time.Time // the latest probe header instant (Now); zero: none

	over bool // Run's goroutine only: the binding set is above the bound
}

// NewProber returns a prober; Timeout ≥ Every, or a missing Bindings, Health or PGNow, is an
// error. It registers dash_alerting_probe_over_capacity on Registerer.
func NewProber(o ProberOptions) (*Prober, error) {
	if o.Every <= 0 {
		o.Every = probeEvery
	}
	if o.Timeout <= 0 {
		o.Timeout = probeTimeout
	}
	if o.MaxBindings <= 0 {
		o.MaxBindings = probeBound
	}
	if o.Timeout >= o.Every {
		return nil, fmt.Errorf("pdbsource: the probe timeout %v must be below its interval %v", o.Timeout, o.Every)
	}
	if o.Bindings == nil || o.Health == nil || o.PGNow == nil {
		return nil, errors.New("pdbsource: the prober needs Bindings, Health and PGNow")
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Rand == nil {
		o.Rand = rand.Float64 //nolint:gosec // a slot's phase, not security
	}
	p := &Prober{o: o, log: o.Logger, call: o.Call}
	if p.log == nil {
		p.log = slog.New(slog.DiscardHandler)
	}
	if p.call == nil {
		if o.PulsusDB == nil {
			return nil, errors.New("pdbsource: the prober needs PulsusDB or Call")
		}
		p.call = func(ctx context.Context, rc *core.RequestCtx) error {
			_, err := o.PulsusDB.RuntimeInfo(ctx, rc)
			return err
		}
	}
	p.gauge = prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_probe_over_capacity",
		Help: "1 while this process has more PulsusDB bindings to probe than the supported bound (1,500), else 0."})
	if o.Registerer != nil {
		if err := o.Registerer.Register(p.gauge); err != nil {
			return nil, fmt.Errorf("pdbsource: probe metrics: %w", err)
		}
	}
	return p, nil
}

// Run probes until ctx ends: it reads the binding set now and every second, starts a slot for each
// binding new to it and cancels the slot of each binding gone from it. It returns once every slot
// has ended.
func (p *Prober) Run(ctx context.Context) {
	slots := map[core.TenantBinding]context.CancelFunc{}
	var wg sync.WaitGroup
	defer func() {
		for _, cancel := range slots {
			cancel()
		}
		wg.Wait()
	}()
	t := time.NewTicker(probeReread)
	defer t.Stop()
	for {
		bs := p.o.Bindings()
		p.capacity(ctx, len(bs))
		read := time.Now() // the grid start of the slots this read starts
		seen := make(map[core.TenantBinding]struct{}, len(bs))
		for _, b := range bs {
			seen[b] = struct{}{}
			if _, ok := slots[b]; ok {
				continue
			}
			sctx, cancel := context.WithCancel(ctx)
			slots[b] = cancel
			// The phase is drawn once, here, so Rand is only called from this goroutine.
			first := read.Add(time.Duration(p.o.Rand() * float64(p.o.Every)))
			wg.Go(func() { p.slot(sctx, b, first) })
		}
		for b, cancel := range slots {
			if _, ok := seen[b]; !ok {
				cancel()
				delete(slots, b)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// capacity logs a crossing of the bound and sets the gauge.
func (p *Prober) capacity(ctx context.Context, n int) {
	over := n > p.o.MaxBindings
	if over && !p.over {
		p.log.WarnContext(ctx, "alerting_probe_over_capacity", "bindings", n, "bound", p.o.MaxBindings)
	}
	p.over = over
	if over {
		p.gauge.Set(1)
	} else {
		p.gauge.Set(0)
	}
}

// slot probes b at first, first + Every, first + 2·Every, … (the monotonic clock) until ctx ends.
// A probe ends before the next slot (Timeout < Every); a slot that passed while the probe ran
// (scheduler delay) is skipped, so one probe of b is in flight at most and none queues.
func (p *Prober) slot(ctx context.Context, b core.TenantBinding, first time.Time) {
	next := first
	timer := time.NewTimer(time.Until(next))
	defer timer.Stop()
	failing := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		failing = p.probe(ctx, b, failing)
		now := time.Now()
		for !next.After(now) {
			next = next.Add(p.o.Every)
		}
		timer.Reset(next.Sub(now))
	}
}

// probe runs one probe of b in its organisation and records its outcome; it returns whether b's
// probes are failing (no answer), logging the first failure and the recovery of a streak.
func (p *Prober) probe(ctx context.Context, b core.TenantBinding, failing bool) bool {
	pctx, cancel := context.WithTimeout(ctx, p.o.Timeout)
	defer cancel()
	rc := &core.RequestCtx{Org: b.OrgID, Actor: core.SystemActor(), Tenant: core.TenantCtx{Org: b.OrgID, Binding: b},
		Principal: core.SystemPrincipal, Scope: core.FullTenantScope(), Priority: core.PriorityAlertingProbe,
		RequestID: "alert/probe/" + b.Slug}
	err := p.call(pulsusdb.WithOnHeaders(pctx, p.hook), rc)
	if ctx.Err() != nil {
		return failing // the slot ended: the binding left the set, or the process stops
	}
	o := Classify(err)
	p.o.Health.Record(o)
	switch {
	case o == OutcomeReached && failing:
		p.log.InfoContext(ctx, "alerting_probe_recovered", "tenant", b.Slug)
		return false
	case o != OutcomeReached && !failing:
		p.log.WarnContext(ctx, "alerting_probe_failed", "tenant", b.Slug, "kind", kindOf(err))
		return true
	}
	return failing
}

// hook is a probe's header hook: an answer for the health window and the latest okAt.
func (p *Prober) hook(at time.Time) {
	p.o.Health.Reached(at)
	p.mu.Lock()
	if at.After(p.lastAnswer) {
		p.lastAnswer = at
	}
	p.mu.Unlock()
}

// Stats is the heartbeat's "pulsusdb" object, nil when empty: okAtMs, the latest probe header
// instant, and failingSinceMs, the start of the health window's no-response streak, both in
// Postgres time (Unix ms) by the offset PGNow − Now taken at the call.
func (p *Prober) Stats() map[string]any {
	off := p.o.PGNow().Sub(p.o.Now())
	p.mu.Lock()
	last := p.lastAnswer
	p.mu.Unlock()
	out := map[string]any{}
	if !last.IsZero() {
		out["okAtMs"] = last.Add(off).UnixMilli()
	}
	if since, ok := p.o.Health.FailingSince(); ok {
		out["failingSinceMs"] = since.Add(off).UnixMilli()
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
