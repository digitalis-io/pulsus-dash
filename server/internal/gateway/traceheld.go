package gateway

import (
	"context"
	"encoding/json"

	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

const (
	mostHeldTraces = 50
	mostStretches  = 64
)

type heldRequest struct {
	TraceIDs  []string     `json:"trace_ids"`
	From      *int64       `json:"from"`
	To        *int64       `json:"to"`
	Split     *attributeIn `json:"split"`
	TimeoutMs *int64       `json:"timeout_ms"`
}

type heldSteps struct {
	n     int
	step  func(i int) *tracefacts.Step
	value func(i int) pulsusdb.TraceValue
	name  func(i int) string
}

type heldTrace struct {
	durationNs int64
	errors     int
	about      bool
	open       bool
	strip      []json.RawMessage
	most       *api.TraceHeldMost
	unnamed    bool
}

type valueAndName struct {
	value pulsusdb.TraceValue
	name  string
}

func heldOf(s heldSteps) (r0 heldTrace) { return }

type heldStretch struct {
	value    pulsusdb.TraceValue
	from, to int64
}

func shortened(strip []heldStretch, most int) (r0 []heldStretch) { return }

func heldIn(t *pulsusdb.StepsOf, split traceplan.Attribute) (r0 heldSteps) { return }

func valueOf(s *pulsusdb.StepOf, at traceplan.Attribute, k int) (r0 pulsusdb.TraceValue) { return }

func intrinsicOf(key, name string, kind, status uint8) (r0 pulsusdb.TraceValue) { return }

func partOf(t *pulsusdb.StepsOf) (part, open bool) { return }

func wholeHeld(t *pulsusdb.Trace, split traceplan.Attribute) (r0 heldSteps) { return }

func valuesIn(t *pulsusdb.Trace, at traceplan.Attribute) (r0 []pulsusdb.TraceValue) { return }

func (a *analysisRoutes) serveHeld(w http.ResponseWriter, r *http.Request) {}

func (a *analysisRoutes) held(ctx context.Context, t *turns, rc *core.RequestCtx, win listWindow, ids []string, split traceplan.Attribute) (r0 api.TraceHeldResponse, r1 error) {
	return
}
