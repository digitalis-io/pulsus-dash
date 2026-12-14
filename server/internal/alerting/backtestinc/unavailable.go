// Package backtestinc holds the backtest's incident sources (#578 §3.4, T16 §4.5 step 3).
package backtestinc

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Unavailable is the nil default of gateway.Deps.Incidents (production wires incidents.Source,
// #678): it reads nothing and answers that no incident history is available, so the backtest
// shows no recall and no lead time.
type Unavailable struct{}

var _ core.IncidentSource = Unavailable{}

// History implements core.IncidentSource: Available false, always.
func (Unavailable) History(context.Context, *core.RequestCtx, core.IncidentQuery) (core.IncidentHistory, error) {
	return core.IncidentHistory{}, nil
}
