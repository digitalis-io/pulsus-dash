package rules

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The rule filter options (#529 §3.3): the boards, teams or folders of the readable rules, in keyset
// pages. The SQL keeps the values of the rules in the caller's readable set; each value is then
// kept only while one of the rules carrying it passes the read check as this snapshot saw it
// (#530), and a board only while the caller holds board.read on it (T16-036).

// contributorBatch is how many further contributors of an option are re-checked at a time when its
// first three all fail.
const contributorBatch = 50

// RuleFilterOptions implements core.AlertRules (#529): at most q.Limit (1…50) options strictly
// after q.After, read in one READ ONLY snapshot under the caller's deadline: the route starts one
// core.RuleOptionsDeadline before it asks for the readable set, so it covers that call, the
// transaction, every page and every authoriser call. A ctx without a deadline (another caller) is
// given core.RuleOptionsDeadline here; no second, later deadline is started. Each statement also
// keeps the list's statement timeout. A restricted
// data scope is core.ErrScopeDenied, as for the list; an authoriser error fails the whole read.
// next is the key of the last option returned, set only when a further kept option exists: the
// options dropped after it are read (and dropped) again by the next page, and none kept is
// skipped.
func (s *Service) RuleFilterOptions(ctx context.Context, rc *core.RequestCtx, q core.RuleOptionsQuery) ([]core.RuleOption, *core.RuleOptionCursor, error) {
	full, _, err := rc.Scope.AnnotationScope()
	if err != nil || !full {
		return nil, nil, core.ErrScopeDenied
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, core.RuleOptionsDeadline)
		defer cancel()
	}
	limit := min(max(q.Limit, 1), core.RuleOptionsMax)
	check := authz.ReadFilter(s.authz)
	var kept []core.RuleOption
	scanned := 0
	err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, listStatementTimeout); err != nil {
			return err
		}
		kept, scanned = kept[:0], 0
		page := q
		for {
			rows, err := tx.RuleFilterOptions(ctx, page, limit+1)
			if err != nil {
				return err
			}
			scanned += len(rows)
			allowed, err := allowedRefs(ctx, rc, check, rows)
			if err != nil {
				return err
			}
			for _, row := range rows {
				page.After = &core.RuleOptionCursor{Sort: row.Sort, Value: row.Value}
				keep, err := s.optionKept(ctx, rc, tx, q, row, allowed, check)
				if err != nil {
					return err
				}
				if keep {
					kept = append(kept, row)
					if len(kept) > limit {
						return nil
					}
				}
			}
			if len(rows) <= limit {
				return nil
			}
		}
	})
	if err == nil {
		// An authoriser that ignored the deadline still fails the read once it has passed.
		err = ctx.Err()
	}
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, nil, fmt.Errorf("rules: filter options past their deadline: %w", context.DeadlineExceeded)
		}
		return nil, nil, err
	}
	items := kept[:min(limit, len(kept))]
	var next *core.RuleOptionCursor
	if len(kept) > limit {
		last := items[limit-1]
		next = &core.RuleOptionCursor{Sort: last.Sort, Value: last.Value}
	}
	s.logger.DebugContext(ctx, "rule filter options", "field", string(q.Field), "scanned", scanned, "returned", len(items),
		"more", next != nil, "request_id", rc.RequestID)
	return items, next, nil
}

// allowedRefs is the ids of the rows' refs the read check keeps, asked in one call.
func allowedRefs(ctx context.Context, rc *core.RequestCtx, check core.RuleReadFilter, rows []core.RuleOption) (map[uuid.UUID]bool, error) {
	var refs []core.RuleAuthzRef
	for _, r := range rows {
		refs = append(refs, r.Refs...)
	}
	out := map[uuid.UUID]bool{}
	if len(refs) == 0 {
		return out, nil
	}
	ok, err := check(ctx, rc, refs)
	if err != nil {
		return nil, authzFailed(err)
	}
	for _, id := range ok {
		out[id] = true
	}
	return out, nil
}

// optionKept reports whether an option stays: one of its rules passes the read check (its first
// three from allowed; when all three fail, its further contributors by id, batch by batch), and,
// for a board, the caller holds board.read on it.
func (s *Service) optionKept(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, q core.RuleOptionsQuery, row core.RuleOption,
	allowed map[uuid.UUID]bool, check core.RuleReadFilter) (bool, error) {
	readable := false
	for _, r := range row.Refs {
		if allowed[r.ID] {
			readable = true
			break
		}
	}
	// Fewer than three refs are every contributor; three that all fail may hide a readable fourth.
	if !readable && len(row.Refs) == 3 {
		var err error
		if readable, err = moreContributors(ctx, rc, tx, q, row, check); err != nil {
			return false, err
		}
	}
	if !readable || q.Field != core.RuleOptionBoard {
		return readable, nil
	}
	ok, err := s.authz.BoardAllowed(ctx, rc, core.PermBoardRead, row.Value)
	if err != nil {
		return false, authzFailed(err)
	}
	return ok, nil
}

// moreContributors re-checks the option's contributors after its last ref, contributorBatch at a
// time, until one passes or none remain.
func moreContributors(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, q core.RuleOptionsQuery, row core.RuleOption,
	check core.RuleReadFilter) (bool, error) {
	after := row.Refs[len(row.Refs)-1].ID
	for {
		refs, err := tx.OptionContributors(ctx, q, row.Value, after, contributorBatch)
		if err != nil {
			return false, err
		}
		if len(refs) == 0 {
			return false, nil
		}
		ok, err := check(ctx, rc, refs)
		if err != nil {
			return false, authzFailed(err)
		}
		if len(ok) > 0 {
			return true, nil
		}
		if len(refs) < contributorBatch {
			return false, nil
		}
		after = refs[len(refs)-1].ID
	}
}

// boardFilterAllowed checks the list's board filter (#529 §3.3): a live board of the organisation
// has the uid, in this snapshot, and the caller holds board.read on it. False answers the empty
// list, as an unknown board does.
func (s *Service) boardFilterAllowed(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, board string) (bool, error) {
	live, err := tx.BoardLive(ctx, board)
	if err != nil || !live {
		return false, err
	}
	ok, err := s.authz.BoardAllowed(ctx, rc, core.PermBoardRead, board)
	if err != nil {
		return false, fmt.Errorf("rules: authorise the board filter: %w", err)
	}
	return ok, nil
}
