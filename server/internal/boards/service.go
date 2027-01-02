// Package boards is the boards service (plan #61 §3.6, §4.1): boards as versioned documents in
// Postgres, saved with optimistic concurrency (T11-005), an immutable version per change and one
// hash-chained audit event per write in the same transaction (T11-006, T11-017), plus the starred
// and recent boards of the principal. A create, a save that moves the head and a delete
// recompute the alert rule link rows of the board in the same transaction (T16-032, #579).
//
// Every method answers for the caller (rc.Actor.Viewer()): a board or folder in another person's Personal area
// is one that doesn't exist (#879, IA-029).
package boards

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// uidAttempts bounds the retries of CreateBoard when a new uid is taken.
const uidAttempts = 5

// Recent list bounds (the gateway clamps first).
const (
	recentMin = 1
	recentMax = 50
)

// errNoFreeUID is returned when uidAttempts fresh uids were all taken.
var errNoFreeUID = errors.New("boards: no free uid")

// Service implements core.Boards over the store.
type Service struct {
	db     *store.Db
	now    func() time.Time
	newUID func() (string, error)
	// schemaMax is the newest board schema version the service reads: spec.BoardSchemaVersion,
	// or the previous release's in the test that proves its refusal of a newer row (§4.7).
	schemaMax int64
	logger    *slog.Logger
	// authz answers which of the rules a move is about the caller may read (#879).
	authz core.Authorizer
	// moveMax is areaMoveMax, and factsMax historyFactsMax; the tests lower them.
	moveMax, factsMax int
	// specs is where the specs of versions are read, for what shows or compares them (T11-030).
	specs versionSpecs
	// afterRepair runs between the repair and the list transactions of ListBoards (tests only).
	afterRepair func()
	// afterInsert runs in CreateBoard's transaction after the board's insert, before its link
	// rows are recomputed (tests only, #579).
	afterInsert func()
}

var _ core.Boards = (*Service)(nil)

// Options are a service's options: Authz, nil for authz.Roles.
type Options struct{ Authz core.Authorizer }

// New returns the service over db (the pulsus_app pool); a nil logger discards.
func New(db *store.Db, logger *slog.Logger) *Service { return NewWith(db, logger, Options{}) }

// NewWith is New with options.
func NewWith(db *store.Db, logger *slog.Logger, o Options) *Service {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return &Service{db: db, now: time.Now, newUID: NewUID, schemaMax: spec.BoardSchemaVersion, logger: logger,
		authz: authz.Or(o.Authz), moveMax: areaMoveMax, factsMax: historyFactsMax, specs: dbSpecs{db}}
}

// toBoard converts a head into the API's board: the spec upcast to the current version and in
// canonical form (T11 §4.0: upcast on read, persisted on the next write).
func (s *Service) toBoard(h store.BoardHead) (core.Board, error) {
	b, err := spec.DecodeBoardUpTo(h.Spec, h.SchemaVersion, s.schemaMax)
	if err != nil {
		return core.Board{}, err
	}
	canon, err := spec.Canonical(b)
	if err != nil {
		return core.Board{}, err
	}
	return core.Board{
		BoardSummary:  core.BoardSummary{UID: h.UID, Title: h.Title, Version: h.Version, UpdatedAt: h.UpdatedAt, UpdatedBy: h.Author},
		ETag:          h.ETag,
		SchemaVersion: spec.BoardSchemaVersion,
		Spec:          canon,
	}, nil
}

// event is an audit event of the board or folder subject, which has the uid, or had it until now. version is the version of a board that the
// change made, 0 for none.
func (s *Service) event(rc *core.RequestCtx, action, uid string, subject uuid.UUID, version int64, diff []byte) (core.AuditEvent, error) {
	id, err := core.NewID()
	if err != nil {
		return core.AuditEvent{}, fmt.Errorf("boards: new audit id: %w", err)
	}
	return core.AuditEvent{ID: id, At: s.now(), Actor: rc.Actor, Action: action, ResourceKind: "board",
		ResourceID: uid, RequestID: rc.RequestID, Diff: diff, Subject: subject, Version: version}, nil
}

// ListBoards returns at most 1000 boards the caller may see and that match f, whether more matched,
// and how many live boards they may see have tags not yet known (T24-029, plan #215 §4). It runs two
// transactions on the request's context: first a bounded repair of stale tag caches, committed on
// its own, whose failure is logged (SQLSTATE only) and never fails the list; then the list itself,
// one statement. Cancelling ctx stops either; the list then returns the context's error.
func (s *Service) ListBoards(ctx context.Context, rc *core.RequestCtx, f core.BoardFilter) (core.BoardPage, error) {
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := tx.RepairBoardTags(ctx)
		return err
	})
	if err != nil && ctx.Err() == nil {
		s.logger.WarnContext(ctx, "boards: tag repair failed", "op", "repair_tags", "sqlstate", store.SQLState(err), "request_id", rc.RequestID)
	}
	if s.afterRepair != nil {
		s.afterRepair()
	}
	var p core.BoardPage
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		p.Items, p.Truncated, p.TagsStale, err = tx.ListBoards(ctx, rc.Actor.Viewer(), f)
		return err
	})
	if err != nil {
		return core.BoardPage{}, err
	}
	return p, nil
}

// SharedPromQueries are the PromQL texts of the organisation's shared boards. It takes no caller: a Personal board
// never counts, not even its owner's (T07-036).
func (s *Service) SharedPromQueries(ctx context.Context, org core.OrgID) ([]core.BoardQuery, error) {
	return s.sharedQueries(ctx, org, "promql")
}

// SharedLogQueries is SharedPromQueries for the LogQL texts (T07-042).
func (s *Service) SharedLogQueries(ctx context.Context, org core.OrgID) ([]core.BoardQuery, error) {
	return s.sharedQueries(ctx, org, "logql")
}

func (s *Service) sharedQueries(ctx context.Context, org core.OrgID, lang string) (out []core.BoardQuery, err error) {
	err = s.db.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		out, err = tx.SharedQueries(ctx, lang)
		return err
	})
	return out, err
}

// GetBoard returns a live board, or core.ErrNotFound.
func (s *Service) GetBoard(ctx context.Context, rc *core.RequestCtx, uid string) (core.Board, error) {
	var b core.Board
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		h, err := tx.BoardHead(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		b, err = s.toBoard(h)
		return err
	})
	return b, err
}

// CreateBoard validates spec, its clock zones included (spec.ParseNewBoard), and writes the board at
// version 1 in the organisation's root folder, with a board.create audit event whose diff adds the
// whole spec; in the Personal area it has no diff.
func (s *Service) CreateBoard(ctx context.Context, rc *core.RequestCtx, raw []byte) (core.Board, error) {
	return s.CreateBoardIn(ctx, rc, raw, core.RootFolder)
}

// CreateBoardIn is CreateBoard in a folder; one that doesn't exist is a *core.FolderError at /folder.
func (s *Service) CreateBoardIn(ctx context.Context, rc *core.RequestCtx, raw []byte, in string) (core.Board, error) {
	return s.create(ctx, rc, raw, in, "", nil)
}

// freedBoard is a deleted board that gave its uid up, its id, and whether it is in a Personal area.
type freedBoard struct {
	store.FreedBoard
	id       uuid.UUID
	personal bool
}

// CreateBoardAs implements core.Folders.
func (s *Service) CreateBoardAs(ctx context.Context, rc *core.RequestCtx, raw []byte, in, uid string) (core.Board, error) {
	return s.create(ctx, rc, raw, in, uid, nil)
}

// insertBoard inserts the board's head under asked, or under a uid it makes when that is "", and returns the uid and, when a
// deleted board gave the uid up for it, that board. The caller audits that: the link locks come before the audit chain.
func (s *Service) insertBoard(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, id, folder uuid.UUID, b spec.Board, asked string) (string, *freedBoard, error) {
	etag := int64(1)
	var freed *freedBoard
	for range uidAttempts {
		fresh, err := s.newUID()
		if err != nil {
			return "", nil, err
		}
		uid := asked
		if asked == "" {
			uid = fresh
		}
		ok, err := tx.InsertBoard(ctx, id, uid, folder, b.Title, b.Tags, etag)
		switch {
		case err != nil:
			return "", nil, err
		case ok:
			return uid, freed, nil
		case asked == "":
			continue
		}
		have, err := tx.BoardOfUID(ctx, rc.Actor.Viewer(), uid)
		switch {
		case errors.Is(err, core.ErrNotFound):
			return "", nil, &core.UIDTakenError{}
		case err != nil:
			return "", nil, err
		case !have.Deleted:
			return "", nil, &core.UIDTakenError{UID: uid}
		}
		f, err := tx.FreeBoardUID(ctx, have.ID, uid, fresh)
		if errors.Is(err, core.ErrNotFound) {
			continue // another create took it while this one waited
		}
		if err != nil {
			return "", nil, err
		}
		// A page that still shows the deleted board has its ETag, and must not save over the new one.
		freed, etag = &freedBoard{f, have.ID, have.Personal}, f.ETag+1
	}
	return "", nil, errNoFreeUID
}

// create is CreateBoardIn, under asked unless that is "", of an import when i is set (#888).
func (s *Service) create(ctx context.Context, rc *core.RequestCtx, raw []byte, in, asked string, i *core.BoardImport) (core.Board, error) {
	b, err := spec.ParseNewBoard(raw)
	if err != nil {
		return core.Board{}, err
	}
	canon, err := spec.Canonical(b)
	if err != nil {
		return core.Board{}, err
	}
	hash := spec.ContentHash(canon)
	diff, err := spec.Diff(nil, canon)
	if err != nil {
		return core.Board{}, err
	}
	var out core.Board
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if i != nil {
			if err := tx.LockImportKey(ctx, i.Key); err != nil {
				return err
			}
		}
		folder, personal, err := s.boardFolder(ctx, tx, rc.Actor.Viewer(), in)
		if err != nil {
			return err
		}
		if err := s.unimported(ctx, tx, rc, i, personal); err != nil {
			return err
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("boards: new board id: %w", err)
		}
		uid, freed, err := s.insertBoard(ctx, tx, rc, id, folder, b, asked)
		if err != nil {
			return err
		}
		if err := tx.InsertBoardVersion(ctx, store.NewBoardVersion{BoardID: id, Version: 1, SchemaVersion: spec.BoardSchemaVersion,
			Spec: canon, ContentHash: hash[:], Author: rc.Actor, Source: sourceOf(i)}); err != nil {
			return err
		}
		if i != nil {
			if err := tx.InsertBoardImport(ctx, id, 1, *i); err != nil {
				return err
			}
		}
		if s.afterInsert != nil {
			s.afterInsert()
		}
		// A rule may have linked this uid before the board existed (boardMissing): its rows are
		// recomputed under the uid's link lock, which serialises the two (#579 §4). Links to a deleted board of the
		// uid stay with that one.
		locks, err := tx.LockLinkBoards(ctx, []string{uid})
		if err != nil {
			return err
		}
		if freed != nil && !freed.LinksGone {
			// Deleted before migration 52: nobody knows which links are older than the deletion, so none binds.
			if err := tx.MarkGoneLinks(ctx, uid, uuid.Nil); err != nil {
				return err
			}
		}
		if err := linkstate.RecomputeLocked(ctx, tx, locks, uid); err != nil {
			return err
		}
		if freed != nil {
			if err := s.change(ctx, tx, rc, "board", "board.uid.free", uid, freed.id, unless(freed.personal, replaced("/uid", uid, freed.UID))...); err != nil {
				return err
			}
		}
		told, err := spec.PatchWith(diff, map[string]any{"op": "add", "path": "/folder", "value": in}) // as board.move has it
		if err != nil {
			return err
		}
		ev, err := s.event(rc, "board.create", uid, id, 1, unless(personal, told))
		if err != nil {
			return err
		}
		if _, err := tx.AppendAudit(ctx, ev); err != nil {
			return err
		}
		h, err := tx.BoardHead(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		out, err = s.toBoard(h)
		return err
	})
	if err != nil {
		return core.Board{}, err
	}
	return out, nil
}

// SaveBoard saves spec as the next version when ifMatch equals the board's ETag (plan #61 §4.1),
// keeps what changed beside it (ADR-0104), and recomputes the board's link rows (#579). An unchanged spec is a no-op (Changed false); a stale ifMatch is a *core.ConflictError with the
// current head; a spec stored by a newer server is spec.ErrSchemaTooNew and nothing is written. A
// clock zone the head does not hold must exist in this build (spec.Board.CheckZones, T24-003); one
// the head holds is kept even if this build no longer knows it.
func (s *Service) SaveBoard(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, raw []byte, message string) (core.SaveResult, error) {
	return s.save(ctx, rc, uid, ifMatch, raw, message, saveAs{})
}

// saveAs is what a save is besides one: an import (#888), or a restore (#990), or neither.
type saveAs struct {
	imported *core.BoardImport
	restored *restoring
}

// save is SaveBoard, of an import or a restore when as says so.
func (s *Service) save(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, raw []byte, message string, as saveAs) (core.SaveResult, error) {
	i, source, action, restoredFrom := as.imported, sourceOf(as.imported), "board.update", int64(0)
	if r := as.restored; r != nil {
		source, action, restoredFrom = sourceRestore, "board.restore", r.version
	}
	b, err := spec.ParseBoard(raw)
	if err != nil {
		return core.SaveResult{}, err
	}
	canon, err := spec.Canonical(b)
	if err != nil {
		return core.SaveResult{}, err
	}
	hash := spec.ContentHash(canon)
	var res core.SaveResult
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		at, err := tx.LockBoard(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		head, err := tx.BoardHead(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		if r := as.restored; r != nil {
			done, err := s.restorable(ctx, tx, rc, at, head, *r, canon)
			if err != nil {
				return err
			}
			if done {
				res.Board, err = s.toBoard(head)
				return err
			}
		}
		if at.ETag != ifMatch {
			cur, err := s.toBoard(head)
			if err != nil {
				return err
			}
			return &core.ConflictError{Current: cur}
		}
		if i != nil {
			if err := s.replaceable(ctx, tx, rc, head, i.Key); err != nil {
				return err
			}
		}
		old, err := spec.DecodeBoardUpTo(head.Spec, head.SchemaVersion, s.schemaMax)
		if err != nil {
			return err
		}
		if err := b.CheckZones(old.Zones()); err != nil {
			return err
		}
		if bytes.Equal(hash[:], head.ContentHash) {
			res.Board, err = s.toBoard(head)
			return err
		}
		oldCanon, err := spec.Canonical(old)
		if err != nil {
			return err
		}
		diff, err := spec.Diff(oldCanon, canon)
		if err != nil {
			return err
		}
		changes, err := facts(old, b)
		if err != nil {
			return err
		}
		next := head.Version + 1
		if err := tx.InsertBoardVersion(ctx, store.NewBoardVersion{BoardID: at.ID, Version: next, SchemaVersion: spec.BoardSchemaVersion,
			Spec: canon, ContentHash: hash[:], Author: rc.Actor, Message: message, Source: source, Changes: changes, RestoredFrom: restoredFrom}); err != nil {
			return err
		}
		if i != nil {
			if err := tx.InsertBoardImport(ctx, at.ID, next, *i); err != nil {
				return err
			}
		}
		if err := tx.MoveBoardHead(ctx, at.ID, next, b.Title, b.Tags); err != nil {
			return err
		}
		if err := linkstate.RecomputeBoard(ctx, tx, uid); err != nil {
			return err
		}
		ev, err := s.event(rc, action, uid, at.ID, next, unless(at.Personal, diff))
		if err != nil {
			return err
		}
		if _, err := tx.AppendAudit(ctx, ev); err != nil {
			return err
		}
		h, err := tx.BoardHead(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		res.Board, err = s.toBoard(h)
		res.Changed = true
		return err
	})
	if err != nil {
		return core.SaveResult{}, err
	}
	return res, nil
}

// DeleteBoard soft-deletes a board when ifMatch equals its ETag, with a board.delete audit event and its own (T11-029);
// its link rows become unlinked · boardDeleted (#579), and no rule changes (T16-033).
func (s *Service) DeleteBoard(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64) error {
	return s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		at, err := tx.LockBoard(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		if at.ETag != ifMatch {
			head, err := tx.BoardHead(ctx, rc.Actor.Viewer(), uid)
			if err != nil {
				return err
			}
			cur, err := s.toBoard(head)
			if err != nil {
				return err
			}
			return &core.ConflictError{Current: cur}
		}
		if err := softDelete(ctx, tx, rc.Actor, at); err != nil {
			return err
		}
		locks, err := tx.LockLinkBoards(ctx, []string{uid})
		if err != nil {
			return err
		}
		if err := tx.MarkGoneLinks(ctx, uid, at.ID); err != nil {
			return err
		}
		if err := linkstate.RecomputeLocked(ctx, tx, locks, uid); err != nil {
			return err
		}
		ev, err := s.event(rc, "board.delete", uid, at.ID, 0, nil)
		if err != nil {
			return err
		}
		_, err = tx.AppendAudit(ctx, ev)
		return err
	})
}

// ListStarred returns at most 200 boards the principal starred and whether more exist.
func (s *Service) ListStarred(ctx context.Context, rc *core.RequestCtx) ([]core.BoardRef, bool, error) {
	var out []core.BoardRef
	var more bool
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, more, err = tx.ListStarred(ctx, rc.Actor.Viewer())
		return err
	})
	return out, more, err
}

// SetStarred stars or unstars a board for the principal. Starring an unknown or deleted board is
// core.ErrNotFound; unstarring one is a no-op.
func (s *Service) SetStarred(ctx context.Context, rc *core.RequestCtx, uid string, starred bool) error {
	return s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		id, err := tx.BoardID(ctx, rc.Actor.Viewer(), uid)
		if errors.Is(err, core.ErrNotFound) && !starred {
			return nil
		}
		if err != nil {
			return err
		}
		if starred {
			return tx.Star(ctx, rc.Actor.Viewer(), id)
		}
		return tx.Unstar(ctx, rc.Actor.Viewer(), id)
	})
}

// ListRecent returns the boards the principal viewed most recently, limit clamped to 1…50, and
// whether more exist.
func (s *Service) ListRecent(ctx context.Context, rc *core.RequestCtx, limit int) ([]core.BoardRef, bool, error) {
	limit = min(max(limit, recentMin), recentMax)
	var out []core.BoardRef
	var more bool
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, more, err = tx.ListRecent(ctx, rc.Actor.Viewer(), limit)
		return err
	})
	return out, more, err
}

// RecordView records that the principal viewed a live board, or returns core.ErrNotFound.
func (s *Service) RecordView(ctx context.Context, rc *core.RequestCtx, uid string, at *time.Time) error {
	return s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		id, err := tx.BoardID(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		return tx.RecordView(ctx, rc.Actor.Viewer(), id, at)
	})
}
