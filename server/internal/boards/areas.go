package boards

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The areas Shared and Personal (#879, IA-029, ALR-101). A move between them changes who sees the boards,
// so it recomputes their alert rule links, takes the rules out of a folder that becomes personal, and asks
// before it takes something from others or shows them what was private: all in the move's transaction, under its locks.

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

// answer is what the caller already said to the question of a move between the areas: confirm to one to Personal, shares,
// the number of boards that everybody will see, to one to Shared.
type answer struct {
	confirm bool
	shares  *int64
}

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

// areaMove is a folder's move to the other area: by whom, the ids of the roots of Shared and of the mover's Personal, the folder's own
// new path, whether that is in Personal, and then the ways that the folders had in Shared.
type areaMove struct {
	by         core.Actor
	root, mine uuid.UUID
	path       string
	personal   bool
	left       map[uuid.UUID]string
}

// moveArea is the rest of a folder's move to the other area, once the rows of its folders have their new
// paths, and so their new owner. It returns the patch of the audit event: the
// areas and the uids of the boards and rules, no title and no personal folder.
func (s *Service) moveArea(ctx context.Context, tx *store.OrgTx, m areaMove, a answer) ([]map[string]any, error) {
	personal := m.personal
	folders, err := tx.SubtreeFolders(ctx, m.path)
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
		if err := tx.RefileRules(ctx, ids, m.root); err != nil {
			return nil, err
		}
	}
	if !personal && m.by.Viewer() != core.LocalPrincipalID {
		if boards, err = stayBehind(ctx, tx, boards, m.mine); err != nil {
			return nil, err
		}
	}
	if err := s.moveBoards(ctx, tx, boards, rules, personal, a); err != nil {
		return nil, err
	}
	if personal {
		err = moved(ctx, tx, m.by, false, true, boards, folderOf(m.left), func(store.MovedBoard) string { return "" })
	} else {
		err = shared(ctx, tx, m.by, folders, boards)
	}
	if err != nil {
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

// stayBehind puts the boards that were deleted in private at the top of the area that their folder leaves, the folder mine, and returns the others:
// in Shared nobody would see them, and nobody could bring them back (T11-031).
func stayBehind(ctx context.Context, tx *store.OrgTx, boards []store.MovedBoard, mine uuid.UUID) ([]store.MovedBoard, error) {
	var dead []uuid.UUID
	for _, b := range boards {
		if !b.Live {
			dead = append(dead, b.ID)
		}
	}
	if dead == nil {
		return boards, nil
	}
	kept, err := tx.KeepPrivateDeleted(ctx, dead, mine)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(boards, func(b store.MovedBoard) bool { return kept[b.ID] }), nil
}

// shared writes the moves of the live boards of folders that have come from a Personal area to Shared. A deleted one gets none: the event says that
// its version was there for everybody to see, and it never was.
func shared(ctx context.Context, tx *store.OrgTx, by core.Actor, folders []uuid.UUID, boards []store.MovedBoard) error {
	ways, err := tx.FolderWays(ctx, folders)
	if err != nil {
		return err
	}
	live := make([]store.MovedBoard, 0, len(boards))
	for _, b := range boards {
		if b.Live {
			live = append(live, b)
		}
	}
	return moved(ctx, tx, by, true, false, live, func(store.MovedBoard) string { return "" }, folderOf(ways))
}

// moveBoards is what follows for boards whose rows the transaction holds and whose folder is now in the
// other area: under their link locks it asks, records the first shared versions and recomputes the links. filed is the rules
// that were filed in the folder, deleted ones too, which nobody needs to be asked about.
func (s *Service) moveBoards(ctx context.Context, tx *store.OrgTx, boards []store.MovedBoard, filed []core.RuleAuthzRef, personal bool, a answer) error {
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
	if personal && !a.confirm {
		if ask.links, err = tx.LinkedRules(ctx, uids); err != nil {
			return err
		}
		for _, r := range filed {
			if !r.Deleted {
				ask.filed = append(ask.filed, r)
			}
		}
		// Once people sign in, a move to Personal takes the boards from everybody else.
		private, err := tx.SignInOn(ctx)
		if err != nil {
			return err
		}
		if private || len(ask.links)+len(ask.filed) > 0 {
			return ask
		}
	}
	if !personal {
		// Once people sign in, a move to Shared shows what only its owner saw. The caller names what they agreed to show: a
		// client may have read the tree before a folder was shared, or before a board came into it.
		if a.shares == nil || *a.shares != ask.boards {
			private, err := tx.SignInOn(ctx)
			if err != nil {
				return err
			}
			if private {
				return &core.MoveShareError{Boards: ask.boards}
			}
		}
		if err := tx.ShareBoards(ctx, ids); err != nil {
			return err
		}
	}
	return s.relink(ctx, tx, locks, uids)
}

// The areas of people who can't move their boards themselves (#60 part E): everybody's before sign-in, and that of somebody
// who has left. Each is the part of a larger change, in its transaction.

const (
	localAreaTitle = "Personal, before sign-in"
	// leaverNameMax keeps a folder's title, with a number after it, within core.FolderTitleMax.
	leaverNameMax = 85
)

// ShareLocalArea makes the area that everybody shares before sign-in an ordinary folder in Shared, with all it holds; false when
// there is none. Alert rules find its boards again. Their versions and import records stay everybody's, since they
// were never private: shared_version isn't touched.
func (s *Service) ShareLocalArea(ctx context.Context, tx *store.OrgTx) (core.AreaShared, bool, error) {
	if err := tx.LockFolderTree(ctx); err != nil {
		return core.AreaShared{}, false, err
	}
	a, ok, err := tx.ShareLocalArea(ctx, localAreaTitle)
	if err != nil || !ok {
		return core.AreaShared{}, false, err
	}
	out, err := s.areaShared(ctx, tx, a, nil)
	return out, err == nil, err
}

// ShareLeaver moves the Personal area of a disabled user to Shared, as the folder "From ‹name›". What was written before the
// move stays private, as in any move to Shared; the move of each live board is by whom it is asked. What she deleted goes along, since the area itself goes:
// nobody sees it there.
func (s *Service) ShareLeaver(ctx context.Context, tx *store.OrgTx, by core.Actor, u core.User) (core.AreaShared, error) {
	if err := tx.LockFolderTree(ctx); err != nil {
		return core.AreaShared{}, err
	}
	name := []rune(u.Name)
	a, ok, err := tx.ShareLeaverArea(ctx, u.ID, "From "+strings.TrimSpace(string(name[:min(len(name), leaverNameMax)])))
	if err != nil || !ok {
		return core.AreaShared{}, err
	}
	return s.areaShared(ctx, tx, a, &by)
}

// DeleteLeaver deletes the boards and folders in the Personal area of a disabled user. No alert rule knows them (ALR-101).
func (s *Service) DeleteLeaver(ctx context.Context, tx *store.OrgTx, u core.User) (int64, error) {
	if err := tx.LockFolderTree(ctx); err != nil {
		return 0, err
	}
	n, _, err := tx.DeleteLeaverArea(ctx, u.ID)
	return n, err
}

// areaShared is what follows once an area's folders are shared, as after any move between the areas: one by somebody, of an area that was
// private, unless by is nil.
func (s *Service) areaShared(ctx context.Context, tx *store.OrgTx, a store.SharedArea, by *core.Actor) (core.AreaShared, error) {
	folders, err := tx.SubtreeFolders(ctx, a.Path)
	if err != nil {
		return core.AreaShared{}, err
	}
	boards, err := tx.BoardsForMove(ctx, folders)
	if err != nil {
		return core.AreaShared{}, err
	}
	out := core.AreaShared{Folder: strings.Trim(a.Path, "/"), Title: a.Title}
	ids, dead, uids := make([]uuid.UUID, 0, len(boards)), []string{}, make([]string, 0, len(boards))
	for _, b := range boards {
		ids = append(ids, b.ID)
		if b.Live {
			out.Boards++
			uids = append(uids, b.UID)
		} else {
			dead = append(dead, b.UID)
		}
	}
	// A deleted board needs a lock only for the rules that link to it. Without this, boards that were deleted long ago, and that
	// nobody can move or remove, could keep an area from ever being shared.
	if dead, err = tx.LinkedBoards(ctx, dead); err != nil {
		return core.AreaShared{}, err
	}
	if uids = append(uids, dead...); len(uids) > s.moveMax {
		return core.AreaShared{}, refuse("", core.FolderMoveTooLarge)
	}
	locks, err := tx.LockLinkBoards(ctx, uids)
	if err != nil {
		return core.AreaShared{}, err
	}
	if by != nil {
		if err := tx.ShareBoards(ctx, ids); err != nil {
			return core.AreaShared{}, err
		}
		if err := shared(ctx, tx, *by, folders, boards); err != nil {
			return core.AreaShared{}, err
		}
	}
	return out, s.relink(ctx, tx, locks, uids)
}

// relink recomputes the states of the alert rule links to boards that have changed area; the caller holds their link locks.
func (s *Service) relink(ctx context.Context, tx *store.OrgTx, locks store.LinkLocks, uids []string) error {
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
