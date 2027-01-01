package boards

import (
	"bytes"
	"context"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Restoring an earlier version (#990, SRF-023): a save of its spec with the checks of any save, once the caller's rights to it were asked again under the
// board's row lock.

// sourceRestore is the source of a version that was restored.
const sourceRestore = "restore"

// restoring is which version a save restores, of the board that it was read from, and whether everybody may see one that was written in private.
type restoring struct {
	board       uuid.UUID
	version     int64
	showPrivate bool
}

// earlier is a version that the caller may see of a live board, decoded: core.ErrNotFound, or a *core.VersionUnreadableError.
func (s *Service) earlier(ctx context.Context, rc *core.RequestCtx, uid string, version int64) (store.HistoryBoard, store.ShownVersion, spec.Board, error) {
	b, vs, specs, err := s.read(ctx, rc, uid, version)
	if err == nil && b.Deleted {
		err = core.ErrNotFound
	}
	if err != nil {
		return b, store.ShownVersion{}, spec.Board{}, err
	}
	st, ok := specs[version]
	to, err := s.readable(st, ok, version)
	return b, vs[version], to, err
}

// readable is decode, with a *core.VersionUnreadableError for what can't be read.
func (s *Service) readable(st store.StoredSpec, ok bool, version int64) (spec.Board, error) {
	b, why, err := s.decode(st, ok)
	if err == nil && why != "" {
		err = &core.VersionUnreadableError{Why: why, Version: version}
	}
	return b, err
}

// needsWord reports whether a restore of a version would show others what they haven't seen: it was written in private and never was live in Shared, and the
// board is where others can open it.
func needsWord(v store.ShownVersion, personal bool) bool { return v.Private && !v.WasLive && !personal }

// headBoard is the live version decoded, and whether it is already the board whose canonical spec is canon.
func (s *Service) headBoard(h store.BoardHead, canon []byte) (spec.Board, bool, error) {
	b, err := s.readable(store.StoredSpec{Spec: h.Spec, SchemaVersion: h.SchemaVersion}, true, h.Version)
	if err != nil {
		return b, false, err
	}
	have, err := spec.Canonical(b)
	return b, bytes.Equal(have, canon), err
}

// restorable says whether a restore may be saved, the board's row being held: the caller still sees the version of that board, and has agreed to show one that
// nobody else has seen. done: the board already is as the version, and nothing is left to do or to ask, whatever ETag was sent.
func (s *Service) restorable(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, at store.LockedBoard, head store.BoardHead, r restoring, canon []byte) (done bool, err error) {
	// Since the version was read the uid may have gone to another board.
	if at.ID != r.board {
		return false, core.ErrNotFound
	}
	vs, err := tx.BoardVersionsOf(ctx, rc.Actor.Viewer(), at.ID, []int64{r.version})
	if err != nil {
		return false, err
	}
	v, ok := vs[r.version]
	if !ok {
		return false, core.ErrNotFound
	}
	if _, done, err = s.headBoard(head, canon); err == nil && !done && needsWord(v, at.Personal) && !r.showPrivate {
		err = core.ErrVersionPrivate
	}
	return done, err
}

// RestoreBoardVersion implements core.BoardHistory.
func (s *Service) RestoreBoardVersion(ctx context.Context, rc *core.RequestCtx, uid string, version, ifMatch int64, r core.BoardRestore) (core.SaveResult, error) {
	b, _, to, err := s.earlier(ctx, rc, uid, version)
	if err != nil {
		return core.SaveResult{}, err
	}
	raw, err := spec.Canonical(to)
	if err != nil {
		return core.SaveResult{}, err
	}
	return s.save(ctx, rc, uid, ifMatch, raw, r.Message, saveAs{restored: &restoring{board: b.ID, version: version, showPrivate: r.ShowPrivate}})
}

// PreviewBoardRestore implements core.BoardHistory.
func (s *Service) PreviewBoardRestore(ctx context.Context, rc *core.RequestCtx, uid string, version int64) (core.BoardRestorePreview, error) {
	b, v, to, err := s.earlier(ctx, rc, uid, version)
	if err != nil {
		return core.BoardRestorePreview{}, err
	}
	canon, err := spec.Canonical(to)
	if err != nil {
		return core.BoardRestorePreview{}, err
	}
	out := core.BoardRestorePreview{Version: version}
	var effects []linkstate.Effect
	err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		head, err := tx.BoardHead(ctx, rc.Actor.Viewer(), uid)
		if err != nil {
			return err
		}
		if head.ID != b.ID {
			return core.ErrNotFound
		}
		now, same, err := s.headBoard(head, canon)
		if err != nil {
			return err
		}
		out.Same, out.Private = same, !same && needsWord(v, b.Personal)
		if out.Changes, err = spec.Canonical(spec.Changes(now, to)); err != nil {
			return err
		}
		effects, err = linkstate.Preview(ctx, tx, uid, to)
		return err
	})
	if err != nil {
		return core.BoardRestorePreview{}, err
	}
	// Who may read a rule is asked once the transaction is over: an authoriser may read the database itself.
	refs := make([]core.RuleAuthzRef, 0, len(effects))
	for _, e := range effects {
		refs = append(refs, e.Rule)
	}
	ids, err := authz.ReadFilter(s.authz)(ctx, rc, refs)
	if err != nil {
		return core.BoardRestorePreview{}, err
	}
	may := make(map[uuid.UUID]bool, len(ids))
	for _, id := range ids {
		may[id] = true
	}
	for _, e := range effects {
		if !may[e.Rule.ID] {
			out.RulesHidden = true
			continue
		}
		out.Rules = append(out.Rules, core.RestoredRule{UID: e.Rule.UID, Title: e.Title, State: e.State, Panel: e.PanelID, PanelTitle: e.PanelTitle, After: e.After.State, Reason: e.After.Reason})
	}
	return out, nil
}
