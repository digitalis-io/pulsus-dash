package gateway

import (
	"context"
	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// folders are the board folder routes (#877), not built yet.
type folders struct{ b boards }

func (e errResponse) VisitGetBoardTreeResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitCreateFolderResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitUpdateFolderResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitDeleteFolderResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitMoveBoardResponse(w http.ResponseWriter) error    { return e.write(w) }

func (f *folders) GetBoardTree(context.Context, api.GetBoardTreeRequestObject) (api.GetBoardTreeResponseObject, error) {
	return errUnavailable, nil
}

func (f *folders) CreateFolder(context.Context, api.CreateFolderRequestObject) (api.CreateFolderResponseObject, error) {
	return errUnavailable, nil
}

func (f *folders) UpdateFolder(context.Context, api.UpdateFolderRequestObject) (api.UpdateFolderResponseObject, error) {
	return errUnavailable, nil
}

func (f *folders) DeleteFolder(context.Context, api.DeleteFolderRequestObject) (api.DeleteFolderResponseObject, error) {
	return errUnavailable, nil
}

func (f *folders) MoveBoard(context.Context, api.MoveBoardRequestObject) (api.MoveBoardResponseObject, error) {
	return errUnavailable, nil
}
