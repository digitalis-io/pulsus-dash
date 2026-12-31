package gateway

import (
	"context"

	"net/http"

	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

const (
	splitTraces   = 200
	splitIDs      = 50
	splitTogether = 60
	splitRounds   = 2
	splitItems    = 20
	splitsAge     = 10 * time.Minute
	splitsKept    = 64

	splitSeen = 0.5

	splitSeenMost = 1_000
)

func (a *analysisRoutes) serveSplits(w http.ResponseWriter, r *http.Request) {}

func (a *analysisRoutes) splitsOf(ctx context.Context, t *turns, q tracesAsked) (out api.TraceSplitsResponse, all bool, err error) {
	return
}

type unreadSplits struct{ traces, wholes, attributes int }

func (u unreadSplits) all() (r0 bool) { return }

func (u unreadSplits) say(s *leftOut) {}

func (a *analysisRoutes) splitCandidates(ctx context.Context, t *turns, q tracesAsked, found []pulsusdb.TraceSummary) (rounds [][]traceplan.Attribute, unread unreadSplits, err error) {
	return
}

type attributeCount struct {
	steps int
	of    map[traceplan.Attribute]*attributeSeen
}

type attributeSeen struct {
	steps  int
	values map[string]struct{}
}

func (c *attributeCount) add(t *pulsusdb.Trace) {}

func (c *attributeCount) forget() {}

func (c *attributeCount) worth() (r0 []traceplan.Attribute) { return }
