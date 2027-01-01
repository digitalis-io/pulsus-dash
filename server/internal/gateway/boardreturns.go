package gateway

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// The routes that bring something of a board back: an earlier version (SRF-023), or the board itself once it was deleted (SRF-092).

// PreviewBoardRestore answers GET /boards/{uid}/versions/{n}/restore.
func (h *boardHistory) PreviewBoardRestore(ctx context.Context, req api.PreviewBoardRestoreRequestObject) (api.PreviewBoardRestoreResponseObject, error) {
	if !h.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errNotFound, nil
	}
	p, err := h.b.deps.BoardHistory.PreviewBoardRestore(ctx, rcFrom(ctx), req.Uid, req.N)
	if err != nil {
		return h.failed(ctx, "restore preview", err), nil
	}
	out := api.PreviewBoardRestore200JSONResponse{Version: p.Version, Same: p.Same, Private: p.Private, Changes: p.Changes}
	out.Rules.Hidden, out.Rules.Items = p.RulesHidden, make([]api.RestoredRule, 0, len(p.Rules))
	for _, r := range p.Rules {
		out.Rules.Items = append(out.Rules.Items, api.RestoredRule{Uid: r.UID, Title: r.Title, State: api.RuleState(r.State), Panel: r.Panel, PanelTitle: r.PanelTitle,
			After: api.RestoredRuleAfter(r.After), Reason: present(api.RestoredRuleReason(r.Reason))})
	}
	return out, nil
}

// RestoreBoardVersion answers POST /boards/{uid}/versions/{n}/restore.
func (h *boardHistory) RestoreBoardVersion(ctx context.Context, req api.RestoreBoardVersionRequestObject) (api.RestoreBoardVersionResponseObject, error) {
	if !h.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errNotFound, nil
	}
	ifMatch, status, msg := parseIfMatch(req.Params.IfMatch)
	if status != 0 {
		return envelope(status, api.Invalid, msg), nil
	}
	note, bad := noteOf(req.Body.Message)
	if bad != nil {
		return *bad, nil
	}
	res, err := h.b.deps.BoardHistory.RestoreBoardVersion(ctx, rcFrom(ctx), req.Uid, req.N, ifMatch, core.BoardRestore{Message: note, ShowPrivate: confirmed(req.Body.ShowPrivate)})
	if err != nil {
		return h.failed(ctx, "restore", err), nil
	}
	tag := etag(res.Board.ETag)
	return api.RestoreBoardVersion200JSONResponse{Body: api.BoardSaveResult{Board: toAPIBoard(res.Board), Changed: res.Changed},
		Headers: api.RestoreBoardVersion200ResponseHeaders{ETag: &tag}}, nil
}

// deletedCursorVersion is the first byte of a cursor: the time of the deletion in µs (int64, big-endian) and the board's id follow.
const deletedCursorVersion, deletedCursorLen = 1, 1 + 8 + 16

func encodeDeletedCursor(c core.DeletedBoardCursor) string {
	b := make([]byte, 9, deletedCursorLen)
	b[0] = deletedCursorVersion
	binary.BigEndian.PutUint64(b[1:], uint64(c.At.UnixMicro())) //nolint:gosec // a time's µs, reversed by decodeDeletedCursor
	return base64.RawURLEncoding.EncodeToString(append(b, c.ID[:]...))
}

func decodeDeletedCursor(s string) (*core.DeletedBoardCursor, bool) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(b) != deletedCursorLen || b[0] != deletedCursorVersion {
		return nil, false
	}
	us := int64(binary.BigEndian.Uint64(b[1:9])) //nolint:gosec // written by encodeDeletedCursor
	if us < 0 || us > maxViewAtMs*1000 {
		return nil, false
	}
	return &core.DeletedBoardCursor{At: time.UnixMicro(us).UTC(), ID: uuid.UUID(b[9:])}, true
}

// titlesOf is the titles on the way to a folder, none for the top.
func titlesOf(p core.BoardPlace) []string { return append([]string{}, p.Titles...) }

// ListDeletedBoards answers GET /deleted-boards.
func (h *boardHistory) ListDeletedBoards(ctx context.Context, req api.ListDeletedBoardsRequestObject) (api.ListDeletedBoardsResponseObject, error) {
	if !h.available() {
		return errUnavailable, nil
	}
	var f core.DeletedBoardFilter
	if req.Params.Q != nil {
		if f.Q = *req.Params.Q; !validSearch(f.Q) {
			return *invalidFields([]spec.FieldError{{Pointer: "/q", MessageKey: "boards.q.invalid"}}), nil
		}
	}
	var bad *errResponse
	if f.Limit, bad = pageLimit(req.Params.Limit); bad != nil {
		return *bad, nil
	}
	if req.Params.Cursor != nil {
		var ok bool
		if f.After, ok = decodeDeletedCursor(*req.Params.Cursor); !ok {
			return *invalidFields([]spec.FieldError{{Pointer: "/cursor", MessageKey: "boards.cursor.invalid"}}), nil
		}
	}
	items, next, err := h.b.deps.BoardHistory.ListDeletedBoards(ctx, rcFrom(ctx), f)
	if err != nil {
		return h.failed(ctx, "deleted boards", err), nil
	}
	out := api.ListDeletedBoards200JSONResponse{Items: make([]api.DeletedBoard, 0, len(items))}
	for _, b := range items {
		x := api.DeletedBoard{Uid: b.UID, Title: b.Title, Folder: b.Folder, Place: titlesOf(b.BoardPlace), Area: api.DeletedInShared, FolderGone: way(b.FolderGone),
			Private: b.Private, LinkTaken: b.LinkTaken, DeletedAt: b.DeletedAt.UTC()}
		if b.Personal {
			x.Area = api.DeletedInPersonal
		}
		if b.LinkOpens != nil {
			x.LinkOpens = &struct {
				Title string `json:"title"`
				Uid   string `json:"uid"`
			}{Title: b.LinkOpens.Title, Uid: b.LinkOpens.UID}
		}
		if b.DeletedBy != nil {
			by := author(*b.DeletedBy)
			x.DeletedBy = &by
		}
		out.Items = append(out.Items, x)
	}
	if next != nil {
		c := encodeDeletedCursor(*next)
		out.NextCursor = &c
	}
	return out, nil
}

// ReturnBoard answers POST /deleted-boards/{uid}/restore.
func (h *boardHistory) ReturnBoard(ctx context.Context, req api.ReturnBoardRequestObject) (api.ReturnBoardResponseObject, error) {
	if !h.available() {
		return errUnavailable, nil
	}
	if !uidPattern.MatchString(req.Uid) {
		return errNotFound, nil
	}
	folder := ""
	if req.Body.Folder != nil {
		if folder = *req.Body.Folder; !uidPattern.MatchString(folder) {
			return folderRefusal(&core.FolderError{Pointer: "/folder", Key: core.BoardFolderUnknown}), nil
		}
	}
	r, err := h.b.deps.BoardHistory.ReturnBoard(ctx, rcFrom(ctx), req.Uid, core.BoardReturn{Folder: folder, ShowPrivate: confirmed(req.Body.ShowPrivate)})
	if err != nil {
		return h.failed(ctx, "bring back", err), nil
	}
	return api.ReturnBoard200JSONResponse{Uid: r.UID, Title: r.Title, Version: r.Version, Etag: strconv.FormatInt(r.ETag, 10), Folder: r.Folder, Place: titlesOf(r.BoardPlace),
		Changed: r.Changed, LinkTaken: r.LinkTaken}, nil
}
