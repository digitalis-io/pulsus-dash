package boards

import (
	"context"
	"slices"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The history of a board (#990, SRF-023). Who sees what of it the statements decide (T11-031). Specs are read afterwards, outside their transaction (T11-030).

var _ core.BoardHistory = (*Service)(nil)

// historyFactsMax is the bytes of specs that one list reads for facts that are missing.
const historyFactsMax = 4 << 20

// shown runs f for a board whose history the caller may see, in one snapshot.
func (s *Service) shown(ctx context.Context, rc *core.RequestCtx, uid string, f func(ctx context.Context, tx *store.OrgTx, b store.HistoryBoard) error) error {
	edits, err := s.authz.BoardAllowed(ctx, rc, core.PermBoardWrite, uid)
	if err != nil {
		return err
	}
	return s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		b, err := tx.HistoryBoard(ctx, rc.Actor.Viewer(), uid, edits)
		if err != nil {
			return err
		}
		return f(ctx, tx, b)
	})
}

// ListBoardVersions implements core.BoardHistory.
func (s *Service) ListBoardVersions(ctx context.Context, rc *core.RequestCtx, uid string, before int64, limit int) (core.BoardHistoryPage, error) {
	var out core.BoardHistoryPage
	var board uuid.UUID
	var vs []store.ShownVersion
	err := s.shown(ctx, rc, uid, func(ctx context.Context, tx *store.OrgTx, b store.HistoryBoard) error {
		out.Board, board = b.HistoryBoard, b.ID
		var err error
		if vs, out.More, err = tx.BoardVersions(ctx, rc.Actor.Viewer(), b.ID, before, limit); err != nil {
			return err
		}
		from := int64(0)
		if out.More {
			from = vs[len(vs)-1].Version
		}
		out.Events, err = tx.BoardEvents(ctx, rc.Actor.Viewer(), b.ID, from, before)
		return err
	})
	if err != nil {
		return core.BoardHistoryPage{}, err
	}
	out.Items, err = s.withFacts(ctx, rc, board, vs)
	return out, err
}

// withFacts is the versions with what each changed, as far as it may be told: as it was kept, or worked out when it is missing or by older rules. That reads specs of the database only, those of the
// newest first and factsMax bytes at most; the others stay without (T11-030).
func (s *Service) withFacts(ctx context.Context, rc *core.RequestCtx, board uuid.UUID, vs []store.ShownVersion) ([]core.BoardVersionInfo, error) {
	out := make([]core.BoardVersionInfo, 0, len(vs))
	var missing []int
	for i, v := range vs {
		kept, ok := spec.DecodeChanges(v.Changes)
		v.Changes = nil
		switch {
		case !v.AfterShown || v.Bare:
		case ok:
			raw, err := spec.Canonical(kept)
			if err != nil {
				return nil, err
			}
			v.Changes = raw
		default:
			missing = append(missing, i)
		}
		out = append(out, v.BoardVersionInfo)
	}
	if missing == nil {
		return out, nil
	}
	return out, s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		read := 0
		specs := map[int64]store.StoredSpec{}
		for _, i := range missing {
			n := out[i].Version
			for _, m := range []int64{n, n - 1} {
				if _, ok := specs[m]; ok {
					continue
				}
				if read >= s.factsMax {
					return nil
				}
				got, err := tx.BoardVersionSpecs(ctx, rc.Actor.Viewer(), board, []int64{m})
				if err != nil {
					return err
				}
				st, ok := got[m]
				if !ok {
					return nil // the board went out of sight
				}
				read += len(st.Spec)
				specs[m] = st
			}
			var err error
			if out[i].Changes, err = s.changed(specs[n-1], specs[n]); err != nil {
				return err
			}
			delete(specs, n)
		}
		return nil
	})
}

// changed is the facts from one stored spec to the next, nil when that one can't be read.
func (s *Service) changed(from, to store.StoredSpec) ([]byte, error) {
	b, why, err := s.decode(to, true)
	if err != nil || why != "" {
		return nil, err
	}
	a, why, err := s.decode(from, true)
	switch {
	case err != nil:
		return nil, err
	case why != "":
		return spec.Canonical(spec.UnreadableChanges())
	}
	return spec.Canonical(spec.Changes(a, b))
}

// read is the versions of a board that the caller may see, every one of them or core.ErrNotFound, with their specs.
func (s *Service) read(ctx context.Context, rc *core.RequestCtx, uid string, versions ...int64) (store.HistoryBoard, map[int64]store.ShownVersion, map[int64]store.StoredSpec, error) {
	slices.Sort(versions)
	versions = slices.Compact(versions)
	var board store.HistoryBoard
	var vs map[int64]store.ShownVersion
	err := s.shown(ctx, rc, uid, func(ctx context.Context, tx *store.OrgTx, b store.HistoryBoard) error {
		board = b
		var err error
		if vs, err = tx.BoardVersionsOf(ctx, rc.Actor.Viewer(), b.ID, versions); err != nil {
			return err
		}
		if len(vs) < len(versions) {
			return core.ErrNotFound
		}
		return nil
	})
	if err != nil {
		return store.HistoryBoard{}, nil, nil, err
	}
	specs, err := s.specs.Read(ctx, rc, board.ID, versions)
	return board, vs, specs, err
}

// GetBoardVersion implements core.BoardHistory.
func (s *Service) GetBoardVersion(ctx context.Context, rc *core.RequestCtx, uid string, version int64) (core.BoardVersion, error) {
	board, vs, specs, err := s.read(ctx, rc, uid, version)
	if err != nil {
		return core.BoardVersion{}, err
	}
	info, err := s.withFacts(ctx, rc, board.ID, []store.ShownVersion{vs[version]})
	if err != nil {
		return core.BoardVersion{}, err
	}
	out := core.BoardVersion{BoardVersionInfo: info[0]}
	st, ok := specs[version]
	b, why, err := s.decode(st, ok)
	if err != nil || why != "" {
		out.Unreadable = why
		return out, err
	}
	out.Spec, err = spec.Canonical(b)
	return out, err
}

// DiffBoardVersions implements core.BoardHistory.
func (s *Service) DiffBoardVersions(ctx context.Context, rc *core.RequestCtx, uid string, from, to int64) (core.BoardDiff, error) {
	_, _, specs, err := s.read(ctx, rc, uid, from, to)
	if err != nil {
		return core.BoardDiff{}, err
	}
	var boards [2]spec.Board
	var canon [2][]byte
	for i, n := range []int64{from, to} {
		st, ok := specs[n]
		var why string
		if boards[i], why, err = s.decode(st, ok); err != nil {
			return core.BoardDiff{}, err
		}
		if why != "" {
			return core.BoardDiff{}, &core.VersionUnreadableError{Why: why, Version: n}
		}
		if canon[i], err = spec.Canonical(boards[i]); err != nil {
			return core.BoardDiff{}, err
		}
	}
	out := core.BoardDiff{From: from, To: to}
	if out.Changes, err = spec.Canonical(spec.ChangeList{Items: spec.AllChanges(boards[0], boards[1])}); err != nil {
		return core.BoardDiff{}, err
	}
	out.Patch, err = spec.Diff(canon[0], canon[1])
	return out, err
}
