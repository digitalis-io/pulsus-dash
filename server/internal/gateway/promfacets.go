package gateway

import (
	"net/http"
	"time"

	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

const (
	infoAge       = 10 * time.Minute
	previewAge    = time.Minute
	previewPoints = 60
)

type drawn struct {
	series int64
	expr   string
}

type previewGrid struct{ from, to, step int64 }

func drawnOf(string, promplan.MetricTypes, *promplan.Matchers, string) (string, string) {
	return "", ""
}
func previewQuery([]drawn) string { return "" }
func batches([]drawn) [][]drawn   { return nil }
func gridOf(stretch) previewGrid  { return previewGrid{step: 1} }

func (p *promReads) serveFacets(w http.ResponseWriter, _ *http.Request)   { http.Error(w, "{}", 404) }
func (p *promReads) serveJoins(w http.ResponseWriter, _ *http.Request)    { http.Error(w, "{}", 404) }
func (p *promReads) servePreviews(w http.ResponseWriter, _ *http.Request) { http.Error(w, "{}", 404) }
