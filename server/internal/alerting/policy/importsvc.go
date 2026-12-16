package policy

import (
	"context"
	"errors"
	"fmt"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The import and export of the notification policy as YAML (#635 §3.3, §3.5).

// ImportOptions are an import's mode: a dry run writes nothing; a commit saves when IfMatch is the
// head.
type ImportOptions struct {
	DryRun  bool
	IfMatch int64
}

// ImportDiff is the change an import (or a save) makes to the head: route and inhibition rule ids.
type ImportDiff struct {
	Routes       DiffIDs `json:"routes"`
	InhibitRules DiffIDs `json:"inhibitRules"`
}

// DiffIDs are ids added, removed and changed.
type DiffIDs struct {
	Added   []string `json:"added"`
	Removed []string `json:"removed"`
	Changed []string `json:"changed"`
}

// ImportResult is an import's answer (§3.3): the tree as it would be (dry run) or is saved, whether
// it differs from the head, the version (the head's for a dry run or an unchanged commit), the
// diff, the top-level keys ignored and how each receiver resolved.
type ImportResult struct {
	DryRun    bool
	View      View
	Changed   bool
	Version   int64
	Diff      ImportDiff
	Ignored   []string
	Receivers []ImportReceiver
}

// pointsOf are the live contact points as the YAML conversion sees them.
func pointsOf(live []store.LiveContactPoint) []Point {
	out := make([]Point, 0, len(live))
	for _, c := range live {
		out = append(out, Point{UID: c.UID, Name: c.Name, Default: c.Default})
	}
	return out
}

// Import converts a YAML route block (§3.5) against the live contact points and, unless a dry
// run, saves it as the next version when o.IfMatch is the head: no @incident fill (the tree as
// imported, T16-025), audited as notification_policy.import. A dry run reads one snapshot and
// writes nothing. A *YAMLError, *ImportError or *ConflictError is returned as it is.
func (s *Service) Import(ctx context.Context, rc *core.RequestCtx, raw []byte, o ImportOptions) (ImportResult, error) {
	var res ImportResult
	run := func(ctx context.Context, tx *store.OrgTx) error {
		if !o.DryRun {
			if err := tx.LockRouting(ctx); err != nil {
				return err
			}
		}
		live, err := tx.LiveContactPoints(ctx)
		if err != nil {
			return err
		}
		im, err := ImportYAML(raw, pointsOf(live))
		if err != nil {
			return err
		}
		res = ImportResult{DryRun: o.DryRun, Ignored: im.Ignored, Receivers: im.Receivers}
		if o.DryRun {
			cur, row, found, err := head(ctx, tx)
			if err != nil {
				return err
			}
			old := Builtin()
			if found {
				if old, _, err = parseStored(row); err != nil {
					return err
				}
			}
			c, fe := Compile(im.Tree, cur.Version)
			if fe != nil {
				return &ValidationError{Fields: fe}
			}
			res.View = View{Tree: withIDs(im.Tree, c), Version: cur.Version, Routed: cur.Routed}
			res.Changed, res.Version, res.Diff = string(canonical(im.Tree)) != string(canonical(old)), cur.Version, diffTrees(old, im.Tree)
			return nil
		}
		sr, diff, err := s.saveTree(ctx, tx, rc, o.IfMatch, im.Tree, false, "notification_policy.import")
		if err != nil {
			return err
		}
		res.View, res.Changed, res.Version, res.Diff = sr.View, sr.Changed, sr.View.Version, diff
		return nil
	}
	var err error
	if o.DryRun {
		err = s.o.DB.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, run)
	} else {
		err = s.o.DB.Tx(ctx, rc.Org, run)
	}
	var ye *YAMLError
	var ie *ImportError
	var ce *ConflictError
	var ve *ValidationError
	switch {
	case errors.As(err, &ye), errors.As(err, &ie), errors.As(err, &ce), errors.As(err, &ve):
		return ImportResult{}, err
	case err != nil:
		return ImportResult{}, fmt.Errorf("policy: import: %w", err)
	}
	if res.Changed && !o.DryRun {
		s.o.Logger.InfoContext(ctx, "notification_policy_imported", "org", rc.Org.String(), "version", res.Version, "request_id", rc.RequestID)
	}
	return res, nil
}

// Export writes a version, "head" (the default) or "routed", as YAML (§3.5) with its version;
// version 0 is the built-in tree.
func (s *Service) Export(ctx context.Context, rc *core.RequestCtx, version string) ([]byte, int64, error) {
	var out []byte
	var v int64
	err := s.o.DB.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		t := Builtin()
		var row store.PolicyRow
		var found bool
		var err error
		if version == "routed" {
			if v, err = tx.RoutedPolicyVersion(ctx); err != nil {
				return err
			}
			if v > 0 {
				row, found, err = tx.PolicyVersion(ctx, v)
			}
		} else {
			row, found, err = tx.PolicyHead(ctx)
			v = row.Version
		}
		if err != nil {
			return err
		}
		if found {
			if t, _, err = parseStored(row); err != nil {
				return err
			}
		}
		live, err := tx.LiveContactPoints(ctx)
		if err != nil {
			return err
		}
		out, err = ExportYAML(t, pointsOf(live))
		return err
	})
	if err != nil {
		return nil, 0, fmt.Errorf("policy: export: %w", err)
	}
	return out, v, nil
}
