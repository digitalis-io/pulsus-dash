package gateway

import (
	"errors"
	"io"
	"net/http"

	"github.com/go-chi/chi/v5"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The link routes of a rule (#579 §3.6, T16 §5.3): pin, drift and re-sync, hand-written like the
// other rule routes and excluded from the generated server.

// ruleLinkPath is the path's (uid, board, panel), or false (after the detach route's 404 "alert rule
// link not found") when one is off the uid pattern.
func ruleLinkPath(w http.ResponseWriter, r *http.Request) (string, string, string, bool) {
	uid, board, panel := chi.URLParam(r, "uid"), chi.URLParam(r, "board"), chi.URLParam(r, "panel")
	if !uidPattern.MatchString(uid) || !uidPattern.MatchString(board) || !uidPattern.MatchString(panel) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoRuleLink)
		return "", "", "", false
	}
	return uid, board, panel, true
}

// linkBody reads a link route's request body under the server's body limit: false after 413
// (over the limit) or 400 (a read that failed).
func linkBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	body, err := io.ReadAll(r.Body)
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		WriteError(w, http.StatusRequestEntityTooLarge, api.Invalid, "request body too large")
		return nil, false
	case err != nil:
		WriteError(w, http.StatusBadRequest, api.Invalid, "bad request")
		return nil, false
	}
	return body, true
}

// writeSave answers a link write's save: 200 with the rule's ETag.
func writeSave(w http.ResponseWriter, res core.RuleSaveResult) {
	w.Header().Set("ETag", etag(res.Rule.ETag))
	writeJSON(w, http.StatusOK, ruleSaveResultJSON{Rule: toRuleJSON(res.Rule), Changed: res.Changed})
}

// pin serves POST …/rules/{uid}/links (pinAlertRuleLink): If-Match is required; the AlertRulePin
// body is checked by rulespec.ParsePin before any call, and every field error of the pin, the
// gateway's or the service's, is 400 "invalid pin".
func (a *ruleRoutes) pin(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := ruleUID(w, r)
	if !ok {
		return
	}
	ifMatch, ok := ruleIfMatch(w, r)
	if !ok {
		return
	}
	body, ok := linkBody(w, r)
	if !ok {
		return
	}
	p, err := rulespec.ParsePin(body)
	var ve *rulespec.ValidationError
	if errors.As(err, &ve) {
		writeRuleFields(w, msgInvalidPin, ve.Fields)
		return
	}
	if err != nil {
		a.fail(r.Context(), w, "pin", err, nil)
		return
	}
	res, err := a.d.AlertRules.PinLink(r.Context(), ruleRC(r.Context()), uid, ifMatch,
		core.RulePin{Board: p.Board, Panel: p.Panel, Refs: p.Refs, NewPanel: p.NewPanel})
	if errors.As(err, &ve) {
		writeRuleFields(w, msgInvalidPin, ve.Fields)
		return
	}
	if err != nil {
		a.fail(r.Context(), w, "pin", err, nil)
		return
	}
	writeSave(w, res)
}

// linkDrift serves GET …/rules/{uid}/links/{board}/{panel}/drift (getAlertRuleLinkDrift): the
// link against the board head, with the rule's ETag. An unknown or unreadable rule and a link not
// on its head are one 404.
func (a *ruleRoutes) linkDrift(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, board, panel, ok := ruleLinkPath(w, r)
	if !ok {
		return
	}
	d, err := a.d.AlertRules.LinkDrift(r.Context(), ruleRC(r.Context()), uid, board, panel)
	if errors.Is(err, core.ErrNotFound) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoRuleLink)
		return
	}
	if err != nil {
		a.fail(r.Context(), w, "drift", err, nil)
		return
	}
	out := linkDriftJSON{Link: toLinkStatusJSON(d.Status), BoardVersion: d.BoardVersion,
		Source: linkSourceJSON{BoardVersion: d.SourceVersion, QueryHash: d.SourceHash}, RuleHash: d.RuleHash, PanelHash: d.PanelHash,
		Refs: make([]linkDriftRefJSON, 0, len(d.Refs))}
	for _, v := range d.BoardVars {
		out.BoardVars = append(out.BoardVars, linkBoardVarJSON(v))
	}
	side := func(q *core.LinkQuery) *linkQueryJSON {
		if q == nil {
			return nil
		}
		return &linkQueryJSON{Lang: q.Lang, Text: q.Text, DataInterval: q.DataInterval, ScrapeMs: q.ScrapeMs}
	}
	for _, ref := range d.Refs {
		out.Refs = append(out.Refs, linkDriftRefJSON{Ref: ref.Ref, Rule: side(ref.Rule), Panel: side(ref.Panel), Same: ref.Same})
	}
	w.Header().Set("ETag", etag(d.ETag))
	writeJSON(w, http.StatusOK, out)
}

// resync serves POST …/rules/{uid}/links/{board}/{panel}/resync (resyncAlertRuleLink): If-Match is
// required; the optional AlertRuleResync body is checked by rulespec.ParseResync before any call
// (400 "invalid re-sync"; none or no expect is the unconditional re-sync, #674 §3.1). An unknown or
// unreadable rule and a link not on its head are one 404; an unlinked link is 409 conflict (hint
// reason unlinked), and a drifted one whose board moved from expect 409 (hint reason panelChanged).
func (a *ruleRoutes) resync(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, board, panel, ok := ruleLinkPath(w, r)
	if !ok {
		return
	}
	ifMatch, ok := ruleIfMatch(w, r)
	if !ok {
		return
	}
	body, ok := linkBody(w, r)
	if !ok {
		return
	}
	exp, err := rulespec.ParseResync(body)
	var ve *rulespec.ValidationError
	if errors.As(err, &ve) {
		writeRuleFields(w, msgInvalidResync, ve.Fields)
		return
	}
	if err != nil {
		a.fail(r.Context(), w, "resync", err, nil)
		return
	}
	var expect *core.ResyncExpect
	if exp != nil {
		expect = &core.ResyncExpect{BoardVersion: exp.BoardVersion, PanelHash: exp.PanelHash}
	}
	res, err := a.d.AlertRules.ResyncLink(r.Context(), ruleRC(r.Context()), uid, board, panel, ifMatch, expect)
	if errors.Is(err, core.ErrNotFound) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoRuleLink)
		return
	}
	if err != nil {
		a.fail(r.Context(), w, "resync", err, nil)
		return
	}
	writeSave(w, res)
}
