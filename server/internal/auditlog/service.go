// Package auditlog reads the audit log for people (ENT-018, docs/server/audit-log.md): what each entry is about, by name, and what an answer may say of it.
package auditlog

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Service implements core.AuditLog.
type Service struct {
	db   *store.Db
	pol  redact.Loader
	part checkLimits
	// CopyOn says that this server sends a copy of the log (audit_copy.enabled); it is set before the first request.
	CopyOn bool
	// between runs in tests, after the entries were read and before what is older than them.
	between func()
}

var _ core.AuditLog = (*Service)(nil)

// New returns the service over the application's pool; pol is the process's redaction policies.
func New(db *store.Db, pol redact.Loader) *Service {
	return &Service{db: db, pol: pol, part: checkPart}
}

// AuditEntries implements core.AuditLog.
func (s *Service) AuditEntries(ctx context.Context, rc *core.RequestCtx, f core.AuditFilter, limit int) ([]core.AuditView, bool, error) {
	var out []core.AuditView
	var more bool
	err := s.read(ctx, rc, func(ctx context.Context, tx *store.OrgTx) error {
		rows, m, err := tx.AuditEntries(ctx, f, limit)
		if err != nil {
			return err
		}
		more = m
		if out, err = s.views(ctx, tx, rows); err != nil {
			return err
		}
		for i := range out {
			out[i].Diff = nil // a page has the values alone
		}
		return nil
	})
	return out, more, err
}

// AuditEntry implements core.AuditLog.
func (s *Service) AuditEntry(ctx context.Context, rc *core.RequestCtx, at time.Time) (core.AuditView, error) {
	var out core.AuditView
	err := s.read(ctx, rc, func(ctx context.Context, tx *store.OrgTx) error {
		row, err := tx.AuditEntry(ctx, at)
		if err != nil {
			return err
		}
		vs, err := s.views(ctx, tx, []store.AuditRow{row})
		if err != nil {
			return err
		}
		out = vs[0]
		return nil
	})
	return out, err
}

// read runs fn in one snapshot: the names are those of the moment the entries were read.
func (s *Service) read(ctx context.Context, rc *core.RequestCtx, fn func(ctx context.Context, tx *store.OrgTx) error) error {
	err := s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, fn)
	if store.IsTimeout(err) {
		return fmt.Errorf("auditlog: %w: %w", core.ErrAuditSlow, err)
	}
	return err
}

// views is the entries as anybody may be told them: the only way from a stored entry to an answer. Every diff in it is masked, and what is withheld has none.
func (s *Service) views(ctx context.Context, tx *store.OrgTx, rows []store.AuditRow) ([]core.AuditView, error) {
	pol, err := s.policy(ctx, tx, rows)
	if err != nil {
		return nil, err
	}
	about, err := lookUp(ctx, tx, pol, rows)
	if err != nil {
		return nil, err
	}
	out := make([]core.AuditView, 0, len(rows))
	var changed []store.BoardVersionKey
	for _, r := range rows {
		v := core.AuditView{AuditEvent: r.AuditEvent, Change: core.ChangeOf(r.Action), HasDiff: r.HasDiff}
		about.name(&v)
		if v.ResourceKind == "silence" {
			v.Diff, err = maskSilence(pol, v.Diff)
			v.Withheld = err != nil
		}
		if v.Withheld {
			v.Exists, v.HasDiff, v.Diff = new(bool), false, nil
			out = append(out, v)
			continue
		}
		if v.Diff, err = core.MaskAuditDiff(v.ResourceKind, v.Diff); err != nil {
			return nil, err
		}
		v.Values = values(v.Action, v.Diff)
		if v.Version > 0 && v.Subject != uuid.Nil {
			changed = append(changed, store.BoardVersionKey{Board: v.Subject, Version: v.Version})
		}
		out = append(out, v)
	}
	if len(changed) == 0 {
		return out, nil
	}
	facts, err := tx.AuditFacts(ctx, changed)
	if err != nil {
		return nil, err
	}
	for i := range out {
		v := &out[i]
		if v.Withheld {
			continue
		}
		// Of facts by older rules, or a newer server's, the log says none; the board's history works them out.
		if kept, ok := spec.DecodeChanges(facts[store.BoardVersionKey{Board: v.Subject, Version: v.Version}]); ok {
			if v.Facts, err = spec.Canonical(kept); err != nil {
				return nil, err
			}
		}
	}
	return out, nil
}

// values is the members of the diff that core.AuditValues names, nil for none.
func values(action string, diff []byte) []byte {
	var all map[string]json.RawMessage
	if len(core.AuditValues[action]) == 0 || json.Unmarshal(diff, &all) != nil {
		return nil
	}
	some := map[string]json.RawMessage{}
	for _, k := range core.AuditValues[action] {
		if v, ok := all[k]; ok {
			some[k] = v
		}
	}
	if len(some) == 0 {
		return nil
	}
	out, err := json.Marshal(some)
	if err != nil {
		return nil
	}
	return out
}
