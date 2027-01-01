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

// boardHistory implements the routes of the history of boards (#990, SRF-023) over Deps.BoardHistory.
type boardHistory struct{ b boards }

// The versions, or the deleted boards, of one page.
const (
	versionsDefault = 50
	versionsMax     = 200
)

func (h *boardHistory) available() bool {
	return h.b.deps.BoardHistory != nil && !h.b.deps.Org.IsZero()
}

func (e errResponse) VisitListBoardVersionsResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitGetBoardVersionResponse(w http.ResponseWriter) error   { return e.write(w) }
func (e errResponse) VisitDiffBoardVersionsResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitPreviewBoardRestoreResponse(w http.ResponseWriter) error {
	return e.write(w)
}
func (e errResponse) VisitRestoreBoardVersionResponse(w http.ResponseWriter) error {
	return e.write(w)
}
func (e errResponse) VisitListDeletedBoardsResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitReturnBoardResponse(w http.ResponseWriter) error       { return e.write(w) }

// failed is boards.fail, with what only a history says: a version that can't be read or that was written in private, a board that isn't deleted, and a source of earlier versions that doesn't answer. What the
// caller may not see is ErrNotFound, whose answer is that of every unknown board.
func (h *boardHistory) failed(ctx context.Context, op string, err error) errResponse {
	var ue *core.VersionUnreadableError
	switch {
	case errors.As(err, &ue):
		return errResponse{status: http.StatusConflict, body: api.ErrorEnvelope{Error: api.ErrorBody{Code: api.Conflict, Message: ue.Error(),
			Hint: hint("reason", "version_unreadable", "why", ue.Why, "version", ue.Version)}}}
	case errors.Is(err, core.ErrVersionPrivate):
		return errResponse{status: http.StatusConflict, body: api.ErrorEnvelope{Error: api.ErrorBody{Code: api.Conflict, Message: err.Error(), Hint: hint("reason", "private")}}}
	case errors.Is(err, core.ErrBoardNotDeleted):
		return errResponse{status: http.StatusConflict, body: api.ErrorEnvelope{Error: api.ErrorBody{Code: api.Conflict, Message: err.Error(), Hint: hint("reason", "not_deleted")}}}
	case errors.Is(err, core.ErrVersionsAway):
		return errResponse{status: http.StatusServiceUnavailable, body: api.ErrorEnvelope{Error: api.ErrorBody{Code: api.Unavailable, Message: err.Error(), Hint: hint("reason", "versions_away")}}}
	}
	return h.b.fail(ctx, op, err, nil)
}

// pageLimit is the limit of a page of versions or of deleted boards.
func pageLimit(asked *int32) (int, *errResponse) {
	if asked == nil {
		return versionsDefault, nil
	}
	if *asked < 1 || *asked > versionsMax {
		return 0, invalidFields([]spec.FieldError{{Pointer: "/limit", MessageKey: "boards.limit.invalid"}})
	}
	return int(*asked), nil
}

// ListBoardVersions answers GET /boards/{uid}/versions.
func (h *boardHistory) ListBoardVersions(ctx context.Context, req api.ListBoardVersionsRequestObject) (api.ListBoardVersionsResponseObject, error) {
	if !h.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errNotFound, nil
	}
	before := int64(0)
	if req.Params.Before != nil {
		if before = *req.Params.Before; before < 1 {
			return *invalidFields([]spec.FieldError{{Pointer: "/before", MessageKey: "boards.before.invalid"}}), nil
		}
	}
	limit, bad := pageLimit(req.Params.Limit)
	if bad != nil {
		return *bad, nil
	}
	p, err := h.b.deps.BoardHistory.ListBoardVersions(ctx, rcFrom(ctx), req.Uid, before, limit)
	if err != nil {
		return h.failed(ctx, "versions", err), nil
	}
	out := api.ListBoardVersions200JSONResponse{More: p.More, Items: make([]api.BoardVersionInfo, 0, len(p.Items)), Events: make([]api.BoardHistoryEvent, 0, len(p.Events))}
	out.Board.Uid, out.Board.Title, out.Board.Version, out.Board.Deleted = p.Board.UID, p.Board.Title, p.Board.Version, p.Board.Deleted
	out.Board.Etag = strconv.FormatInt(p.Board.ETag, 10)
	for _, v := range p.Items {
		out.Items = append(out.Items, toAPIVersionInfo(v))
	}
	for _, e := range p.Events {
		out.Events = append(out.Events, api.BoardHistoryEvent{Kind: api.BoardHistoryEventKind(e.Kind), Version: e.Version, At: e.At.UTC(), Author: author(e.Author),
			FromArea: present(api.BoardHistoryEventFromArea(e.FromArea)), ToArea: present(api.BoardHistoryEventToArea(e.ToArea)), From: way(e.From), To: way(e.To)})
	}
	return out, nil
}

// present is v, or nil for an optional member that isn't there.
func present[T comparable](v T) *T {
	var none T
	if v == none {
		return nil
	}
	return &v
}

// way is the titles on the way to a folder; nil, and so absent, for none that may be told.
func way(titles []string) *[]string {
	if titles == nil {
		return nil
	}
	return &titles
}

// rawJSON is stored JSON as an optional member.
func rawJSON(b []byte) *json.RawMessage {
	if b == nil {
		return nil
	}
	r := json.RawMessage(b)
	return &r
}

func toAPIVersionInfo(v core.BoardVersionInfo) api.BoardVersionInfo {
	return api.BoardVersionInfo{Version: v.Version, SchemaVersion: v.SchemaVersion, CreatedAt: v.CreatedAt.UTC(), Author: author(v.Author), Private: v.Private, Others: v.Others,
		Source: present(api.BoardVersionInfoSource(v.Source)), Message: present(v.Message), ImportName: present(v.ImportName), RestoredFrom: present(v.RestoredFrom), Changes: rawJSON(v.Changes)}
}

// GetBoardVersion answers GET /boards/{uid}/versions/{n}.
func (h *boardHistory) GetBoardVersion(ctx context.Context, req api.GetBoardVersionRequestObject) (api.GetBoardVersionResponseObject, error) {
	if !h.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errNotFound, nil
	}
	v, err := h.b.deps.BoardHistory.GetBoardVersion(ctx, rcFrom(ctx), req.Uid, req.N)
	if err != nil {
		return h.failed(ctx, "version", err), nil
	}
	i := toAPIVersionInfo(v.BoardVersionInfo)
	return api.GetBoardVersion200JSONResponse{Version: i.Version, SchemaVersion: i.SchemaVersion, CreatedAt: i.CreatedAt, Author: i.Author, Private: i.Private, Others: i.Others,
		Source: present(api.BoardVersionSource(v.Source)), Message: i.Message, ImportName: i.ImportName, RestoredFrom: i.RestoredFrom, Changes: i.Changes,
		Spec: rawJSON(v.Spec), Unreadable: present(api.BoardVersionUnreadable(v.Unreadable))}, nil
}

// DiffBoardVersions answers GET /boards/{uid}/versions/{n}/diff/{other}.
func (h *boardHistory) DiffBoardVersions(ctx context.Context, req api.DiffBoardVersionsRequestObject) (api.DiffBoardVersionsResponseObject, error) {
	if !h.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errNotFound, nil
	}
	d, err := h.b.deps.BoardHistory.DiffBoardVersions(ctx, rcFrom(ctx), req.Uid, req.N, req.Other)
	if err != nil {
		return h.failed(ctx, "diff", err), nil
	}
	return api.DiffBoardVersions200JSONResponse{From: d.From, To: d.To, Changes: d.Changes, Patch: d.Patch}, nil
}
