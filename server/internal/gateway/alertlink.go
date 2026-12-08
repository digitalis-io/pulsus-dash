package gateway

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pushlink"
)

// The push's compact Alert Lens link (#630 §3.3, §4.1): GET /a/{uid}/{fp}/{win} answers a
// relative 302 to the rule's Alert Lens with the link's fixed window. Hand-written, described in
// api/openapi.yaml (openAlertLink, alert.rule.read) and excluded from the generated server. It
// reads only the rule (readRule): never an episode, notification state or delivery row, so a
// link outlives the notification state's cleanup. Neither route falls through to the client
// document, and only a 302 carries a Location.

// alertLinkRoute is the link's route; any other path under /a/ is linkNotFound.
const alertLinkRoute = "/a/{uid}/{fp}/{win}"

// openLink is §4.1: the path's check (no I/O), the service, the rule read in the caller's
// organisation through the read filter, then the redirect.
func (a *ruleRoutes) openLink(w http.ResponseWriter, r *http.Request) {
	l, ok := pushlink.Parse(chi.URLParam(r, "uid"), chi.URLParam(r, "fp"), chi.URLParam(r, "win"))
	if !ok {
		linkNotFound(w, r)
		return
	}
	if !a.available(w) {
		return
	}
	rule, err := a.readRule(r.Context(), l.RuleUID)
	if err != nil {
		a.fail(r.Context(), w, "open link", err, nil)
		return
	}
	l.RuleUID = rule.UID
	h := w.Header()
	h.Del("Content-Type")
	h.Set("Location", l.Location())
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(http.StatusFound)
}

// linkNotFound is a link that names no rule: the unknown rule's 404.
func linkNotFound(w http.ResponseWriter, _ *http.Request) {
	WriteError(w, http.StatusNotFound, api.NotFound, msgNoRule)
}
