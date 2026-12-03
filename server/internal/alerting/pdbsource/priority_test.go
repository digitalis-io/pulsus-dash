package pdbsource_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/fakeharness"
)

// TestTickSentFirst (issue AC 5, T16-010): with every interactive slot of the binding held by hung
// board queries, a tick on the same client is sent at once; a 17th board query is refused busy.
func TestTickSentFirst(t *testing.T) {
	f, url := fakeharness.Start(t)
	c := pulsusdb.New(pulsusdb.Options{})
	h := panelGateway(url, c, promplan.StaticTypes{})
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	t.Cleanup(func() { cancel(); wg.Wait() })
	board := func() *httptest.ResponseRecorder {
		body := `{"query":"sum(hang_total)","from":1767225600000,"to":1767229200000,"width_px":240}`
		req := httptest.NewRequest(http.MethodPost, "/api/dash/v1/query/promql/range?tenant=demo", strings.NewReader(body)).WithContext(ctx)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	for range 16 {
		wg.Add(1)
		go func() { defer wg.Done(); board() }()
	}
	hung := func() int {
		n := 0
		for _, r := range f.Requests() {
			if r.Path == "/api/v1/query_range" && !r.Completed && !r.Cancelled {
				n++
			}
		}
		return n
	}
	deadline := time.Now().Add(5 * time.Second)
	for hung() < 16 {
		if time.Now().After(deadline) {
			t.Fatalf("%d board queries hung, want 16", hung())
		}
		time.Sleep(5 * time.Millisecond)
	}
	src := pdbsource.New(pdbsource.Options{PulsusDB: c, Types: promplan.StaticTypes{}})
	start := time.Now()
	a, err := src.Eval(ctxWithin(t, 5*time.Second), ruleOf(t, spec("promql", "scalar(vector(1)) / 0"), url), tick)
	if err != nil || len(a.Series) != 1 {
		t.Fatalf("tick: %+v, %v", a, err)
	}
	var sent time.Time
	for _, r := range f.Requests() {
		if r.Path == "/api/v1/query" {
			sent = r.ReceivedAt
		}
	}
	if sent.IsZero() || sent.Sub(start) > 100*time.Millisecond {
		t.Errorf("tick received %v after Eval began, want ≤ 100 ms while 16 board queries hang", sent.Sub(start))
	}
	if n := hung(); n != 16 {
		t.Errorf("%d board queries still hung, want 16", n)
	}
	rec := board()
	var doc struct {
		Error struct {
			Code string         `json:"code"`
			Hint map[string]any `json:"hint"`
		} `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &doc)
	if rec.Code != http.StatusTooManyRequests || doc.Error.Code != "budget_exhausted" || doc.Error.Hint["reason"] != "tenant_concurrency" {
		t.Errorf("17th board query: %d %s, want 429 budget_exhausted (tenant_concurrency)", rec.Code, rec.Body.String())
	}
}
