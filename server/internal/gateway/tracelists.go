package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

const (
	wholeTraces = 10
	wholeWait   = 3 * time.Second

	wholeSteps = 5_000

	aroundTraces = time.Hour
	dayMs        = int64(24 * time.Hour / time.Millisecond)
)

var errLargeTrace = errors.New("the trace is too large for a list")

var errTooLongAsked = errors.New("the query to send is too long")

type traceListCommon struct {
	Query     *string              `json:"query"`
	From      *int64               `json:"from"`
	To        *int64               `json:"to"`
	Vars      vars.Map             `json:"vars"`
	Filters   []labelfilter.Filter `json:"filters"`
	TimeoutMs *int64               `json:"timeout_ms"`
}

func (c *traceListCommon) rawQuery() (r0 *string) { return }

type listWindow struct {
	from, to int64
	within   time.Duration
}

func (w listWindow) startNs() (r0 int64) { return }
func (w listWindow) endNs() (r0 int64)   { return }

func (w listWindow) key() (r0 string) { return }

func (a *analysisRoutes) window(from, to, timeoutMs *int64) (r0 listWindow, r1 *reqError) { return }

type tracesAsked struct {
	listWindow
	rc      *core.RequestCtx
	planned traceplan.Planned
	steps   traceplan.Steps
}

func (a *analysisRoutes) readTraces(w http.ResponseWriter, r *http.Request, dst any, c *traceListCommon, check func(listWindow) *reqError) (r0 tracesAsked, r1 bool) {
	return
}

func (a *analysisRoutes) runWithin(ctx context.Context, within time.Duration, key string, work func(context.Context) (any, error)) (r0 any, r1 error) {
	return
}

func (a *analysisRoutes) failTraces(w http.ResponseWriter, r *http.Request, err error) {}

func (a *analysisRoutes) all(ctx context.Context, t *turns, reads ...func(context.Context) error) (r0 error) {
	return
}

func (a *analysisRoutes) one(ctx context.Context, t *turns, read func(context.Context) error) (r0 error) {
	return
}

func (a *analysisRoutes) some(ctx context.Context, t *turns, n int, read func(ctx context.Context, i int) error) (failed []error, err error) {
	return
}

func counting(failed []error) (n int, first error) { return }

func (q tracesAsked) inPlan(err error, asked traceplan.Asked) (r0 error) { return }

func (a *analysisRoutes) numbers(ctx context.Context, q tracesAsked, asked traceplan.Asked, from, to int64) (r0 []pulsusdb.TraceNumber, r1 pulsusdb.Completeness, r2 error) {
	return
}

func (a *analysisRoutes) search(ctx context.Context, q tracesAsked, asked traceplan.Asked, from, to int64, limit int) (r0 *pulsusdb.TraceSearchResult, r1 error) {
	return
}

func (w listWindow) around() (startNs, endNs int64) { return }

func (a *analysisRoutes) whole(ctx context.Context, rc *core.RequestCtx, id string, startNs int64) (r0 *pulsusdb.Trace, r1 error) {
	return
}

type attributeIn struct {
	Scope     *string `json:"scope"`
	Key       *string `json:"key"`
	Intrinsic *string `json:"intrinsic"`
}

func (in attributeIn) read(pointer string, ofSteps bool) (r0 traceplan.Attribute, r1 *reqError) {
	return
}

func toAPIAttribute(at traceplan.Attribute) (out api.TraceAttribute) { return }

func toAPIValue(v pulsusdb.TraceValue) (r0 *api.TraceValue) { return }

type leftOut struct{ c pulsusdb.Completeness }

func newLeftOut(cs ...pulsusdb.Completeness) (r0 *leftOut) { return }

func (s *leftOut) missing(text string) {}

func (s *leftOut) info(text string) {}

func counted(n int, one, many string) (r0 string) { return }

func stretchJSON(v pulsusdb.TraceValue, from, to int64) (r0 json.RawMessage) { return }
