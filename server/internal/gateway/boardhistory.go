package gateway

import (
	"context"
	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// boardHistory implements the routes of the history of boards (#990, SRF-023) over Deps.BoardHistory.
type boardHistory struct{ b boards }

func (e errResponse) VisitListBoardVersionsResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitGetBoardVersionResponse(w http.ResponseWriter) error   { return e.write(w) }
func (e errResponse) VisitDiffBoardVersionsResponse(w http.ResponseWriter) error { return e.write(w) }

// ListBoardVersions answers GET /boards/{uid}/versions.
func (h *boardHistory) ListBoardVersions(context.Context, api.ListBoardVersionsRequestObject) (api.ListBoardVersionsResponseObject, error) {
	return errUnavailable, nil
}

// GetBoardVersion answers GET /boards/{uid}/versions/{n}.
func (h *boardHistory) GetBoardVersion(context.Context, api.GetBoardVersionRequestObject) (api.GetBoardVersionResponseObject, error) {
	return errUnavailable, nil
}

// DiffBoardVersions answers GET /boards/{uid}/versions/{n}/diff/{other}.
func (h *boardHistory) DiffBoardVersions(context.Context, api.DiffBoardVersionsRequestObject) (api.DiffBoardVersionsResponseObject, error) {
	return errUnavailable, nil
}
