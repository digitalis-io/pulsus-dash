package rules

import (
	"context"
	"time"

	"github.com/google/uuid"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// exportTimeout bounds a whole export (#672 §4.2): the snapshot, every list page, every read
// check and the head read. Past it the export fails (503).
const exportTimeout = 20 * time.Second

// exportPage is the list page the export reads the matching rules in.
const exportPage = 200

// ExportRules returns the readable live rules matching f with their head specs (#672 §4.2,
// ALR-103): f.Limit and f.After are ignored. The rules are listed as ListRules lists them (the
// same filters, readable set and per-row re-check, a board filter only on a live board the caller
// may read), page by page, and their heads read, all in one READ ONLY snapshot with a 5 s
// statement timeout under a 20 s deadline. Past s.exportMax matches only their count is returned.
// Each spec is canonical at its rulespec.SchemaVersionOf; a head of a newer schema is
// rulespec.ErrSchemaTooNew. A restricted data scope is core.ErrScopeDenied (T16-023, as the list).
func (s *Service) ExportRules(ctx context.Context, rc *core.RequestCtx, f core.RuleFilter) (core.RuleExport, error) {
	full, _, err := rc.Scope.AnnotationScope()
	if err != nil || !full {
		return core.RuleExport{}, core.ErrScopeDenied
	}
	ctx, cancel := context.WithTimeout(ctx, exportTimeout)
	defer cancel()
	var out core.RuleExport
	err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		out = core.RuleExport{}
		if err := tx.SetStatementTimeout(ctx, listStatementTimeout); err != nil {
			return err
		}
		// A board filter names a live board the caller may read, or exports nothing (#529).
		if f.Board != "" {
			ok, err := s.boardFilterAllowed(ctx, rc, tx, f.Board)
			if err != nil || !ok {
				return err
			}
		}
		var ids []uuid.UUID
		count := 0
		page := f
		page.Limit, page.After = exportPage, nil
		for {
			raw, more, _, err := tx.ListRules(ctx, page)
			if err != nil {
				return err
			}
			var after *core.RuleCursor
			if len(raw) > 0 {
				after = &core.RuleCursor{At: raw[len(raw)-1].UpdatedAt, UID: raw[len(raw)-1].UID}
			}
			kept, err := recheck(ctx, rc, f.ReadCheck, raw)
			if err != nil {
				return err
			}
			for _, it := range kept {
				count++
				if count <= s.exportMax {
					ids = append(ids, it.Authz.ID)
				}
			}
			if !more || after == nil {
				break
			}
			page.After = after
		}
		out.Count = count
		if count > s.exportMax {
			return nil
		}
		heads, err := tx.ExportRuleHeads(ctx, ids)
		if err != nil {
			return err
		}
		out.Docs = make([]core.RuleExportDoc, 0, len(heads))
		for _, h := range heads {
			r, err := rulespec.Decode(h.Spec, h.SchemaVersion)
			if err != nil {
				return err
			}
			canon, err := rulespec.Canonical(r)
			if err != nil {
				return err
			}
			out.Docs = append(out.Docs, core.RuleExportDoc{UID: h.UID, Folder: h.Folder, Spec: canon})
		}
		return nil
	})
	if err != nil {
		return core.RuleExport{}, err
	}
	s.logger.InfoContext(ctx, "alert rules exported", "op", "export", "count", out.Count, "docs", len(out.Docs),
		"request_id", rc.RequestID)
	return out, nil
}
