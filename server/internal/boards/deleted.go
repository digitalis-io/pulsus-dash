package boards

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var errNotBuilt = errors.New("boards: not built yet")

// ListDeletedBoards implements core.BoardHistory.
func (s *Service) ListDeletedBoards(context.Context, *core.RequestCtx, core.DeletedBoardFilter) ([]core.DeletedBoard, *core.DeletedBoardCursor, error) {
	return nil, nil, errNotBuilt
}

// ReturnBoard implements core.BoardHistory.
func (s *Service) ReturnBoard(context.Context, *core.RequestCtx, string, string) (core.BoardReturned, error) {
	return core.BoardReturned{}, errNotBuilt
}
