package dispatch

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// mapView is an ownership view: entity → contact point uid, the team "team-" + uid.
type mapView map[string]string

func (m mapView) Receiver(entity string) (string, string, bool) {
	uid, ok := m[entity]
	if !ok {
		return "", "", false
	}
	return "team-" + uid, uid, true
}

// fakeOwners is a mutable Owners per organisation: an error, a delay (cut by the context), or a
// gate (View ignores its context until the gate is released). It counts calls and the calls in
// flight per organisation.
type fakeOwners struct {
	mu        sync.Mutex
	owners    map[core.OrgID]map[string]string
	err       error
	delay     time.Duration
	gate      chan struct{}
	calls     int
	active    map[core.OrgID]int
	maxActive int
}

func newFakeOwners() *fakeOwners {
	return &fakeOwners{owners: map[core.OrgID]map[string]string{}, active: map[core.OrgID]int{}}
}

// set makes uid the owner of entity in org ("" removes the owner).
func (f *fakeOwners) set(org core.OrgID, entity, uid string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.owners[org] == nil {
		f.owners[org] = map[string]string{}
	}
	if uid == "" {
		delete(f.owners[org], entity)
		return
	}
	f.owners[org][entity] = uid
}

func (f *fakeOwners) setErr(err error) { f.mu.Lock(); f.err = err; f.mu.Unlock() }

func (f *fakeOwners) setDelay(d time.Duration) { f.mu.Lock(); f.delay = d; f.mu.Unlock() }

// hold puts the fake in gate mode and returns the release.
func (f *fakeOwners) hold() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	g := make(chan struct{})
	f.gate = g
	var once sync.Once
	return func() {
		once.Do(func() {
			f.mu.Lock()
			f.gate = nil
			f.mu.Unlock()
			close(g)
		})
	}
}

func (f *fakeOwners) callCount() int { f.mu.Lock(); defer f.mu.Unlock(); return f.calls }

func (f *fakeOwners) View(ctx context.Context, org core.OrgID) (OwnerView, error) {
	f.mu.Lock()
	f.calls++
	f.active[org]++
	f.maxActive = max(f.maxActive, f.active[org])
	gate, delay, err := f.gate, f.delay, f.err
	f.mu.Unlock()
	defer func() { f.mu.Lock(); f.active[org]--; f.mu.Unlock() }()
	switch {
	case gate != nil:
		<-gate // ignores ctx
	case delay > 0:
		t := time.NewTimer(delay)
		defer t.Stop()
		select {
		case <-t.C:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	v := mapView{}
	for k, uid := range f.owners[org] {
		v[k] = uid
	}
	return v, nil
}

// TestResolveOwner (#703 §3.3): the first entity of the chain with an owner, "" skipped; none, or
// no view, is not ok.
func TestResolveOwner(t *testing.T) {
	v := mapView{"e1": "cp-a", "e2": "cp-b"}
	for _, tc := range []struct {
		name     string
		v        OwnerView
		entities []string
		uid, ent string
		ok       bool
	}{
		{"origin owned", v, []string{"e1", "e2"}, "cp-a", "e1", true},
		{"origin unowned, alert entity owned", v, []string{"e9", "e2"}, "cp-b", "e2", true},
		{"empty skipped", v, []string{"", "e2"}, "cp-b", "e2", true},
		{"none owned", v, []string{"e8", "e9"}, "", "", false},
		{"no entities", v, nil, "", "", false},
		{"no view", nil, []string{"e1"}, "", "", false},
	} {
		uid, team, ent, ok := resolveOwner(tc.v, tc.entities)
		if uid != tc.uid || ent != tc.ent || ok != tc.ok || (ok && team != "team-"+uid) {
			t.Errorf("%s: %q %q %q %v, want %q %q %v", tc.name, uid, team, ent, ok, tc.uid, tc.ent, tc.ok)
		}
	}
}

// TestAlertEntityOf (#703 §3.3): the entity_id of the earliest (start, key) episode active at w
// that carries one, else of the earliest of all that carries one; "" when none does.
func TestAlertEntityOf(t *testing.T) {
	w := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	ep := func(k byte, start time.Duration, end *time.Duration, entity string) Episode {
		e := Episode{Member: Member{State: "firing", Start: w.Add(start)}, Labels: map[string]string{}}
		e.Key[0] = k
		if end != nil {
			at := w.Add(*end)
			e.End = &at
		}
		if entity != "" {
			e.Labels["entity_id"] = entity
		}
		return e
	}
	d := func(x time.Duration) *time.Duration { return &x }
	for _, tc := range []struct {
		name string
		eps  []Episode
		want string
	}{
		{"earliest active", []Episode{ep(1, -time.Minute, nil, "e1"), ep(2, -2*time.Minute, nil, "e2")}, "e2"},
		{"equal starts by key", []Episode{ep(2, -time.Minute, nil, "e2"), ep(1, -time.Minute, nil, "e1")}, "e1"},
		{"an ended earlier one is not active", []Episode{ep(1, -3*time.Minute, d(-2*time.Minute), "e9"), ep(2, -time.Minute, nil, "e1")}, "e1"},
		{"none active: the earliest of all", []Episode{ep(1, -time.Minute, d(-time.Second), "e1"), ep(2, -3*time.Minute, d(-2*time.Minute), "e3")}, "e3"},
		{"a later start is not active", []Episode{ep(1, time.Minute, nil, "e5"), ep(2, -time.Minute, nil, "e6")}, "e6"},
		{"the earliest active has none", []Episode{ep(1, -2*time.Minute, nil, ""), ep(2, -time.Minute, nil, "e4")}, "e4"},
		{"none has one", []Episode{ep(1, -time.Minute, nil, "")}, ""},
		{"no episodes", nil, ""},
	} {
		if got := alertEntityOf(tc.eps, w); got != tc.want {
			t.Errorf("%s: %q, want %q", tc.name, got, tc.want)
		}
	}
}

// TestOwnerCallerBounds (#703 §3.3): an error and a timeout (within 300 ms) are unavailable views,
// counted by reason; while a call ignoring its context is held, the next pass is busy and calls
// nothing; once it returns, its late view is discarded, the slot is free and the next pass calls
// again; at most one call per organisation is in flight, and another organisation is not blocked.
func TestOwnerCallerBounds(t *testing.T) {
	reg := prometheus.NewRegistry()
	m, err := newMetrics(reg)
	if err != nil {
		t.Fatal(err)
	}
	unavailable := func(reason string) float64 { return testutil.ToFloat64(m.ownerUnavailable.WithLabelValues(reason)) }
	org, orgB := core.OrgID{1}, core.OrgID{2}
	f := newFakeOwners()
	f.set(org, "e1", "cp-a")
	c := newOwnerCaller(f, m, OwnerTimeout)
	ctx := context.Background()
	if v, ok := c.view(ctx, org); !ok || v == nil {
		t.Fatalf("view = %v %v, want the view", v, ok)
	} else if _, uid, _ := v.Receiver("e1"); uid != "cp-a" {
		t.Errorf("Receiver(e1) = %q, want cp-a", uid)
	}
	f.setErr(errors.New("ownership unavailable"))
	if _, ok := c.view(ctx, org); ok || unavailable("error") != 1 {
		t.Errorf("error: ok %v, error count %v", ok, unavailable("error"))
	}
	f.setErr(nil)
	f.setDelay(2 * time.Second)
	start := time.Now()
	if _, ok := c.view(ctx, org); ok || unavailable("timeout") != 1 {
		t.Errorf("delay: ok %v, timeout count %v", ok, unavailable("timeout"))
	}
	if took := time.Since(start); took > 300*time.Millisecond {
		t.Errorf("a slow view took %v, want ≤ 300 ms", took)
	}
	waitIdle := func() {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for c.inFlight(org) {
			if time.Now().After(deadline) {
				t.Fatal("the call did not return")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	waitIdle()
	f.setDelay(0)
	release := f.hold()
	defer release()
	if _, ok := c.view(ctx, org); ok || unavailable("timeout") != 2 {
		t.Errorf("gate: ok %v, timeout count %v", ok, unavailable("timeout"))
	}
	calls := f.callCount()
	start = time.Now()
	if _, ok := c.view(ctx, org); ok || unavailable("busy") != 1 || f.callCount() != calls {
		t.Errorf("held: ok %v, busy %v, calls %d → %d; want busy with no call", ok, unavailable("busy"), calls, f.callCount())
	}
	if took := time.Since(start); took > 50*time.Millisecond {
		t.Errorf("a busy pass waited %v", took)
	}
	// Another organisation is not blocked by the held call (its own call also ignores the gate's
	// release order: it is held too, and times out).
	if _, ok := c.view(ctx, orgB); ok || f.callCount() != calls+1 {
		t.Errorf("another organisation: ok %v, calls %d, want a call of its own", ok, f.callCount())
	}
	f.set(org, "e1", "cp-b")
	release()
	waitIdle()
	v, ok := c.view(ctx, org)
	if !ok || f.callCount() != calls+2 {
		t.Fatalf("after the release: ok %v, calls %d, want a new call", ok, f.callCount())
	}
	if _, uid, _ := v.Receiver("e1"); uid != "cp-b" {
		t.Errorf("after the release Receiver(e1) = %q, want cp-b (the late view is not used)", uid)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.maxActive > 1 {
		t.Errorf("%d calls in flight for one organisation, want at most 1", f.maxActive)
	}
}
