package auditlog

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// A page of an export has at most exportPage entries, and ends sooner when their diffs take more than exportBytes as they are stored.
const (
	exportPage  = 500
	exportBytes = 1 << 20
)

// exported is the filter in the entry of an export, with the names of the API's parameters.
type exported struct {
	Actor    uuid.UUID          `json:"actor,omitzero"`
	Token    uuid.UUID          `json:"token,omitzero"`
	Subject  uuid.UUID          `json:"subject,omitzero"`
	Change   []core.AuditChange `json:"change,omitempty"`
	Kind     []string           `json:"kind,omitempty"`
	Resource string             `json:"resource,omitempty"`
	From     *int64             `json:"from,omitempty"`
	To       *int64             `json:"to,omitempty"`
	Before   string             `json:"before,omitempty"`
}

func exportedOf(f core.AuditFilter) exported {
	out := exported{Actor: f.Actor, Token: f.Token, Subject: f.Subject, Change: f.Changes, Kind: f.Kinds}
	if f.Resource != nil {
		out.Resource = f.Resource.Kind + ":" + f.Resource.ID
	}
	ms := func(t time.Time) *int64 {
		if t.IsZero() {
			return nil
		}
		return new(t.UnixMilli())
	}
	out.From, out.To = ms(f.From), ms(f.To)
	if !f.Before.IsZero() {
		out.Before = strconv.FormatInt(f.Before.UnixMicro(), 10)
	}
	return out
}

// AuditExport implements core.AuditLog. The entry is there before anything is read, so nobody reads the log unseen. Each page is a transaction of its own, so a slow reader holds no connection.
func (s *Service) AuditExport(ctx context.Context, rc *core.RequestCtx, f core.AuditFilter, format string) (core.AuditPages, error) {
	diff, err := json.Marshal(struct {
		Format string   `json:"format"`
		Filter exported `json:"filter"`
	}{format, exportedOf(f)})
	if err != nil {
		return nil, fmt.Errorf("auditlog: diff of an export: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return nil, fmt.Errorf("auditlog: new audit id: %w", err)
	}
	var own core.AuditEvent
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) (err error) {
		own, err = tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: time.Now(), Actor: rc.Actor, Action: "audit.export", ResourceKind: "organisation", ResourceID: rc.Org.String(),
			RequestID: rc.RequestID, Diff: diff})
		return err
	})
	if err != nil {
		return nil, err
	}
	if f.Before.IsZero() || f.Before.After(own.At) {
		f.Before = own.At
	}
	// The thing whose uid the filter has is looked up once. Later it may leave Shared, or another may have its uid: the export goes on with this one, and views decides at each page what may be told of it.
	var thing uuid.UUID
	return func(ctx context.Context) ([]core.AuditView, bool, error) {
		var out []core.AuditView
		var more bool
		err := s.read(ctx, rc, func(ctx context.Context, tx *store.OrgTx) error {
			if thing == uuid.Nil && f.Resource != nil {
				var err error
				if thing, err = tx.AuditSubjectOf(ctx, *f.Resource); err != nil {
					return err
				}
			}
			rows, m, err := tx.AuditEntriesWhole(ctx, f, thing, exportPage, exportBytes)
			if err != nil {
				return err
			}
			more = m
			out, err = s.views(ctx, tx, rows)
			return err
		})
		if err != nil {
			return nil, false, err
		}
		if len(out) > 0 {
			f.Before = out[len(out)-1].At
		}
		return out, more, nil
	}, nil
}
