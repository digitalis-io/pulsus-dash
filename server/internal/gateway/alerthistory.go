package gateway

import (
	"net/url"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The alert state and history routes (#576 part A, stub).

// parseInstanceQuery validates the instance list's query (stub).
func parseInstanceQuery(_ url.Values) (core.InstanceQuery, *reqError) {
	return core.InstanceQuery{}, nil
}

// historyLimits are a history route's page sizes.
type historyLimits struct{ def, max int }

// parseHistoryQuery validates a history or notification query (stub).
func parseHistoryQuery(_ url.Values, _ time.Time, _ historyLimits, _ bool) (core.HistoryQuery, *reqError) {
	return core.HistoryQuery{}, nil
}

// parseAttemptsQuery validates the attempts query (stub).
func parseAttemptsQuery(_ url.Values) (string, int, *reqError) { return "", 0, nil }
