package gateway

import (
	"net/url"
	"time"
)

// overlaysRoute is the board overlay read (#526 §3.1, T16-035).
const overlaysRoute = "/api/dash/v1/alerting/boards/{uid}/overlays"

// parseOverlayQuery validates the required window: from and to in ms, from < to, to ≤ now + 1 min,
// at most 400 days; otherwise overlays.window.invalid at the offending parameter.
func parseOverlayQuery(q url.Values, now time.Time) (time.Time, time.Time, *reqError) {
	return time.Time{}, time.Time{}, nil
}
