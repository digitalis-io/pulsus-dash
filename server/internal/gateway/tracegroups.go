package gateway

import (
	"context"

	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

const (
	groupRows   = 500
	groupPoints = 48
)

type groupsRequest struct {
	traceListCommon
	By     []attributeIn `json:"by"`
	Usual  bool          `json:"usual"`
	Points *int          `json:"points"`
}

type groupsAsked struct {
	by     []traceplan.Attribute
	usual  bool
	points int
}

func (a *analysisRoutes) serveGroups(w http.ResponseWriter, r *http.Request) {}

type groupKey [3]pulsusdb.TraceValue

type groupNumbers struct {
	count, failed int64
	p50, p95      *int64
}

type groupsRead struct {
	counts, quantiles []pulsusdb.TraceNumber
	comps             [2]pulsusdb.Completeness
}

var statusAttribute = traceplan.Attribute{Key: "status"}

func (a *analysisRoutes) readGroups(q tracesAsked, by []traceplan.Attribute, from, to int64, into *groupsRead) (r0 []func(context.Context) error) {
	return
}

func (a *analysisRoutes) groupsOf(ctx context.Context, t *turns, q tracesAsked, g groupsAsked) (out api.TraceGroupsResponse, err error) {
	return
}

func (k groupKey) compare(o groupKey) (r0 int) { return }

func (a *analysisRoutes) groupLines(ctx context.Context, q tracesAsked, g groupsAsked) (lines []*pulsusdb.TraceSeries, points int, err error) {
	return
}

type groupNames struct {
	by   []traceplan.Attribute
	nils [3]bool
}

func namesOf(by []traceplan.Attribute, reads ...[]pulsusdb.TraceNumber) (r0 *groupNames) { return }

var saidNone = pulsusdb.TraceValue{Type: "string", Value: "nil"}

func (n *groupNames) unsure() (r0 bool) { return }

func (n *groupNames) keyOf(labels []pulsusdb.TraceLabel) (k groupKey, err error) { return }

func (n *groupNames) groups(r groupsRead) (r0 map[groupKey]*groupNumbers, r1 error) { return }

func seriesLabel(s *pulsusdb.TraceSeries) (r0 []pulsusdb.TraceLabel) { return }
