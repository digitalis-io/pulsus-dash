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
// link outlives the notification state's cleanup. Only a 302 carries a Location. A refusal is the
// JSON envelope, or for a browser the client document with the refusal's status (#795): the app then
// says why the rule cannot be opened. The document is the same whatever was refused.

// alertLinkRoute is the link's route; any other path under /a/ is linkNotFound.
const alertLinkRoute = "/a/{uid}/{fp}/{win}"

// linkRefusals gives a browser's refused GET or HEAD the client document in place of the envelope;
// without the client's assets the envelope stays.
func (a *ruleRoutes) linkRefusals(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Vary", "Accept")
		if doc, ok := (assets{set: a.d.Assets}).document(r); ok {
			w = &refusalWriter{ResponseWriter: w, doc: doc.Identity.Bytes}
		}
		next(w, r)
	}
}

// refusalWriter sends doc in place of the body of an answer of 400 or more.
type refusalWriter struct {
	http.ResponseWriter
	doc     []byte
	refused bool
}

func (w *refusalWriter) WriteHeader(status int) {
	if w.refused {
		return
	}
	if status < http.StatusBadRequest {
		w.ResponseWriter.WriteHeader(status)
		return
	}
	w.refused = true
	setDocumentHeaders(w.Header())
	w.Header().Set("Cache-Control", "no-store")
	w.ResponseWriter.WriteHeader(status)
	_, _ = w.ResponseWriter.Write(w.doc) // #nosec G705 -- the verified index.html, never request data
}

func (w *refusalWriter) Write(b []byte) (int, error) {
	if w.refused {
		return len(b), nil // the envelope that doc replaces
	}
	return w.ResponseWriter.Write(b)
}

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
