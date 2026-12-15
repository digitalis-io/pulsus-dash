//go:build itest

package rca

import (
	"context"
	"net"
	"net/url"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// stallProxy forwards TCP to target's host and, while stalled, forwards nothing (a stalled
// network: a statement or a ROLLBACK sent then waits for an answer).
type stallProxy struct {
	mu      sync.Mutex
	stalled bool
	resume  chan struct{}
}

func (p *stallProxy) stall() {
	p.mu.Lock()
	if !p.stalled {
		p.stalled, p.resume = true, make(chan struct{})
	}
	p.mu.Unlock()
}

func (p *stallProxy) unstall() {
	p.mu.Lock()
	if p.stalled {
		p.stalled = false
		close(p.resume)
	}
	p.mu.Unlock()
}

// wait blocks while stalled.
func (p *stallProxy) wait() {
	p.mu.Lock()
	ch, s := p.resume, p.stalled
	p.mu.Unlock()
	if s {
		<-ch
	}
}

func (p *stallProxy) copy(dst, src net.Conn) {
	buf := make([]byte, 32<<10)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			p.wait()
			if _, werr := dst.Write(buf[:n]); werr != nil {
				break
			}
		}
		if err != nil {
			break
		}
	}
	_ = dst.Close()
	_ = src.Close()
}

// newStallProxy returns target rewritten to the proxy.
func newStallProxy(t *testing.T, target string) (*stallProxy, string) {
	t.Helper()
	u, err := url.Parse(target)
	if err != nil {
		t.Fatal(err)
	}
	upstream := u.Host
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &stallProxy{}
	t.Cleanup(func() {
		p.unstall()
		_ = ln.Close()
	})
	go func() {
		for {
			down, err := ln.Accept()
			if err != nil {
				return
			}
			up, err := net.Dial("tcp", upstream)
			if err != nil {
				_ = down.Close()
				continue
			}
			go p.copy(up, down)
			go p.copy(down, up)
		}
	}()
	u.Host = ln.Addr().String()
	return p, u.String()
}

// Code review r2 #2: a sweep whose page transaction cannot roll back (the network stalls once its
// budget is spent) still returns within SweepBudget + 500 ms; the stalled connection is not
// reused: the next sweep, the network back, works.
func TestStage1SweepSlowRollback(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
				VALUES ($1, gen_random_uuid(), 1, 'i', 'SEV2', 'open', $2, $2, $2)`, uuid.UUID(e.org), T0)
			p, proxied := newStallProxy(t, e.tdb.AppURL)
			db, err := store.Open(itestCtx(t), proxied, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			var block sync.Once
			r, err := New(Options{DB: db, Sweep: time.Nanosecond, Registerer: prometheus.NewRegistry(),
				TestSweepHook: func(ctx context.Context, _ core.OrgID) {
					block.Do(func() {
						p.stall()
						<-ctx.Done()
					})
				}})
			if err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			err = r.sweep(itestCtx(t), e.w)
			took := time.Since(start)
			p.unstall()
			if err != nil || took > SweepBudget+500*time.Millisecond+250*time.Millisecond {
				t.Fatalf("sweep with a stalled rollback: %v after %v, want nil within %v + 500 ms", err, took, SweepBudget)
			}
			if err := r.sweep(itestCtx(t), e.w); err != nil {
				t.Fatal(err)
			}
			if q := r.queued(); len(q) != 1 {
				t.Errorf("the next sweep queued %d, want 1", len(q))
			}
		})
	}
}

// Code review r2 #3, #5: an organisation whose page keeps blocking goes to the back of the
// sweep, so the next organisation is swept on the next pass; it resumes from its saved cursor once
// it unblocks. An organisation list cut by the budget is retried on the next pass.
func TestStage1SweepRotatesCut(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			var mu sync.Mutex
			var blocked core.OrgID
			e := newREnv(t, c, envOpts{runner: func(o *Options) {
				o.Page = 2
				o.TestSweepHook = func(ctx context.Context, org core.OrgID) {
					mu.Lock()
					b := blocked
					mu.Unlock()
					if org == b {
						<-ctx.Done()
					}
				}
			}})
			org2 := uuid.New()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-2', 'Org 2')", org2)
			for _, o := range []uuid.UUID{uuid.UUID(e.org), org2} {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
					SELECT $1, gen_random_uuid(), n, 'i' || n, 'SEV2', 'open', $2, $2, $2 FROM generate_series(1, 3) n`, o, T0)
			}
			// The blocked organisation is the first the sweep lists (by id).
			first, second := e.org, core.OrgID(org2)
			if uuid.UUID(second).String() < uuid.UUID(first).String() {
				first, second = second, first
			}
			numbers := func(org core.OrgID) []int64 {
				var out []int64
				for _, k := range e.r.queued() {
					if k.org == org {
						out = append(out, e.n(t, "SELECT number FROM incidents WHERE id = $1", k.id))
					}
				}
				return out
			}
			sweep := func() {
				t.Helper()
				if err := e.r.sweep(itestCtx(t), e.w); err != nil {
					t.Fatal(err)
				}
			}
			sweep() // both: numbers 1 and 2, cursors at 2
			if a, b := numbers(first), numbers(second); len(a) != 2 || len(b) != 2 {
				t.Fatalf("first sweep queued %v and %v, want two each", a, b)
			}
			e.drain(t)
			mu.Lock()
			blocked = first
			mu.Unlock()
			sweep() // the blocked organisation is cut and goes to the back
			sweep() // the other is swept first: its number 3
			if b := numbers(second); len(b) != 1 || b[0] != 3 {
				t.Errorf("the organisation behind the blocked one queued %v, want [3]", b)
			}
			e.drain(t)
			mu.Lock()
			blocked = core.OrgID{}
			mu.Unlock()
			sweep() // the unblocked organisation resumes from its cursor
			if a := numbers(first); len(a) != 1 || a[0] != 3 {
				t.Errorf("the unblocked organisation queued %v, want [3] (from its cursor)", a)
			}
			if v := counter(t, e.reg, "dash_rca_stage1_sweep_cut_total", ""); v != 2 {
				t.Errorf("sweep cuts %v, want 2", v)
			}
		})
		t.Run(c.Name+"/orgs", func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
				VALUES ($1, gen_random_uuid(), 1, 'i', 'SEV2', 'open', $2, $2, $2)`, uuid.UUID(e.org), T0)
			db, err := store.Open(itestCtx(t), e.tdb.AppURL, 1)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			r, err := New(Options{DB: db, Sweep: time.Hour, Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			held, release := make(chan struct{}), make(chan struct{})
			go func() {
				_ = db.Tx(context.Background(), e.org, func(context.Context, *store.OrgTx) error {
					close(held)
					<-release
					return nil
				})
			}()
			<-held
			if err := r.sweep(itestCtx(t), e.w); err != nil {
				t.Fatal(err)
			}
			close(release)
			if err := r.sweep(itestCtx(t), e.w); err != nil {
				t.Fatal(err)
			}
			if q := r.queued(); len(q) != 1 {
				t.Errorf("the pass after a cut organisation list queued %d, want 1 (retried before the 1 h interval)", len(q))
			}
		})
	}
}

// Code review r2 #4: two onsets whose microsecond order swaps within one millisecond give the same
// analysis, the same origin (the entity key breaks the tie) and an unchanged run.
func TestStage1OnsetMillisecondSwap(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{graph: chain("e1", "e2")})
			a, b := e.rule(t, "a"), e.rule(t, "b")
			early, late := T0.Add(100*time.Microsecond), T0.Add(700*time.Microsecond)
			e.fire(t, a, "e1", late)
			e.fire(t, b, "e2", early)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			in1, c1, _, err := e.r.Analyse(itestCtx(t), e.org, i1)
			if err != nil {
				t.Fatal(err)
			}
			e.clock.Set(at(2))
			if out := e.run(t, i1); out != Written {
				t.Fatalf("first run %s", out)
			}
			if got := e.results(t); got != u0+":e1:e1+e2" {
				t.Errorf("results %q, want e1 (the key breaks the millisecond tie) at %s", got, u0)
			}
			e.settle(t, at(3))
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_instances SET active_at = $2 WHERE rule_id = $1", a, early)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_instances SET active_at = $2 WHERE rule_id = $1", b, late)
			in2, c2, _, err := e.r.Analyse(itestCtx(t), e.org, i1)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(c1, c2) || string(in1.Hash()) != string(in2.Hash()) {
				t.Errorf("the swap changed the analysis:\n%+v\n%+v", c1, c2)
			}
			if out := e.run(t, i1); out != Unchanged {
				t.Errorf("after the swap %s, want unchanged", out)
			}
		})
	}
}
