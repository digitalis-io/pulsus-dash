package gateway

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The board overlay read (#526 part A, T16-035): a hand-written GET over Deps.AlertOverlays,
// described in api/openapi.yaml and excluded from the generated server; x-permission board.read,
// asked of Deps.Authz before the read (#530), the rules filtered by alert.rule.read in the service
// (the local principal holds both, D12). The
// weak ETag is computed over the body the service made, after the scope, the rule filter and the
// redaction; If-None-Match answers 304 only when that tag matches. The Explore overlay read (#647
// §3.1) is the same over the rules one of whose refs hashes as the Explore query: x-permission
// alert.rule.read, every match filtered in the service; its tag covers the body after the scope,
// the match, the filter and the redaction.

// overlaysRoute is the board overlay read (#526 §3.1, T16-035).
const overlaysRoute = "/api/dash/v1/alerting/boards/{uid}/overlays"

// exploreOverlaysRoute is the Explore overlay read (#647 §3.1, T16-035).
const exploreOverlaysRoute = "/api/dash/v1/alerting/explore/overlays"

// maxExploreHashes is the most hash values one Explore read takes: one per ref A–D.
const maxExploreHashes = 4

// hashPattern is a query hash (T16-032): sha256 and 64 lower-case hex digits.
var hashPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

const msgBoardNotFound = "board not found"

// overlayRoutes serves the board overlay read.
type overlayRoutes struct{ d Deps }

func (a *overlayRoutes) mount(r chi.Router) {
	r.Get(overlaysRoute, a.overlays)
	r.Get(exploreOverlaysRoute, a.explore)
}

func (a *overlayRoutes) now() time.Time {
	if a.d.Now != nil {
		return a.d.Now()
	}
	return time.Now()
}

// windowFail is the refusal of a window bound.
func windowFail(param string) *reqError {
	return fieldError("/"+param, "overlays.window.invalid", msgInvalidRequest)
}

// overlayBound is a required single ms bound.
func overlayBound(q url.Values, name string) (time.Time, bool) {
	s, has, ok := single(q, name)
	if !has || !ok {
		return time.Time{}, false
	}
	n, valid := epochParam(s)
	if !valid {
		return time.Time{}, false
	}
	return time.UnixMilli(n).UTC(), true
}

// parseOverlayQuery validates the required window: from and to in ms, from < to, to ≤ now + 1 min,
// at most 400 days; otherwise overlays.window.invalid at the offending parameter.
func parseOverlayQuery(q url.Values, now time.Time) (time.Time, time.Time, *reqError) {
	from, ok := overlayBound(q, "from")
	if !ok {
		return time.Time{}, time.Time{}, windowFail("from")
	}
	to, ok := overlayBound(q, "to")
	if !ok {
		return time.Time{}, time.Time{}, windowFail("to")
	}
	switch {
	case !from.Before(to):
		return time.Time{}, time.Time{}, windowFail("from")
	case to.After(now.Add(historyFutureSlack)):
		return time.Time{}, time.Time{}, windowFail("to")
	case to.Sub(from) > maxHistoryWindow:
		return time.Time{}, time.Time{}, windowFail("from")
	}
	return from, to, nil
}

// fail answers a service error of the read named what: 403 scope_denied for an unset scope, 404,
// 503 with the reason (logged as "<what> unavailable"), nothing for a cancelled request.
func (a *overlayRoutes) fail(ctx context.Context, w http.ResponseWriter, err error, what string) {
	var hu *core.HistoryUnavailable
	switch {
	case errors.Is(err, core.ErrScopeDenied):
		WriteErrorBody(w, http.StatusForbidden, api.ErrorBody{Code: api.ScopeDenied, Message: msgScopeDenied, Hint: hint("reason", "scope.restricted")})
	case errors.Is(err, core.ErrNotFound):
		WriteError(w, http.StatusNotFound, api.NotFound, msgBoardNotFound)
	case errors.Is(err, context.Canceled) && ctx.Err() != nil:
		// The client went away: nothing is written (the access log records 499).
	case errors.As(err, &hu):
		a.d.Logger.WarnContext(ctx, what+" unavailable", "reason", hu.Reason, "error", hu.Error(), "request_id", rcFrom(ctx).RequestID)
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable, Hint: hint("reason", hu.Reason)})
	default:
		a.d.Logger.ErrorContext(ctx, what, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable,
			Hint: hint("reason", core.ReasonStoreUnavailable)})
	}
}

func (a *overlayRoutes) overlays(w http.ResponseWriter, r *http.Request) {
	from, to, e := parseOverlayQuery(r.URL.Query(), a.now())
	if e != nil {
		writeReqError(w, e)
		return
	}
	if a.d.AlertOverlays == nil || a.d.Org.IsZero() {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	uid := chi.URLParam(r, "uid")
	if !uidPattern.MatchString(uid) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgBoardNotFound)
		return
	}
	ctx := r.Context()
	// board.read on the board (#530 §3.5): a board the caller cannot read is the unknown board's
	// 404; the service then keeps the readable rules only.
	ok, err := authz.Or(a.d.Authz).BoardAllowed(ctx, ruleRC(ctx), core.PermBoardRead, uid)
	if err != nil {
		a.fail(ctx, w, fmt.Errorf("%w: %w", errAuthz, err), "board overlays")
		return
	}
	if !ok {
		WriteError(w, http.StatusNotFound, api.NotFound, msgBoardNotFound)
		return
	}
	start := time.Now()
	body, err := a.d.AlertOverlays.BoardOverlays(ctx, ruleRC(ctx), uid, from, to)
	if err != nil {
		a.fail(ctx, w, err, "board overlays")
		return
	}
	a.d.Logger.DebugContext(ctx, "board overlays", "board", uid, "bytes", len(body), "duration_ms", time.Since(start).Milliseconds(),
		"request_id", rcFrom(ctx).RequestID)
	writeTagged(w, r, body)
}

// writeTagged answers body with its weak ETag, or 304 when If-None-Match matches that tag.
func writeTagged(w http.ResponseWriter, r *http.Request, body []byte) {
	t := history.NewTagger()
	t.Write(body)
	tag := t.Tag()
	w.Header().Set("ETag", tag)
	if inm := r.Header.Get("If-None-Match"); inm != "" && history.Matches(inm, tag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body) // #nosec G705 -- JSON the service encoded, served as application/json
	_, _ = w.Write([]byte("\n"))
}

// exploreQuery is a valid Explore overlay request (#647 §3.1).
type exploreQuery struct {
	tenant   string
	hashes   []string
	from, to time.Time
}

// parseExploreQuery checks, in order, the tenant (tenant.invalid, as the data routes), the window
// (parseOverlayQuery) and the hashes: one to four, each a query hash, duplicates folded
// (overlays.hash.invalid at /hash).
func parseExploreQuery(q url.Values, now time.Time) (exploreQuery, *reqError) {
	tenant := q.Get("tenant")
	if !tenantPattern.MatchString(tenant) {
		return exploreQuery{}, fieldError("", "tenant.invalid", "tenant is required")
	}
	from, to, e := parseOverlayQuery(q, now)
	if e != nil {
		return exploreQuery{}, e
	}
	raw := q["hash"]
	if len(raw) == 0 || len(raw) > maxExploreHashes {
		return exploreQuery{}, fieldError("/hash", "overlays.hash.invalid", msgInvalidRequest)
	}
	hashes := make([]string, 0, len(raw))
	for _, h := range raw {
		if !hashPattern.MatchString(h) {
			return exploreQuery{}, fieldError("/hash", "overlays.hash.invalid", msgInvalidRequest)
		}
		if !slices.Contains(hashes, h) {
			hashes = append(hashes, h)
		}
	}
	return exploreQuery{tenant: tenant, hashes: hashes, from: from, to: to}, nil
}

// explore is the Explore overlay read (#647 §3.1): the query, then the tenant's binding (404 for an
// unknown tenant), then the service's body, tagged.
func (a *overlayRoutes) explore(w http.ResponseWriter, r *http.Request) {
	q, e := parseExploreQuery(r.URL.Query(), a.now())
	if e != nil {
		writeReqError(w, e)
		return
	}
	if a.d.AlertOverlays == nil || a.d.Org.IsZero() {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	ctx := r.Context()
	if _, e := resolveTenant(ctx, a.d, q.tenant); e != nil {
		writeReqError(w, e)
		return
	}
	start := time.Now()
	body, err := a.d.AlertOverlays.ExploreOverlays(ctx, ruleRC(ctx), q.tenant, q.hashes, q.from, q.to)
	if err != nil {
		a.fail(ctx, w, err, "explore overlays")
		return
	}
	a.d.Logger.DebugContext(ctx, "explore overlays", "tenant", q.tenant, "hashes", len(q.hashes), "bytes", len(body),
		"duration_ms", time.Since(start).Milliseconds(), "request_id", rcFrom(ctx).RequestID)
	writeTagged(w, r, body)
}
