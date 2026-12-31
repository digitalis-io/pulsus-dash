package gateway

import (
	"context"

	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

const (
	sampleSide    = 200
	sampleTimes   = 4
	compareIDs    = 100
	compareKeys   = 12
	compareRows   = 12
	compareValues = 10

	tooLittle = 0.05

	compareHeld = 512 << 10
)

type traceCompareRequest struct {
	traceListCommon
	Selection *struct {
		From  *int64 `json:"from"`
		To    *int64 `json:"to"`
		MinNs *int64 `json:"min_ns"`
		MaxNs *int64 `json:"max_ns"`
	} `json:"selection"`
	Of *string `json:"of"`
}

type selection struct {
	from, to, min, max int64
	requests           bool
}

func (s selection) field() (r0 string) { return }

func (s selection) inside() (r0 string) { return }

func (s selection) outside() (r0 string) { return }

func (s selection) key() (r0 string) { return }

func (a *analysisRoutes) serveTraceCompare(w http.ResponseWriter, r *http.Request) {}

func (a *analysisRoutes) compareTraces(ctx context.Context, t *turns, q tracesAsked, sel selection) (r0 api.TraceCompareResponse, r1 error) {
	return
}

const (
	selected = 0
	others   = 1
)

func sideOf(n *pulsusdb.TraceNumber) (side int, total, ok bool) { return }

func totalsOf(ns []pulsusdb.TraceNumber) (out [2]int64) { return }

type candidates struct {
	keys []traceplan.Attribute
	same int
	left int
}

func pickCandidates(ns []pulsusdb.TraceNumber, all [2]int64) (r0 candidates) { return }

type sampledRequest struct {
	id         string
	side       int
	atMs       int64
	durationNs int64
}

func (a *analysisRoutes) sampleRequests(ctx context.Context, t *turns, q tracesAsked, sel selection) (r0 []sampledRequest, r1 error) {
	return
}

type requestCount struct {
	keys   []traceplan.Attribute
	sample []sampledRequest
	sides  [2]int
	each   []map[pulsusdb.TraceValue]*requestSet
}

type requestSet [(2*sampleSide + 7) / 8]byte

func (s *requestSet) add(i int) {}

func (s *requestSet) has(i int) (r0 bool) { return }

func (s *requestSet) len() (n int) { return }

func (a *analysisRoutes) countRequests(ctx context.Context, t *turns, q tracesAsked, sample []sampledRequest, keys []traceplan.Attribute, s *leftOut) (r0 *requestCount, r1 error) {
	return
}

func (c *requestCount) only(sample []sampledRequest, answered []bool) {}

func (c *requestCount) rows() (rows []api.TraceCompareRow, same, differ int) { return }
