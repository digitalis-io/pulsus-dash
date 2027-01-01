package gateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	boardspec "github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// The alert rule routes (plan #524 Part A §3.6): hand-written so that the raw body reaches the
// rule spec's strict passes; described in api/openapi.yaml and excluded from the generated server.
// Organisation-scoped (D12).
const (
	rulesRoute         = "/api/dash/v1/alerting/rules"
	rulesLimitDefault  = 50
	rulesLimitMax      = 200
	msgNoRule          = "alert rule not found"
	msgNoRuleLink      = "alert rule link not found"
	msgForbidden       = "permission denied"
	msgRuleManaged     = "alert rule is managed from its source"
	msgInvalidRule     = "invalid alert rule"
	msgRuleTooNew      = "alert rule saved by a newer server version"
	msgKeyInvalid      = "invalid Idempotency-Key"
	msgKeyReused       = "Idempotency-Key was used with another request"
	msgReplayForbidden = "the request was saved, but its rules cannot be read"
	msgInvalidPin      = "invalid pin"
	msgLinkUnlinked    = "the linked panel is not on the board"
	msgInvalidResync   = "invalid re-sync"
	msgPanelChanged    = "the panel changed since it was compared"
	ruleCursorVersion  = 1
	ruleCursorFixedLen = 9 // version byte + int64 µs
)

// exportMaxBytes is the largest export body (#672 §3.3); a variable so the tests can lower it.
var exportMaxBytes = 16 << 20

// msgExportTooBroad is the export's 422 (#672 §3.3).
const msgExportTooBroad = "the export matches too many rules"

var (
	rulesLimitPattern = regexp.MustCompile(`^[0-9]{1,3}$`)
	versionPattern    = regexp.MustCompile(`^[1-9][0-9]{0,17}$`)
)

// ruleRoutes serves the alert rule routes, the detach route (#530), the pin, drift and re-sync
// routes (#579) and the push link's redirect (#630) over Deps.AlertRules, with the permissions of
// Deps.Authz (#530 §3.5).
type ruleRoutes struct{ d Deps }

func (a *ruleRoutes) mount(r chi.Router) {
	r.Get(rulesRoute, a.list)
	r.Post(rulesRoute, a.create)
	r.Get(ruleOptionsRoute, a.options)
	r.Post(rulesRoute+"/batch", a.createBatch)
	// The static /export is matched before /{uid} (#672; no rule is given the uid export), as is
	// the import (#682).
	r.Get(rulesRoute+"/export", a.export)
	r.Post(importRoute, a.importRules)
	r.Get(rulesRoute+"/{uid}", a.get)
	r.Put(rulesRoute+"/{uid}", a.update)
	r.Delete(rulesRoute+"/{uid}", a.remove)
	r.Get(rulesRoute+"/{uid}/versions", a.versions)
	r.Get(rulesRoute+"/{uid}/versions/{n}", a.version)
	r.Post(rulesRoute+"/{uid}/pause", a.pause(core.PauseOn))
	r.Post(rulesRoute+"/{uid}/resume", a.pause(core.PauseOff))
	r.Delete(rulesRoute+"/{uid}/links/{board}/{panel}", a.detach)
	r.Post(rulesRoute+"/{uid}/links", a.pin)
	r.Get(rulesRoute+"/{uid}/links/{board}/{panel}/drift", a.linkDrift)
	r.Post(rulesRoute+"/{uid}/links/{board}/{panel}/resync", a.resync)
	r.Get(alertLinkRoute, a.linkRefusals(a.openLink))
	r.Handle("/a/*", a.linkRefusals(linkNotFound))
}

// readRule is the rule read of the push link (#630 §3.3): GetRule under the request's context,
// then alert.rule.read on the rule as that read's snapshot saw it (its head's owner team, #530).
// A rule the caller may not read is core.ErrNotFound, the same answer as an unknown rule
// (T16-036).
func (a *ruleRoutes) readRule(ctx context.Context, uid string) (core.AlertRule, error) {
	rule, err := a.d.AlertRules.GetRule(ctx, ruleRC(ctx), uid)
	if err != nil {
		return core.AlertRule{}, err
	}
	if err := readAllowed(ctx, a.d, core.RuleAuthzRef{ID: rule.ID, UID: rule.UID, OwnerTeam: rule.OwnerTeam}); err != nil {
		return core.AlertRule{}, err
	}
	return rule, nil
}

// errAuthz is an authoriser that failed: the request fails closed (503), never allowed.
var errAuthz = errors.New("authoriser failed")

// readAllowed authorises a rule read after it (#530 review r1 #1): ref is the rule as the read
// itself saw it, in the snapshot of the data about to be returned, so a concurrent move to another
// team cannot slip between the check and the read. A rule the caller may not read
// (alert.rule.read, T16-036) is core.ErrNotFound, the unknown rule's answer; an authoriser error
// fails the request (503).
func readAllowed(ctx context.Context, d Deps, ref core.RuleAuthzRef) error {
	ok, err := authz.Or(d.Authz).RuleAllowed(ctx, ruleRC(ctx), core.PermRuleRead, ref)
	if err != nil {
		return fmt.Errorf("%w: %w", errAuthz, err)
	}
	if !ok {
		return core.ErrNotFound
	}
	return nil
}

// readable is the set of rules the caller may read (T11-024): the lists' predicate.
func readable(ctx context.Context, d Deps) (core.RuleSet, error) {
	set, err := authz.Or(d.Authz).ReadableRules(ctx, ruleRC(ctx))
	if err != nil {
		return core.RuleSet{}, fmt.Errorf("%w: %w", errAuthz, err)
	}
	return set, nil
}

// writeForbidden answers a *core.ForbiddenError (T06 §5.2, #530 §3.5): 403 forbidden with hint
// {reason: the permission, request_access: {owner_team} or {board}}, and the pointer as a field
// (rule.links.board.forbidden) when the refusal has one.
func writeForbidden(w http.ResponseWriter, fe *core.ForbiddenError) {
	access := map[string]any{}
	if fe.Board != "" {
		access["board"] = fe.Board
	} else if fe.OwnerTeam != "" {
		access["owner_team"] = fe.OwnerTeam
	}
	body := api.ErrorBody{Code: api.Forbidden, Message: msgForbidden, Hint: hint("reason", string(fe.Permission), "request_access", access)}
	if fe.Pointer != "" {
		body.Fields = &[]api.FieldError{{Pointer: fe.Pointer, MessageKey: "rule.links.board.forbidden"}}
	}
	WriteErrorBody(w, http.StatusForbidden, body)
}

// available writes 503 and returns false without a service or an organisation.
func (a *ruleRoutes) available(w http.ResponseWriter) bool {
	if a.d.AlertRules != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

// ruleRC is the request's core.RequestCtx as requestCtx built it: its principal and the data scope
// Deps.Scope gives that principal (D12: the local principal's full tenant). It is never widened
// here, so a restricted scope reaches the services, which refuse it (T16-023, #576 review r1 #1).
func ruleRC(ctx context.Context) *core.RequestCtx {
	rc := *rcFrom(ctx)
	return &rc
}

// The JSON images of the §3.6 schemas.
type (
	ruleLinkCountJSON struct {
		Count int64 `json:"count"`
	}
	ruleSummaryJSON struct {
		UID       string            `json:"uid"`
		Title     string            `json:"title"`
		Kind      string            `json:"kind"`
		Severity  string            `json:"severity"`
		Version   int64             `json:"version"`
		UpdatedAt time.Time         `json:"updatedAt"`
		UpdatedBy api.Author        `json:"updatedBy"`
		Links     ruleLinkCountJSON `json:"links"`
		Paused    bool              `json:"paused"`
	}
	ruleLinkStatusJSON struct {
		Board      string  `json:"board"`
		Panel      string  `json:"panel"`
		State      string  `json:"state"`
		Drift      string  `json:"drift,omitempty"`
		Reason     string  `json:"reason,omitempty"`
		BoardTitle *string `json:"boardTitle,omitempty"`
	}
	ruleJSON struct {
		ruleSummaryJSON
		ETag          string               `json:"etag"`
		SchemaVersion int64                `json:"schemaVersion"`
		Spec          json.RawMessage      `json:"spec"`
		LinkStatus    []ruleLinkStatusJSON `json:"linkStatus"`
		// Folder is the rule's folder uid and ManagedBy its managing source, "" none (#672).
		Folder    string `json:"folder,omitempty"`
		ManagedBy string `json:"managedBy,omitempty"`

		LastEvalAt     *int64  `json:"lastEvalAt,omitempty"`
		LastEvalStatus *string `json:"lastEvalStatus,omitempty"`
		// DataStopped are the alerts that fired and have no data any more.
		DataStopped *dataStoppedJSON `json:"dataStopped,omitempty"`
		// OpenOutside is what alerts that nobody saw fine have open at a contact point.
		OpenOutside *openOutsideJSON `json:"openOutside,omitempty"`
	}
	dataStoppedJSON struct {
		Count int64 `json:"count"`
		Since int64 `json:"since"`
	}
	openOutsideJSON struct {
		Count int64    `json:"count"`
		Since *int64   `json:"since,omitempty"`
		At    []string `json:"at"`
	}
	ruleFacetsJSON struct {
		Linked     int64 `json:"linked"`
		Standalone int64 `json:"standalone"`
		Unlinked   int64 `json:"unlinked"`
		Drifted    int64 `json:"drifted"`
	}
	ruleAppliedJSON struct {
		Q      *string `json:"q,omitempty"`
		Link   *string `json:"link,omitempty"`
		Board  *string `json:"board,omitempty"`
		Team   *string `json:"team,omitempty"`
		Folder *string `json:"folder,omitempty"`
	}
	// ruleListLinksJSON is AlertRuleListLinks (#529): the stored link rows and their distinct
	// boards, the rows drifted and unlinked, and the reason of the first unlinked row (#579).
	ruleListLinksJSON struct {
		Count    int64  `json:"count"`
		Boards   int64  `json:"boards"`
		Drifted  int64  `json:"drifted"`
		Unlinked int64  `json:"unlinked"`
		Reason   string `json:"reason,omitempty"`
	}
	// ruleCountsJSON is InstanceCounts: the rule's instances per non-normal state.
	ruleCountsJSON struct {
		Pending  int64 `json:"pending"`
		Firing   int64 `json:"firing"`
		Resolved int64 `json:"resolved"`
		NoData   int64 `json:"nodata"`
		Error    int64 `json:"error"`
		Paused   int64 `json:"paused"`
	}
	// ruleListItemJSON is AlertRuleListItem (#576 §4.6): the summary with the rule's state, its
	// counts and its last evaluation. The rule read and the mutations answer ruleJSON (AlertRule).
	ruleListItemJSON struct {
		ruleSummaryJSON
		// Links shadows the summary's count with the list's link summary (#529).
		Links          ruleListLinksJSON `json:"links"`
		OwnerTeam      string            `json:"ownerTeam"`
		State          string            `json:"state"`
		Counts         ruleCountsJSON    `json:"counts"`
		LastEvalAt     *int64            `json:"lastEvalAt,omitempty"`
		LastEvalStatus *string           `json:"lastEvalStatus,omitempty"`
		DataStopped    *dataStoppedJSON  `json:"dataStopped,omitempty"`
		OpenOutside    *openOutsideJSON  `json:"openOutside,omitempty"`
		ManagedBy      string            `json:"managedBy,omitempty"`
		ETag           string            `json:"etag"`
	}
	ruleListJSON struct {
		Items      []ruleListItemJSON `json:"items"`
		NextCursor *string            `json:"nextCursor,omitempty"`
		Facets     ruleFacetsJSON     `json:"facets"`
		Applied    ruleAppliedJSON    `json:"applied"`
	}
	ruleSaveResultJSON struct {
		Rule    ruleJSON `json:"rule"`
		Changed bool     `json:"changed"`
	}
	ruleConflictJSON struct {
		Error     api.ErrorBody   `json:"error"`
		Current   ruleJSON        `json:"current"`
		Submitted json.RawMessage `json:"submitted,omitempty"`
	}
	ruleVersionInfoJSON struct {
		Version   int64      `json:"version"`
		CreatedAt time.Time  `json:"createdAt"`
		Author    api.Author `json:"author"`
		Source    string     `json:"source"`
	}
	ruleVersionJSON struct {
		ruleVersionInfoJSON
		SchemaVersion int64           `json:"schemaVersion"`
		Spec          json.RawMessage `json:"spec"`
	}
	ruleVersionListJSON struct {
		Items []ruleVersionInfoJSON `json:"items"`
	}
	// linkQueryJSON is one side of a ref in AlertRuleLinkDrift (#579).
	linkQueryJSON struct {
		Lang         string `json:"lang"`
		Text         string `json:"text"`
		DataInterval string `json:"dataInterval,omitempty"`
		ScrapeMs     *int64 `json:"scrapeMs,omitempty"`
	}
	linkDriftRefJSON struct {
		Ref   string         `json:"ref"`
		Rule  *linkQueryJSON `json:"rule,omitempty"`
		Panel *linkQueryJSON `json:"panel,omitempty"`
		Same  bool           `json:"same"`
	}
	linkSourceJSON struct {
		BoardVersion int64  `json:"boardVersion"`
		QueryHash    string `json:"queryHash"`
	}
	linkBoardVarJSON struct {
		Name  string  `json:"name"`
		All   *string `json:"all,omitempty"`
		Typed bool    `json:"typed,omitempty"`
	}
	// linkDriftJSON is AlertRuleLinkDrift (#579, T16 §5.3).
	linkDriftJSON struct {
		Link         ruleLinkStatusJSON `json:"link"`
		BoardVersion *int64             `json:"boardVersion,omitempty"`
		Source       linkSourceJSON     `json:"source"`
		RuleHash     string             `json:"ruleHash"`
		PanelHash    *string            `json:"panelHash,omitempty"`
		BoardVars    []linkBoardVarJSON `json:"boardVars,omitempty"`
		Refs         []linkDriftRefJSON `json:"refs"`
	}
)

func toRuleSummaryJSON(s core.RuleSummary) ruleSummaryJSON {
	return ruleSummaryJSON{UID: s.UID, Title: s.Title, Kind: s.Kind, Severity: s.Severity, Version: s.Version,
		UpdatedAt: s.UpdatedAt.UTC(), UpdatedBy: author(s.UpdatedBy), Links: ruleLinkCountJSON{Count: s.Links}, Paused: s.Paused}
}

func toRuleListItemJSON(s core.RuleListItem) ruleListItemJSON {
	c := s.Counts
	return ruleListItemJSON{ruleSummaryJSON: toRuleSummaryJSON(s.RuleSummary), State: s.State, OwnerTeam: s.OwnerTeam,
		Links: ruleListLinksJSON{Count: s.LinkSummary.Count, Boards: s.LinkSummary.Boards, Drifted: s.LinkSummary.Drifted,
			Unlinked: s.LinkSummary.Unlinked, Reason: s.LinkSummary.Reason},
		Counts: ruleCountsJSON{Pending: c[core.StatePending], Firing: c[core.StateFiring], Resolved: c[core.StateResolved],
			NoData: c[core.StateNoData], Error: c[core.StateError], Paused: c[core.StatePaused]},
		LastEvalAt: msPtr(s.LastEvalAt), LastEvalStatus: strPtr(s.LastEvalStatus), DataStopped: toDataStoppedJSON(s.Stopped), OpenOutside: toOpenOutsideJSON(s.Outside), ManagedBy: s.ManagedBy,
		ETag: strconv.FormatInt(s.ETag, 10)}
}

func toLinkStatusJSON(l core.RuleLinkStatus) ruleLinkStatusJSON {
	return ruleLinkStatusJSON{Board: l.Board, Panel: l.Panel, State: string(l.State), Drift: l.Drift, Reason: l.Reason, BoardTitle: l.BoardTitle}
}

func toRuleJSON(r core.AlertRule) ruleJSON {
	links := make([]ruleLinkStatusJSON, 0, len(r.LinkStatus))
	for _, l := range r.LinkStatus {
		links = append(links, toLinkStatusJSON(l))
	}
	return ruleJSON{ruleSummaryJSON: toRuleSummaryJSON(r.RuleSummary), ETag: strconv.FormatInt(r.ETag, 10),
		SchemaVersion: r.SchemaVersion, Spec: json.RawMessage(r.Spec), LinkStatus: links, Folder: r.Folder, ManagedBy: r.ManagedBy,
		LastEvalAt: msPtr(r.LastEvalAt), LastEvalStatus: strPtr(r.LastEvalStatus), DataStopped: toDataStoppedJSON(r.Stopped), OpenOutside: toOpenOutsideJSON(r.Outside)}
}

func toOpenOutsideJSON(o *core.OpenOutside) *openOutsideJSON {
	if o == nil {
		return nil
	}
	return &openOutsideJSON{Count: o.Count, Since: msPtr(o.Since), At: o.At}
}

func toDataStoppedJSON(s *core.DataStopped) *dataStoppedJSON {
	if s == nil {
		return nil
	}
	return &dataStoppedJSON{Count: s.Count, Since: s.Since.UnixMilli()}
}

func toVersionInfoJSON(v core.RuleVersionInfo) ruleVersionInfoJSON {
	return ruleVersionInfoJSON{Version: v.Version, CreatedAt: v.CreatedAt.UTC(), Author: author(v.Author), Source: v.Source}
}

// fail answers a service error (§3.6): 400 for a spec refusal, 403 forbidden (#530; a replay whose
// rule cannot be read, #527) or scope_denied, 404, 409 with the current head (and the submitted
// spec of a save) or managed, 428, 503 for a spec of a newer server and for any store or
// authoriser error (logged unless cancelled).
func (a *ruleRoutes) fail(ctx context.Context, w http.ResponseWriter, op string, err error, submitted json.RawMessage) {
	var ve *rulespec.ValidationError
	var ce *core.RuleConflictError
	var hu *core.HistoryUnavailable
	var fe *core.ForbiddenError
	var ue *core.UIDTakenError
	switch {
	case errors.Is(err, core.ErrUIDBusy):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: err.Error(), Hint: hint("reason", "uid_busy")})
	case errors.As(err, &ue):
		WriteErrorBody(w, http.StatusConflict, uidTaken(ue))
	case errors.As(err, &ve):
		writeRuleFields(w, msgInvalidRule, ve.Fields)
	case errors.Is(err, core.ErrIdempotencyReplayForbidden):
		// A replay whose stored rule the caller cannot read (#527 §3.1): no rule data.
		WriteErrorBody(w, http.StatusForbidden, api.ErrorBody{Code: api.Forbidden, Message: msgReplayForbidden,
			Hint: hint("reason", "idempotency_replay_forbidden")})
	case errors.As(err, &fe):
		writeForbidden(w, fe)
	case errors.Is(err, core.ErrRuleManaged):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: msgRuleManaged, Hint: hint("reason", "managed")})
	case errors.Is(err, core.ErrLinkUnlinked):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: msgLinkUnlinked, Hint: hint("reason", "unlinked")})
	case errors.Is(err, core.ErrLinkPanelChanged):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: msgPanelChanged, Hint: hint("reason", "panelChanged")})
	case errors.Is(err, core.ErrPreconditionRequired):
		WriteError(w, http.StatusPreconditionRequired, api.Invalid, msgIfMatchNeeded)
	case errors.Is(err, core.ErrScopeDenied):
		WriteErrorBody(w, http.StatusForbidden, api.ErrorBody{Code: api.ScopeDenied, Message: msgScopeDenied, Hint: hint("reason", "scope.restricted")})
	case errors.Is(err, core.ErrNotFound):
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoRule)
	case errors.As(err, &hu):
		a.d.Logger.WarnContext(ctx, "alert rules unavailable", "op", op, "reason", hu.Reason, "error", hu.Error(), "request_id", rcFrom(ctx).RequestID)
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable, Hint: hint("reason", hu.Reason)})
	case errors.As(err, &ce):
		writeJSON(w, http.StatusConflict, ruleConflictJSON{Error: api.ErrorBody{Code: api.Conflict, Message: ce.Error()},
			Current: toRuleJSON(ce.Current), Submitted: submitted})
	case errors.Is(err, rulespec.ErrSchemaTooNew):
		a.d.Logger.WarnContext(ctx, "alert rules", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgRuleTooNew)
	case errors.Is(err, boardspec.ErrSchemaTooNew):
		a.d.Logger.WarnContext(ctx, "alert rules", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgTooNew)
	default:
		if !errors.Is(err, context.Canceled) {
			a.d.Logger.ErrorContext(ctx, "alert rules", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	}
}

func writeRuleFields(w http.ResponseWriter, msg string, fields []rulespec.FieldError) {
	out := make([]api.FieldError, 0, len(fields))
	for _, f := range fields {
		out = append(out, api.FieldError{Pointer: f.Pointer, MessageKey: f.MessageKey})
	}
	WriteErrorBody(w, http.StatusBadRequest, api.ErrorBody{Code: api.Invalid, Message: msg, Fields: &out})
}

// ruleUID is the path's uid, or false (after a 404) when no rule can have it.
func ruleUID(w http.ResponseWriter, r *http.Request) (string, bool) {
	uid := chi.URLParam(r, "uid")
	if !uidPattern.MatchString(uid) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoRule)
		return "", false
	}
	return uid, true
}

// ruleIfMatch is the request's single strong If-Match ETag, checked as the contact points check
// it (contactIfMatch): absent → 428; empty, repeated (two header lines or a list), * or malformed
// → 400.
func ruleIfMatch(w http.ResponseWriter, r *http.Request) (int64, bool) { return contactIfMatch(w, r) }

// ruleIdempotencyKey is the create's Idempotency-Key header (#629): "" when absent; false (after
// a 400) when sent more than once or not 1 to 255 visible ASCII characters.
func ruleIdempotencyKey(w http.ResponseWriter, r *http.Request) (core.IdempotencyKey, bool) {
	vs := r.Header.Values("Idempotency-Key")
	if len(vs) == 0 {
		return "", true
	}
	k := core.IdempotencyKey(vs[0])
	if len(vs) > 1 || !k.Valid() {
		WriteErrorBody(w, http.StatusBadRequest, api.ErrorBody{Code: api.Invalid, Message: msgKeyInvalid,
			Hint: hint("reason", "idempotency_key_invalid")})
		return "", false
	}
	return k, true
}

// ruleBody reads an AlertRuleWrite body to its end (413 past the 2 MiB limit of bodyLimit),
// checks it with CheckEnvelope (400 "invalid request" with fields) and returns its spec's bytes.
func ruleBody(w http.ResponseWriter, r *http.Request) (json.RawMessage, bool) {
	env, ok := ruleEnvelope(w, r, rulespec.CheckEnvelope)
	return env.Spec, ok
}

// ruleEnvelopeJSON is an AlertRuleCreate body, or an AlertRuleWrite one, which has no uid.
type ruleEnvelopeJSON struct {
	UID  *string         `json:"uid"`
	Spec json.RawMessage `json:"spec"`
}

// ruleEnvelope is ruleBody for the body whose shape check knows.
func ruleEnvelope(w http.ResponseWriter, r *http.Request, check func([]byte) []rulespec.FieldError) (ruleEnvelopeJSON, bool) {
	var env ruleEnvelopeJSON
	body, ok := readRuleBody(w, r)
	if !ok {
		return env, false
	}
	if fields := check(body); len(fields) > 0 {
		writeRuleFields(w, msgInvalidRequest, fields)
		return env, false
	}
	if err := json.Unmarshal(body, &env); err != nil {
		WriteError(w, http.StatusBadRequest, api.Invalid, msgInvalidRequest)
		return env, false
	}
	return env, true
}

// readRuleBody reads a rule route's body to its end: false (after a 413 past the 2 MiB limit of
// bodyLimit, or a 400) when it cannot.
func readRuleBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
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

// encodeRuleCursor is the unpadded base64url of 0x01 ‖ the head time in µs (int64, big-endian) ‖
// the uid.
func encodeRuleCursor(c core.RuleCursor) string {
	b := make([]byte, ruleCursorFixedLen, ruleCursorFixedLen+len(c.UID))
	b[0] = ruleCursorVersion
	binary.BigEndian.PutUint64(b[1:], uint64(c.At.UnixMicro())) //nolint:gosec // a time's µs, reversed by decodeRuleCursor
	return base64.RawURLEncoding.EncodeToString(append(b, c.UID...))
}

func decodeRuleCursor(s string) (*core.RuleCursor, bool) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(b) <= ruleCursorFixedLen || b[0] != ruleCursorVersion {
		return nil, false
	}
	uid := string(b[ruleCursorFixedLen:])
	if !uidPattern.MatchString(uid) {
		return nil, false
	}
	us := int64(binary.BigEndian.Uint64(b[1:ruleCursorFixedLen])) //nolint:gosec // written by encodeRuleCursor
	return &core.RuleCursor{At: time.UnixMicro(us).UTC(), UID: uid}, true
}

// ruleLimit is a limit parameter: absent → the default, else 1…200.
func ruleLimit(q map[string][]string) (int, bool) {
	s, has, ok := single(q, "limit")
	if !has {
		return rulesLimitDefault, true
	}
	n, err := strconv.Atoi(s)
	if !ok || !rulesLimitPattern.MatchString(s) || err != nil || n < 1 || n > rulesLimitMax {
		return 0, false
	}
	return n, true
}

// listRuleParams validates the filters (ruleFilterParams), then limit and cursor, in that order;
// the first failure is returned, with one field.
func listRuleParams(r *http.Request) (core.RuleFilter, ruleAppliedJSON, *reqError) {
	q := r.URL.Query()
	f, applied, e := ruleFilterParams(q)
	if e != nil {
		return core.RuleFilter{}, ruleAppliedJSON{}, e
	}
	fail := func(name string) (core.RuleFilter, ruleAppliedJSON, *reqError) {
		return core.RuleFilter{}, ruleAppliedJSON{}, fieldError("/"+name, "rules."+name+".invalid", msgInvalidRequest)
	}
	n, ok := ruleLimit(q)
	if !ok {
		return fail("limit")
	}
	f.Limit = n
	if s, has, ok := single(q, "cursor"); has {
		c, valid := decodeRuleCursor(s)
		if !ok || !valid {
			return fail("cursor")
		}
		f.After = c
	}
	return f, applied, nil
}

// ruleFilterParams validates q, link, board, team, folder, kind, severity (#529) and state (#576)
// in that order, the filters of the list and the export (#672); the first failure is returned,
// with one field.
func ruleFilterParams(q map[string][]string) (core.RuleFilter, ruleAppliedJSON, *reqError) {
	var f core.RuleFilter
	var applied ruleAppliedJSON
	fail := func(name string) (core.RuleFilter, ruleAppliedJSON, *reqError) {
		return core.RuleFilter{}, ruleAppliedJSON{}, fieldError("/"+name, "rules."+name+".invalid", msgInvalidRequest)
	}
	if s, has, ok := single(q, "q"); has {
		if !ok || !validSearch(s) {
			return fail("q")
		}
		f.Q, applied.Q = s, &s
	}
	if s, has, ok := single(q, "link"); has {
		if !ok || !slices.Contains([]core.LinkFilter{core.LinkLinked, core.LinkStandalone, core.LinkUnlinkedF, core.LinkDriftedF}, core.LinkFilter(s)) {
			return fail("link")
		}
		f.Link, applied.Link = core.LinkFilter(s), &s
	}
	if s, has, ok := single(q, "board"); has {
		if !ok || !uidPattern.MatchString(s) {
			return fail("board")
		}
		f.Board, applied.Board = s, &s
	}
	if s, has, ok := single(q, "team"); has {
		if !ok || !uidPattern.MatchString(s) {
			return fail("team")
		}
		f.Team, applied.Team = s, &s
	}
	if s, has, ok := single(q, "folder"); has {
		if !ok || !uidPattern.MatchString(s) {
			return fail("folder")
		}
		f.Folder, applied.Folder = s, &s
	}
	if s, has, ok := single(q, "kind"); has {
		k, valid := statesParam(s, rulespec.Kinds())
		if !ok || !valid {
			return fail("kind")
		}
		f.Kinds = k
	}
	if s, has, ok := single(q, "severity"); has {
		sev, valid := statesParam(s, rulespec.Severities())
		if !ok || !valid {
			return fail("severity")
		}
		f.Severities = sev
	}
	if s, has, ok := single(q, "state"); has {
		st, valid := statesParam(s, core.RuleStates)
		if !ok || !valid {
			return fail("state")
		}
		f.States = st
	}
	return f, applied, nil
}

func (a *ruleRoutes) list(w http.ResponseWriter, r *http.Request) {
	f, applied, e := listRuleParams(r)
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	set, err := readable(r.Context(), a.d)
	if err != nil {
		a.fail(r.Context(), w, "list", err, nil)
		return
	}
	f.Readable, f.ReadCheck = set, authz.ReadFilter(a.d.Authz)
	items, next, facets, err := a.d.AlertRules.ListRules(r.Context(), ruleRC(r.Context()), f)
	if err != nil {
		a.fail(r.Context(), w, "list", err, nil)
		return
	}
	out := ruleListJSON{Items: make([]ruleListItemJSON, 0, len(items)), Applied: applied,
		Facets: ruleFacetsJSON{Linked: facets.Linked, Standalone: facets.Standalone, Unlinked: facets.Unlinked, Drifted: facets.Drifted}}
	for _, s := range items {
		out.Items = append(out.Items, toRuleListItemJSON(s))
	}
	if next != nil {
		c := encodeRuleCursor(*next)
		out.NextCursor = &c
	}
	writeJSON(w, http.StatusOK, out)
}

// export serves GET …/alerting/rules/export (#672 §3.3, ALR-103): the list's filters (400 as the
// list; limit and cursor are refused), then every readable live rule matching them as one
// canonical YAML stream (ruleyaml.Stream), by uid. More than core.MaxExportDocs rules, or a body
// over exportMaxBytes, is 422 too_broad with the count; other errors answer as the list's.
func (a *ruleRoutes) export(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f, _, e := ruleFilterParams(q)
	if e == nil {
		for _, name := range []string{"limit", "cursor"} {
			if _, has := q[name]; has {
				e = fieldError("/"+name, "rules."+name+".unexpected", msgInvalidRequest)
				break
			}
		}
	}
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	set, err := readable(r.Context(), a.d)
	if err != nil {
		a.fail(r.Context(), w, "export", err, nil)
		return
	}
	f.Readable, f.ReadCheck = set, authz.ReadFilter(a.d.Authz)
	x, err := a.d.AlertRules.ExportRules(r.Context(), ruleRC(r.Context()), f)
	if err != nil {
		a.fail(r.Context(), w, "export", err, nil)
		return
	}
	if x.Count > core.MaxExportDocs {
		writeExportTooBroad(w, hint("reason", "export.tooMany", "count", x.Count, "max", core.MaxExportDocs))
		return
	}
	docs := make([]ruleyaml.Doc, 0, len(x.Docs))
	for _, d := range x.Docs {
		docs = append(docs, ruleyaml.Doc{UID: d.UID, Folder: d.Folder, Spec: d.Spec})
	}
	body, err := ruleyaml.Stream(docs)
	if err != nil {
		a.fail(r.Context(), w, "export", err, nil)
		return
	}
	if len(body) > exportMaxBytes {
		writeExportTooBroad(w, hint("reason", "export.tooLarge", "count", x.Count, "maxBytes", exportMaxBytes))
		return
	}
	w.Header().Set("Content-Type", "application/yaml; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="alert-rules.yaml"`)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

// writeExportTooBroad answers an export over its limits (#672 §3.3): 422 too_broad with hint.
func writeExportTooBroad(w http.ResponseWriter, h *map[string]any) {
	WriteErrorBody(w, http.StatusUnprocessableEntity, api.ErrorBody{Code: api.TooBroad, Message: msgExportTooBroad, Hint: h})
}

func (a *ruleRoutes) create(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	key, ok := ruleIdempotencyKey(w, r)
	if !ok {
		return
	}
	paused, perr := createPaused(r)
	if perr != nil {
		writeReqError(w, perr)
		return
	}
	env, ok := ruleEnvelope(w, r, rulespec.CheckCreateEnvelope)
	if !ok {
		return
	}
	uid := ""
	if env.UID != nil {
		if uid = *env.UID; !uidPattern.MatchString(uid) {
			writeRuleFields(w, msgInvalidRequest, []rulespec.FieldError{{Pointer: "/uid", MessageKey: "rule.uid.invalid"}})
			return
		}
	}
	res, err := a.d.AlertRules.CreateRuleKeyed(r.Context(), ruleRC(r.Context()), env.Spec, key, renderRule,
		core.RuleCreateOptions{Paused: paused, UID: uid})
	if errors.Is(err, core.ErrIdempotencyKeyReused) {
		writeKeyReused(w)
		return
	}
	if err != nil {
		a.fail(r.Context(), w, "create", err, nil)
		return
	}
	// A replay (#629) is the first create's answer verbatim: its uid, ETag and body.
	if res.Replayed {
		w.Header().Set("Idempotent-Replayed", "true")
	}
	w.Header().Set("ETag", etag(res.ETag))
	w.Header().Set("Location", rulesRoute+"/"+res.UID)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write(res.Body)
}

// createPaused is the create's paused query parameter (#627): absent or "false" is false, "true"
// is true; any other value, or the parameter twice, is 400 rules.paused.invalid at /paused.
func createPaused(r *http.Request) (bool, *reqError) {
	vs, ok := r.URL.Query()["paused"]
	if !ok {
		return false, nil
	}
	if len(vs) == 1 {
		switch vs[0] {
		case "true":
			return true, nil
		case "false":
			return false, nil
		}
	}
	return false, fieldError("/paused", "rules.paused.invalid", msgInvalidRequest)
}

// writeKeyReused answers a key live with another request (#629, #527): 422 with no rule data.
func writeKeyReused(w http.ResponseWriter) {
	WriteErrorBody(w, http.StatusUnprocessableEntity, api.ErrorBody{Code: api.Conflict, Message: msgKeyReused,
		Hint: hint("reason", "idempotency_key_reused")})
}

// renderRule is a created rule's 201 body, as writeJSON writes it: stored with an Idempotency-Key
// and replayed byte for byte (#629).
func renderRule(rule core.AlertRule) ([]byte, error) {
	var b bytes.Buffer
	if err := json.NewEncoder(&b).Encode(toRuleJSON(rule)); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

func (a *ruleRoutes) get(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := ruleUID(w, r)
	if !ok {
		return
	}
	rule, err := a.d.AlertRules.GetRule(r.Context(), ruleRC(r.Context()), uid)
	if err == nil {
		err = readAllowed(r.Context(), a.d, core.RuleAuthzRef{ID: rule.ID, UID: rule.UID, OwnerTeam: rule.OwnerTeam})
	}
	if err != nil {
		a.fail(r.Context(), w, "get", err, nil)
		return
	}
	w.Header().Set("ETag", etag(rule.ETag))
	writeJSON(w, http.StatusOK, toRuleJSON(rule))
}

func (a *ruleRoutes) update(w http.ResponseWriter, r *http.Request) {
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
	spec, ok := ruleBody(w, r)
	if !ok {
		return
	}
	res, err := a.d.AlertRules.SaveRule(r.Context(), ruleRC(r.Context()), uid, ifMatch, spec)
	if err != nil {
		a.fail(r.Context(), w, "save", err, spec)
		return
	}
	w.Header().Set("ETag", etag(res.Rule.ETag))
	writeJSON(w, http.StatusOK, ruleSaveResultJSON{Rule: toRuleJSON(res.Rule), Changed: res.Changed})
}

func (a *ruleRoutes) remove(w http.ResponseWriter, r *http.Request) {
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
	if err := a.d.AlertRules.DeleteRule(r.Context(), ruleRC(r.Context()), uid, ifMatch); err != nil {
		a.fail(r.Context(), w, "delete", err, nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// pause serves POST …/{uid}/pause and …/resume (#616): no body is read; If-Match is required.
func (a *ruleRoutes) pause(p core.Pause) http.HandlerFunc {
	op := "resume"
	if p == core.PauseOn {
		op = "pause"
	}
	return func(w http.ResponseWriter, r *http.Request) {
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
		res, err := a.d.AlertRules.SetPaused(r.Context(), ruleRC(r.Context()), uid, ifMatch, p)
		if err != nil {
			a.fail(r.Context(), w, op, err, nil)
			return
		}
		w.Header().Set("ETag", etag(res.Rule.ETag))
		writeJSON(w, http.StatusOK, ruleSaveResultJSON{Rule: toRuleJSON(res.Rule), Changed: res.Changed})
	}
}

func (a *ruleRoutes) versions(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := ruleUID(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	var before int64
	if s, has, ok := single(q, "before"); has {
		n, err := strconv.ParseInt(s, 10, 64)
		if !ok || !versionPattern.MatchString(s) || err != nil {
			writeReqError(w, fieldError("/before", "rules.before.invalid", msgInvalidRequest))
			return
		}
		before = n
	}
	limit, ok := ruleLimit(q)
	if !ok {
		writeReqError(w, fieldError("/limit", "rules.limit.invalid", msgInvalidRequest))
		return
	}
	vs, ref, err := a.d.AlertRules.ListVersions(r.Context(), ruleRC(r.Context()), uid, before, limit)
	if err == nil {
		err = readAllowed(r.Context(), a.d, ref)
	}
	if err != nil {
		a.fail(r.Context(), w, "versions", err, nil)
		return
	}
	out := ruleVersionListJSON{Items: make([]ruleVersionInfoJSON, 0, len(vs))}
	for _, v := range vs {
		out.Items = append(out.Items, toVersionInfoJSON(v))
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *ruleRoutes) version(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := ruleUID(w, r)
	if !ok {
		return
	}
	s := chi.URLParam(r, "n")
	n, err := strconv.ParseInt(s, 10, 64)
	if !versionPattern.MatchString(s) || err != nil {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoRule)
		return
	}
	v, err := a.d.AlertRules.GetVersion(r.Context(), ruleRC(r.Context()), uid, n)
	if err == nil {
		err = readAllowed(r.Context(), a.d, v.Authz)
	}
	if err != nil {
		a.fail(r.Context(), w, "version", err, nil)
		return
	}
	writeJSON(w, http.StatusOK, ruleVersionJSON{ruleVersionInfoJSON: toVersionInfoJSON(v.RuleVersionInfo),
		SchemaVersion: v.SchemaVersion, Spec: json.RawMessage(v.Spec)})
}

// detach serves DELETE …/rules/{uid}/links/{board}/{panel} (#530 §3.5, §4): If-Match is optional
// (absent is 0; a malformed one is 400). A caller who can read the rule gets the save (200 with
// its ETag); one who detached by board write alone gets 204 with no body or ETag. Every 404 of
// the route (a malformed path, an unknown rule, a link not on the head, a refusal of a caller who
// cannot read the rule) is the same body.
func (a *ruleRoutes) detach(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, board, panel := chi.URLParam(r, "uid"), chi.URLParam(r, "board"), chi.URLParam(r, "panel")
	if !uidPattern.MatchString(uid) || !uidPattern.MatchString(board) || !uidPattern.MatchString(panel) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoRuleLink)
		return
	}
	var ifMatch int64
	if vs, present := r.Header["If-Match"]; present {
		if len(vs) != 1 || vs[0] == "" {
			WriteError(w, http.StatusBadRequest, api.Invalid, msgIfMatchBad)
			return
		}
		n, status, msg := parseIfMatch(&vs[0])
		if status != 0 {
			WriteError(w, status, api.Invalid, msg)
			return
		}
		ifMatch = n
	}
	res, err := a.d.AlertRules.DetachLink(r.Context(), ruleRC(r.Context()), uid, board, panel, ifMatch)
	if errors.Is(err, core.ErrNotFound) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoRuleLink)
		return
	}
	if err != nil {
		a.fail(r.Context(), w, "detach", err, nil)
		return
	}
	if !res.Reader {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	w.Header().Set("ETag", etag(res.Save.Rule.ETag))
	writeJSON(w, http.StatusOK, ruleSaveResultJSON{Rule: toRuleJSON(res.Save.Rule), Changed: res.Save.Changed})
}
