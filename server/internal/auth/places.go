package auth

import (
	"context"
	"sync/atomic"
	"time"
)

const (
	// maxPlaces bounds each kind of question below, whatever the pool's size.
	maxPlaces = 8
	// attemptsWaiting is how many sign-ins may wait for a connection; the next is refused at once.
	attemptsWaiting = 64
	placeWait       = 3 * time.Second
)

// places bounds the connections that people who aren't signed in can hold at once. Boards and the evaluation of
// alert rules take theirs from the same pool, and anyone can send sign-ins and made-up cookies. Sign-ins have
// one set, look-ups of sessions another, a quarter of the pool each: the rest is never theirs.
type places struct {
	c       chan struct{}
	waiting atomic.Int64
	most    int64 // how many may wait; 0 is no bound
}

func newPlaces(pool int32, most int64) *places {
	return &places{c: make(chan struct{}, min(max(pool/4, 1), maxPlaces)), most: most}
}

// do runs f with a place, or returns ErrBusy (or ctx's error) without running it. finishing is for an attempt that
// is already under way: it waits however many wait, since its count has to be settled.
func (p *places) do(ctx context.Context, finishing bool, f func() error) error {
	select {
	case p.c <- struct{}{}:
	default:
		if err := p.queue(ctx, finishing); err != nil {
			return err
		}
	}
	defer func() { <-p.c }()
	return f()
}

func (p *places) queue(ctx context.Context, finishing bool) error {
	defer p.waiting.Add(-1)
	if n := p.waiting.Add(1); p.most > 0 && n > p.most && !finishing {
		return ErrBusy
	}
	t := time.NewTimer(placeWait)
	defer t.Stop()
	select {
	case p.c <- struct{}{}:
		return nil
	case <-t.C:
		return ErrBusy
	case <-ctx.Done():
		return ctx.Err()
	}
}
