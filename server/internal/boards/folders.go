package boards

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var errNoFolders = errors.New("board folders are not built")

func (s *Service) Tree(context.Context, *core.RequestCtx) (core.BoardTree, error) {
	return core.BoardTree{}, errNoFolders
}

func (s *Service) CreateFolder(context.Context, *core.RequestCtx, string, string) (core.Folder, error) {
	return core.Folder{}, errNoFolders
}

func (s *Service) UpdateFolder(context.Context, *core.RequestCtx, string, core.FolderChange) (core.Folder, error) {
	return core.Folder{}, errNoFolders
}

func (s *Service) DeleteFolder(context.Context, *core.RequestCtx, string) (core.FolderDeleted, error) {
	return core.FolderDeleted{}, errNoFolders
}

func (s *Service) MoveBoard(context.Context, *core.RequestCtx, string, string) error {
	return errNoFolders
}

func (s *Service) CreateBoardIn(context.Context, *core.RequestCtx, []byte, string) (core.Board, error) {
	return core.Board{}, errNoFolders
}
