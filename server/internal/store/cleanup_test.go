package store

import (
	"context"
	"testing"
	"time"
)

// TestCleanupDeadline (#737 code review r3 #2): a transaction's deferred rollback runs even after
// its context was cancelled, but under its own deadline of at most 2 s, so a stalled rollback never
// holds its caller longer.
func TestCleanupDeadline(t *testing.T) {
	parent, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	ctx, done := cleanupCtx(parent)
	defer done()
	after := time.Now()
	if ctx.Err() != nil {
		t.Fatalf("cleanup context ended with its cancelled parent: %v", ctx.Err())
	}
	dl, ok := ctx.Deadline()
	if !ok {
		t.Fatal("cleanup context has no deadline")
	}
	if !dl.After(start) || dl.After(after.Add(2*time.Second)) {
		t.Errorf("cleanup deadline %v after its start, want within 2 s", dl.Sub(start))
	}
}
