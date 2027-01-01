package boards

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var _ core.BoardHistory = (*Service)(nil)

// historyFactsMax is the bytes of specs that one list reads for facts that are missing.
const historyFactsMax = 4 << 20

var errTODO = errors.New("not yet")

// ListBoardVersions implements core.BoardHistory.
func (s *Service) ListBoardVersions(context.Context, *core.RequestCtx, string, int64, int) (core.BoardHistoryPage, error) {
	return core.BoardHistoryPage{}, errTODO
}

// GetBoardVersion implements core.BoardHistory.
func (s *Service) GetBoardVersion(context.Context, *core.RequestCtx, string, int64) (core.BoardVersion, error) {
	return core.BoardVersion{}, errTODO
}

// DiffBoardVersions implements core.BoardHistory.
func (s *Service) DiffBoardVersions(context.Context, *core.RequestCtx, string, int64, int64) (core.BoardDiff, error) {
	return core.BoardDiff{}, errTODO
}
