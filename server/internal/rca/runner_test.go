package rca

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// nopWriter is a writer that never writes.
type nopWriter struct{ f core.Fence }

func (w nopWriter) Fence() core.Fence { return w.f }

func (w nopWriter) Write(context.Context, core.OrgID, func(context.Context, *store.OrgTx) error) error {
	return nil
}

// §4.1: a job is queued once per (organisation, incident); a full queue drops and counts; EndTerm
// empties the queue.
func TestRunnerQueue(t *testing.T) {
	reg := prometheus.NewRegistry()
	r, err := New(Options{DB: new(store.Db), Queue: 2, Registerer: reg})
	if err != nil {
		t.Fatal(err)
	}
	org := core.OrgID(uuid.New())
	w := nopWriter{f: core.Fence{JobKey: core.JobAlertingLeader, Token: 1}}
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	r.Enqueue(w, org, []uuid.UUID{a, a})
	r.Enqueue(w, org, []uuid.UUID{b, c})
	q := r.queued()
	if len(q) != 2 || q[0].id != a || q[1].id != b {
		t.Fatalf("queue %v, want a then b", q)
	}
	if v := testutil.ToFloat64(r.dropped); v != 1 {
		t.Errorf("dropped %v, want 1 (c)", v)
	}
	r.EndTerm()
	if q := r.queued(); len(q) != 0 {
		t.Errorf("queue after EndTerm %v, want empty", q)
	}
}
