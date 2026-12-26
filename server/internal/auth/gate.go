package auth

import (
	"context"
	"errors"
	"sync/atomic"
	"time"
)

// ErrBusy: too many passwords are being checked; try again in RetryBusy.
var ErrBusy = errors.New("auth: too many passwords are being checked")

// RetryBusy is how long a caller refused with ErrBusy should wait.
const RetryBusy = 3 * time.Second

const (
	gateWaiting = 32
	gateKnown   = 4 // of these, the places that only known devices get
	gateWait    = 3 * time.Second
)

// gate bounds the memory of the password hashes: at most two run at once in the process (64 MiB), one of them
// only for known devices, so strangers can't keep out who has signed in on the browser before. At most 32
// wait, for 3 s, 4 of them only for known devices. Every argon2 run of the process goes through it.
type gate struct {
	open, known chan struct{}
	waiting     atomic.Int64
	runs        atomic.Int64
	wait        time.Duration
}

func newGate() *gate {
	return &gate{open: make(chan struct{}, 1), known: make(chan struct{}, 1), wait: gateWait}
}

// do runs f in a slot, or returns ErrBusy (or ctx's error) without running it.
func (g *gate) do(ctx context.Context, knownDevice bool, f func()) error {
	release, err := g.enter(ctx, knownDevice)
	if err != nil {
		return err
	}
	defer release()
	g.runs.Add(1)
	f()
	return nil
}

func (g *gate) enter(ctx context.Context, knownDevice bool) (func(), error) {
	var known chan struct{} // nil never receives
	if knownDevice {
		known = g.known
	}
	fromOpen, fromKnown := func() { <-g.open }, func() { <-g.known }
	select {
	case g.open <- struct{}{}:
		return fromOpen, nil
	default:
	}
	select {
	case known <- struct{}{}:
		return fromKnown, nil
	default:
	}
	defer g.waiting.Add(-1)
	most := int64(gateWaiting)
	if !knownDevice {
		most -= gateKnown
	}
	if g.waiting.Add(1) > most {
		return nil, ErrBusy
	}
	t := time.NewTimer(g.wait)
	defer t.Stop()
	select {
	case g.open <- struct{}{}:
		return fromOpen, nil
	case known <- struct{}{}:
		return fromKnown, nil
	case <-t.C:
		return nil, ErrBusy
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
