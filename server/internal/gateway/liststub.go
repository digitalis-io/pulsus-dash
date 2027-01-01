package gateway

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

const (
	listSlow    = 10 * time.Second
	listLongest = time.Minute
	listDear    = 2 * time.Second
	listBytes   = 256 << 10
)

type listRules struct{ slow, longest, dear time.Duration }

func (*listRules) lane(uuid.UUID) chan struct{} { return nil }

func (p *promReads) serveNames(w http.ResponseWriter, _ *http.Request) {
	answerJSON(w, api.ListNamesResponse{Items: []api.ListName{}, Listed: api.ListListedSome, MinFind: 1, Missing: []api.ListMissing{}, Completeness: partly(true)})
}

func (p *promReads) serveValuesOf(w http.ResponseWriter, r *http.Request) { p.serveNames(w, r) }

func (p *promReads) listAsking(rc *core.RequestCtx, _ *promplan.Matchers, s stretch) *promAsk {
	m, _ := promplan.ReadMatchers(nil, nil)
	return p.asking(rc, m, s)
}

func (q *promAsk) learn(context.Context, string, error) error { return nil }

func (q *promAsk) pause(string) error { return nil }
