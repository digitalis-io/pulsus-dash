package boards

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The areas Shared and Personal (#879, IA-029, ALR-101). A move between them changes who sees the boards,
// so it recomputes their alert rule links, takes the rules out of a folder that becomes personal, and asks
// before it takes something from others: all in the move's transaction, under its locks.

// areaMoveMax is the boards one move between the areas may take, deleted ones too. Each takes a link lock,
// and PostgreSQL has room for a limited number of locks, shared by all transactions.
const areaMoveMax = 10_000

// isArea reports whether uid names an area, thus the root of one.
func isArea(uid string) bool { return uid == core.RootFolder || uid == core.PersonalFolder }

// areaName is an area in an audit event.
func areaName(personal bool) string {
	if personal {
		return "personal"
	}
	return "shared"
}

// unless is the diff of an audit event, none when the event is about a Personal area: that says who did
// what to which uid and when.
func unless[T any](personal bool, diff []T) []T {
	if personal {
		return nil
	}
	return diff
}

// confirmError is a move that needs a confirmation, with the rules it is about. Which of them the caller
// may read is asked once the transaction is over (asked): an authoriser may read the database itself.
type confirmError struct {
	boards       int64
	links, filed []core.RuleAuthzRef
}

func (e *confirmError) Error() string { return "boards: the move needs to be confirmed" }

// asked turns a *confirmError into the caller's *core.MoveConfirmError; any other error, or none, stays.
func (s *Service) asked(ctx context.Context, rc *core.RequestCtx, err error) error {
	var ce *confirmError
	if !errors.As(err, &ce) {
		return err
	}
	read := authz.ReadFilter(s.authz)
	count := func(rules []core.RuleAuthzRef) (core.RuleCount, error) {
		ids, err := read(ctx, rc, rules)
		return core.RuleCount{Count: int64(len(ids)), Hidden: len(ids) < len(rules)}, err
	}
	out := &core.MoveConfirmError{Boards: ce.boards}
	if out.Links, err = count(ce.links); err != nil {
		return err
	}
	if out.Filed, err = count(ce.filed); err != nil {
		return err
	}
	return out
}

// moveArea is the rest of a folder's move to the other area, once the rows of its folders have their new
// paths, and so their new owner: path is the folder's own. It returns the patch of the audit event: the
// areas and the uids of the boards and rules, no title and no personal folder.
func (s *Service) moveArea(ctx context.Context, tx *store.OrgTx, root uuid.UUID, path string, personal, confirm bool) ([]map[string]any, error) {
	folders, err := tx.SubtreeFolders(ctx, path)
	if err != nil {
		return nil, err
	}
	var rules []core.RuleAuthzRef
	if personal {
		if rules, err = tx.RulesForMove(ctx, folders); err != nil {
			return nil, err
		}
	}
	boards, err := tx.BoardsForMove(ctx, folders)
	if err != nil {
		return nil, err
	}
	if len(boards) > s.moveMax {
		return nil, refuse("/parent", core.FolderMoveTooLarge)
	}
	if len(rules) > 0 {
		ids := make([]uuid.UUID, 0, len(rules))
		for _, r := range rules {
			ids = append(ids, r.ID)
		}
		if err := tx.RefileRules(ctx, ids, root); err != nil {
			return nil, err
		}
	}
	if err := s.moveBoards(ctx, tx, boards, rules, personal, confirm); err != nil {
		return nil, err
	}
	ops := replaced("/area", areaName(!personal), areaName(personal))
	var moved, refiled []string
	for _, b := range boards {
		if b.Live {
			moved = append(moved, b.UID)
		}
	}
	for _, r := range rules {
		refiled = append(refiled, r.UID)
	}
	if moved != nil {
		ops = append(ops, map[string]any{"op": "add", "path": "/boards", "value": moved})
	}
	if refiled != nil {
		ops = append(ops, map[string]any{"op": "add", "path": "/rules", "value": refiled})
	}
	return ops, nil
}

// moveBoards is what follows for boards whose rows the transaction holds and whose folder is now in the
// other area: under their link locks it asks, records the first shared versions and recomputes the links. filed is the rules
// that were filed in the folder, deleted ones too, which nobody needs to be asked about.
func (s *Service) moveBoards(ctx context.Context, tx *store.OrgTx, boards []store.MovedBoard, filed []core.RuleAuthzRef, personal, confirm bool) error {
	ids, uids := make([]uuid.UUID, 0, len(boards)), make([]string, 0, len(boards))
	ask := &confirmError{}
	for _, b := range boards {
		ids, uids = append(ids, b.ID), append(uids, b.UID)
		if b.Live {
			ask.boards++
		}
	}
	locks, err := tx.LockLinkBoards(ctx, uids)
	if err != nil {
		return err
	}
	if personal && !confirm {
		if ask.links, err = tx.LinkedRules(ctx, uids); err != nil {
			return err
		}
		for _, r := range filed {
			if !r.Deleted {
				ask.filed = append(ask.filed, r)
			}
		}
		if s.private || len(ask.links)+len(ask.filed) > 0 {
			return ask
		}
	}
	if !personal {
		if err := tx.ShareBoards(ctx, ids); err != nil {
			return err
		}
	}
	linked, err := tx.LinkedBoards(ctx, uids)
	if err != nil {
		return err
	}
	for _, uid := range linked {
		if err := linkstate.RecomputeLocked(ctx, tx, locks, uid); err != nil {
			return err
		}
	}
	return nil
}
