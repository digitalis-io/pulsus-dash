package leader

import (
	"context"
	"errors"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// TestStaleWriterAfterReacquire: a Writer is bound to its term's fence and context, never to the
// current one (T16-006).
func TestStaleWriterAfterReacquire(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		f.acquire = func(n int) (core.AcquireResult, error) { return won(int64(n)), nil }
		f.renew = func(n int) (bool, error) { return n > 1, nil } // the first renewal finds no row: lost
		fenced := &fakeFenced{}
		var mu sync.Mutex
		writers := map[int64]*Writer{}
		work := func(ctx context.Context, w *Writer) error {
			mu.Lock()
			if writers[w.Fence().Token] == nil {
				writers[w.Fence().Token] = w // kept past the term's end
			}
			mu.Unlock()
			return nil
		}
		c, l := newCandidate(f, &logs{}, work, fenced)
		ctx, cancelRun := context.WithCancel(context.Background())
		defer cancelRun()
		done := make(chan struct{})
		go func() { defer close(done); c.Run(ctx) }()
		time.Sleep(9 * time.Second) // term 1, lost at 5 s, term 2 from 7 s
		mu.Lock()
		w1, w2 := writers[1], writers[2]
		mu.Unlock()
		if w1 == nil || w2 == nil {
			t.Fatalf("writers for terms 1 and 2: %v %v", w1, w2)
		}
		noop := func(context.Context, *store.OrgTx) error { return nil }
		before := len(fenced.calls())
		if err := w1.Write(context.Background(), org, noop); !errors.Is(err, ErrNotLeader) {
			t.Errorf("term 1 writer: %v, want ErrNotLeader", err)
		}
		if n := len(fenced.calls()) - before; n != 0 {
			t.Errorf("term 1 writer made %d FencedTx calls, want 0", n)
		}
		l.Fenced(w1.Fence())
		synctest.Wait()
		if cur, ok := l.Current(); !ok || cur.Token != 2 {
			t.Errorf("after Fenced(term 1): Current() = %+v %v, want term 2 leading", cur, ok)
		}
		if err := w2.Write(context.Background(), org, noop); err != nil {
			t.Errorf("term 2 writer: %v", err)
		}
		if calls := fenced.calls(); len(calls) == 0 || calls[len(calls)-1] != 2 {
			t.Errorf("FencedTx tokens %v, want the last with token 2", calls)
		}
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = c.Shutdown(sctx)
		cancel()
		cancelRun()
		<-done
	})
}
