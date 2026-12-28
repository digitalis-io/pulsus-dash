package pulsusdb

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// All tokens together get half of a tenant's places, at least one (#60 §4, review R2-3); boards keep theirs, and alerting's lane
// isn't theirs at all.
func TestTokenLane(t *testing.T) {
	ctx, id := context.Background(), uuid.New()
	busy := func(err error) bool {
		var e *Error
		return errors.As(err, &e) && e.Kind == KindBusy
	}
	token := func() *core.RequestCtx { return &core.RequestCtx{Actor: core.Actor{Token: uuid.New()}} }
	for n, share := range map[int]int{1: 1, 2: 1, 3: 1, 16: 8} {
		l := &tenantLimiter{n: n, alerting: 1}
		var free []func()
		for i := range share {
			f, err := l.acquireFor(ctx, id, token()) // each time another one
			if err != nil {
				t.Fatalf("%d places, token call %d: %v", n, i, err)
			}
			free = append(free, f)
		}
		if _, err := l.acquireFor(ctx, id, token()); !busy(err) {
			t.Errorf("%d places: tokens hold more than %d: %v", n, share, err)
		}
		for i := range n - share {
			if _, err := l.acquireFor(ctx, id, &core.RequestCtx{}); err != nil {
				t.Errorf("%d places: board call %d beside them: %v", n, i, err)
			}
		}
		if _, err := l.acquireFor(ctx, id, &core.RequestCtx{}); !busy(err) {
			t.Errorf("%d places: more calls than places", n)
		}
		if _, err := l.acquireFor(ctx, id, &core.RequestCtx{Priority: core.PriorityAlerting, Actor: core.Actor{Token: uuid.New()}}); err != nil {
			t.Errorf("alerting: %v", err)
		}
		for _, f := range free {
			f()
			f()
		}
		for range share { // both places came back, once
			if _, err := l.acquireFor(ctx, id, token()); err != nil {
				t.Errorf("%d places, after they ended: %v", n, err)
			}
		}
	}
	// Without a shared place the token's is given back.
	l := &tenantLimiter{n: 2, alerting: 1}
	var boards []func()
	for range 2 {
		f, _ := l.acquireFor(ctx, id, &core.RequestCtx{})
		boards = append(boards, f)
	}
	if _, err := l.acquireFor(ctx, id, token()); !busy(err) {
		t.Errorf("beside boards that hold all: %v", err)
	}
	boards[0]()
	if _, err := l.acquireFor(ctx, id, token()); err != nil {
		t.Errorf("once one has ended: %v", err)
	}
}
