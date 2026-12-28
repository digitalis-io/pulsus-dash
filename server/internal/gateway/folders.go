package gateway

import (
	"context"
	"errors"
	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// folders implements the board folder routes (#877, IA-006, SRF-026) over Deps.Folders, with the board
// routes' error answers. Their bodies are checked by boardBody. The guard asks each route's
// permission (guard.go); there is none per folder (ENT-005).
type folders struct{ b boards }

// errNoFolders is returned for a board create into a folder without a folder service.
var errNoFolders = errors.New("no folder service")

func (f *folders) available() bool { return f.b.deps.Folders != nil && !f.b.deps.Org.IsZero() }

func (e errResponse) VisitGetBoardTreeResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitCreateFolderResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitUpdateFolderResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitDeleteFolderResponse(w http.ResponseWriter) error { return e.write(w) }
func (e errResponse) VisitMoveBoardResponse(w http.ResponseWriter) error    { return e.write(w) }

// folderRefusal is the 400 of a refused folder: its field error, and the title that clashes as
// hint.title.
func folderRefusal(e *core.FolderError) errResponse {
	body := api.ErrorBody{Code: api.Invalid, Message: msgInvalidRequest, Fields: &[]api.FieldError{{Pointer: e.Pointer, MessageKey: e.Key}}}
	if e.Title != "" {
		body.Hint = hint("title", e.Title)
	}
	return errResponse{status: http.StatusBadRequest, body: api.ErrorEnvelope{Error: body}}
}

// moveConflict is the 409 of a move to Personal that needs a confirmation (#879).
func moveConflict(e *core.MoveConfirmError) errResponse {
	count := func(c core.RuleCount) *api.MoveRuleCount { return &api.MoveRuleCount{Count: c.Count, Hidden: c.Hidden} }
	return errResponse{status: http.StatusConflict, body: api.MoveConflict{
		Error:  api.ErrorBody{Code: api.Conflict, Message: e.Error(), Hint: hint("reason", "confirm")},
		Boards: &e.Boards, Links: count(e.Links), Filed: count(e.Filed)}}
}

// shareConflict is the 409 of a move that would show private boards to everybody (IA-029).
func shareConflict(e *core.MoveShareError) errResponse {
	return errResponse{status: http.StatusConflict, body: api.MoveConflict{
		Error: api.ErrorBody{Code: api.Conflict, Message: e.Error(), Hint: hint("reason", "share")}, Boards: &e.Boards}}
}

// confirmed is an optional confirm member.
func confirmed(c *bool) bool { return c != nil && *c }

// createIn creates a board at the top level, or in the folder the request names; with its record when it is
// an import (#888).
func (b *boards) createIn(ctx context.Context, req *api.CreateBoardJSONRequestBody) (core.Board, error) {
	switch {
	case req.Import != nil:
		return b.importIn(ctx, req)
	case req.Folder == nil || *req.Folder == core.RootFolder:
		return b.deps.Boards.CreateBoard(ctx, rcFrom(ctx), req.Spec)
	case b.deps.Folders == nil:
		return core.Board{}, errNoFolders
	case !uidPattern.MatchString(*req.Folder):
		return core.Board{}, &core.FolderError{Pointer: "/folder", Key: core.BoardFolderUnknown}
	}
	return b.deps.Folders.CreateBoardIn(ctx, rcFrom(ctx), req.Spec, *req.Folder)
}

func toAPIFolder(f core.Folder) api.Folder {
	return api.Folder{Uid: f.UID, Title: f.Title, Parent: f.Parent}
}

func (f *folders) GetBoardTree(ctx context.Context, _ api.GetBoardTreeRequestObject) (api.GetBoardTreeResponseObject, error) {
	if !f.available() {
		return errUnavailable, nil
	}
	t, err := f.b.deps.Folders.Tree(ctx, rcFrom(ctx))
	if err != nil {
		return f.b.fail(ctx, "tree", err, nil), nil
	}
	out := api.GetBoardTree200JSONResponse{Folders: make([]api.Folder, 0, len(t.Folders)), Boards: make([]api.TreeBoard, 0, len(t.Boards)), Truncated: t.Truncated,
		Private: &t.Private}
	for _, x := range t.Folders {
		out.Folders = append(out.Folders, toAPIFolder(x))
	}
	for _, x := range t.Boards {
		out.Boards = append(out.Boards, api.TreeBoard{Uid: x.UID, Title: x.Title, Folder: x.Folder})
	}
	return out, nil
}

func (f *folders) CreateFolder(ctx context.Context, req api.CreateFolderRequestObject) (api.CreateFolderResponseObject, error) {
	if !f.available() {
		return errUnavailable, nil
	}
	got, err := f.b.deps.Folders.CreateFolder(ctx, rcFrom(ctx), req.Body.Title, req.Body.Parent)
	if err != nil {
		return f.b.fail(ctx, "create_folder", err, nil), nil
	}
	return api.CreateFolder201JSONResponse(toAPIFolder(got)), nil
}

func (f *folders) UpdateFolder(ctx context.Context, req api.UpdateFolderRequestObject) (api.UpdateFolderResponseObject, error) {
	if !f.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return f.b.fail(ctx, "update_folder", core.ErrFolderNotFound, nil), nil
	}
	got, err := f.b.deps.Folders.UpdateFolder(ctx, rcFrom(ctx), req.Uid, core.FolderChange{Title: req.Body.Title, Parent: req.Body.Parent, Confirm: confirmed(req.Body.Confirm), Shares: req.Body.Shares})
	if err != nil {
		return f.b.fail(ctx, "update_folder", err, nil), nil
	}
	return api.UpdateFolder200JSONResponse(toAPIFolder(got)), nil
}

func (f *folders) DeleteFolder(ctx context.Context, req api.DeleteFolderRequestObject) (api.DeleteFolderResponseObject, error) {
	if !f.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return f.b.fail(ctx, "delete_folder", core.ErrFolderNotFound, nil), nil
	}
	got, err := f.b.deps.Folders.DeleteFolder(ctx, rcFrom(ctx), req.Uid)
	if err != nil {
		return f.b.fail(ctx, "delete_folder", err, nil), nil
	}
	return api.DeleteFolder200JSONResponse{Parent: got.Parent, Boards: got.Boards, Folders: got.Folders}, nil
}

func (f *folders) MoveBoard(ctx context.Context, req api.MoveBoardRequestObject) (api.MoveBoardResponseObject, error) {
	if !f.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errNotFound, nil
	}
	if !uidPattern.MatchString(req.Body.Folder) {
		return folderRefusal(&core.FolderError{Pointer: "/folder", Key: core.BoardFolderUnknown}), nil
	}
	if err := f.b.deps.Folders.MoveBoard(ctx, rcFrom(ctx), req.Uid, core.BoardMove{Folder: req.Body.Folder, Confirm: confirmed(req.Body.Confirm), Shares: req.Body.Shares}); err != nil {
		return f.b.fail(ctx, "move_board", err, nil), nil
	}
	return api.MoveBoard204Response{}, nil
}
