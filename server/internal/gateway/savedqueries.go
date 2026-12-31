package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// savedQueries implements the saved query routes (SRF-083, T06-030) over Deps.SavedQueries, with the board routes' forms and error
// answers. The size and shape of their bodies are checked by boardBody. Every role passes the guard, since everybody has a Personal
// area; the service asks board.write wherever Shared is written, after it has looked whether the caller sees the query at all.
type savedQueries struct{ b boards }

// maxSavedQueryBody bounds the body of a create and of a change.
const maxSavedQueryBody = 256 << 10

var errSavedNotFound = envelope(http.StatusNotFound, api.NotFound, "saved query not found")

func (e errResponse) VisitListSavedQueriesResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitCreateSavedQueryResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitGetSavedQueryResponse(w http.ResponseWriter) error    { return e.write(w) }
func (e errResponse) VisitUpdateSavedQueryResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitDeleteSavedQueryResponse(w http.ResponseWriter) error { return e.write(w) }

// savedAnswer is an error answer of each saved query operation: an errResponse, or a denied one.
type savedAnswer interface {
	api.ListSavedQueriesResponseObject
	api.CreateSavedQueryResponseObject
	api.GetSavedQueryResponseObject
	api.UpdateSavedQueryResponseObject
	api.DeleteSavedQueryResponseObject
}

func (s *savedQueries) available() bool {
	return s.b.deps.SavedQueries != nil && !s.b.deps.Org.IsZero()
}

// fail maps a service error to its answer.
func (s *savedQueries) fail(ctx context.Context, op string, err error) savedAnswer {
	var qe *core.SavedQueryError
	var ce *core.SavedQueryConflictError
	var fe *core.ForbiddenError
	switch {
	case errors.Is(err, core.ErrNotFound):
		return errSavedNotFound
	case errors.As(err, &qe):
		return *invalidFields([]spec.FieldError{{Pointer: qe.Pointer, MessageKey: qe.Key}})
	case errors.As(err, &ce):
		cur := toAPISavedQuery(ce.Current)
		return errResponse{status: http.StatusConflict, body: api.SavedQueryConflict{
			Error: api.ErrorBody{Code: api.Conflict, Message: ce.Error(), Hint: hint("reason", core.ConflictStale)}, Current: &cur}}
	case errors.As(err, &fe):
		return deniedFor(fe.Permission)
	}
	return s.b.fail(ctx, op, err, nil) // a taken uid, sign-in turned on meanwhile, and what is no refusal
}

func toAPISavedQuery(q core.SavedQuery) api.SavedQuery {
	return api.SavedQuery{Uid: q.UID, Title: q.Title, Area: api.SavedQueryArea(q.Area), Etag: strconv.FormatInt(q.ETag, 10), UpdatedAt: q.UpdatedAt,
		UpdatedBy: author(q.UpdatedBy), Spec: json.RawMessage(q.Spec)}
}

func (s *savedQueries) ListSavedQueries(ctx context.Context, req api.ListSavedQueriesRequestObject) (api.ListSavedQueriesResponseObject, error) {
	lang := ""
	if l := req.Params.Lang; l != nil {
		if !l.Valid() {
			return *invalidFields([]spec.FieldError{{Pointer: "/lang", MessageKey: spec.SavedQueryInvalid}}), nil
		}
		lang = string(*l)
	}
	if !s.available() {
		return errUnavailable, nil
	}
	l, err := s.b.deps.SavedQueries.List(ctx, rcFrom(ctx), lang)
	if err != nil {
		return s.fail(ctx, "list_saved_queries", err), nil
	}
	out := api.ListSavedQueries200JSONResponse{Items: make([]api.SavedQuerySummary, 0, len(l.Items)), Private: l.Private}
	for _, q := range l.Items {
		out.Items = append(out.Items, api.SavedQuerySummary{Uid: q.UID, Title: q.Title, Area: api.SavedQueryArea(q.Area), Etag: strconv.FormatInt(q.ETag, 10),
			UpdatedAt: q.UpdatedAt, UpdatedBy: author(q.UpdatedBy), Lang: api.SavedQueryLang(q.Lang), Text: q.Text, Queries: q.Queries})
	}
	return out, nil
}

func (s *savedQueries) CreateSavedQuery(ctx context.Context, req api.CreateSavedQueryRequestObject) (api.CreateSavedQueryResponseObject, error) {
	if !s.available() {
		return errUnavailable, nil
	}
	uid, bad := askedUID(req.Body.Uid, spec.SavedQueryInvalid)
	if bad != nil {
		return *bad, nil
	}
	got, err := s.b.deps.SavedQueries.Create(ctx, rcFrom(ctx), core.SavedQueryNew{UID: uid, Title: req.Body.Title, Area: core.SavedQueryArea(req.Body.Area), Spec: req.Body.Spec})
	if err != nil {
		return s.fail(ctx, "create_saved_query", err), nil
	}
	tag, loc := etag(got.ETag), "/api/dash/v1/saved-queries/"+got.UID
	return api.CreateSavedQuery201JSONResponse{Body: toAPISavedQuery(got), Headers: api.CreateSavedQuery201ResponseHeaders{ETag: &tag, Location: &loc}}, nil
}

func (s *savedQueries) GetSavedQuery(ctx context.Context, req api.GetSavedQueryRequestObject) (api.GetSavedQueryResponseObject, error) {
	if !s.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errSavedNotFound, nil
	}
	got, err := s.b.deps.SavedQueries.Get(ctx, rcFrom(ctx), req.Uid)
	if err != nil {
		return s.fail(ctx, "get_saved_query", err), nil
	}
	tag := etag(got.ETag)
	return api.GetSavedQuery200JSONResponse{Body: toAPISavedQuery(got), Headers: api.GetSavedQuery200ResponseHeaders{ETag: &tag}}, nil
}

func (s *savedQueries) UpdateSavedQuery(ctx context.Context, req api.UpdateSavedQueryRequestObject) (api.UpdateSavedQueryResponseObject, error) {
	if !s.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errSavedNotFound, nil
	}
	ifMatch, status, msg := parseIfMatch(req.Params.IfMatch)
	if status != 0 {
		return envelope(status, api.Invalid, msg), nil
	}
	c := core.SavedQueryChange{Title: req.Body.Title, Area: (*core.SavedQueryArea)(req.Body.Area)}
	if req.Body.Spec != nil {
		c.Spec = *req.Body.Spec
	}
	got, changed, err := s.b.deps.SavedQueries.Update(ctx, rcFrom(ctx), req.Uid, ifMatch, c)
	if err != nil {
		return s.fail(ctx, "update_saved_query", err), nil
	}
	tag := etag(got.ETag)
	return api.UpdateSavedQuery200JSONResponse{Body: api.SavedQuerySaveResult{SavedQuery: toAPISavedQuery(got), Changed: changed},
		Headers: api.UpdateSavedQuery200ResponseHeaders{ETag: &tag}}, nil
}

func (s *savedQueries) DeleteSavedQuery(ctx context.Context, req api.DeleteSavedQueryRequestObject) (api.DeleteSavedQueryResponseObject, error) {
	if !s.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errSavedNotFound, nil
	}
	ifMatch, status, msg := parseIfMatch(req.Params.IfMatch)
	if status != 0 {
		return envelope(status, api.Invalid, msg), nil
	}
	if err := s.b.deps.SavedQueries.Delete(ctx, rcFrom(ctx), req.Uid, ifMatch); err != nil {
		return s.fail(ctx, "delete_saved_query", err), nil
	}
	return api.DeleteSavedQuery204Response{}, nil
}
