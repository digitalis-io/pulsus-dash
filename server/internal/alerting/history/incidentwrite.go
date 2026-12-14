package history

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The incident writes (#695 §4.3, T11-017): ack, unack and resolve, unfenced from any replica, in
// one organisation-bound transaction with a 1 s lock wait and 2 s statements (the ack's bounds).
// A resolve first takes the grouper's state row FOR SHARE, so it waits for a grouper visit in
// flight and a later visit waits for it (lock order: the state row, then the incident); ack and
// unack take no state lock (the grouper changes the ack columns only when it reopens, on the
// locked row). Each write locks the incident, decides on R in its transaction, writes one audit
// event, and answers the incident as read in its transaction after the write.

// incidentAudit is a write's audit diff.
type incidentAudit struct {
	Acked   *bool `json:"acked,omitempty"`
	Members *int  `json:"members,omitempty"`
}

// SetIncident implements core.AlertIncidents: an ack (refused with core.ErrIncidentNotOpen when
// the derived status is resolved; an acked incident answers without a write), an unack (an
// unacked one answers without a write) or a resolve (core.ErrIncidentPartialRead when a member's
// rule is unreadable; a resolved one answers without a write); an ack or unack of a merged
// incident is core.ErrIncidentMerged (#693), nothing written. An id that does not parse, an
// unknown incident and a hidden one are core.ErrNotFound alike, decided before any refusal.
func (s *Service) SetIncident(ctx context.Context, rc *core.RequestCtx, id string, a core.IncidentAction, readable core.RuleSet,
	check core.RuleReadFilter) (core.AlertIncident, error) {
	if err := fullScope(rc); err != nil {
		return core.AlertIncident{}, err
	}
	n, ok := core.ParseIncidentID(id)
	if !ok {
		return core.AlertIncident{}, core.ErrNotFound
	}
	if a != core.IncidentAck && a != core.IncidentUnack && a != core.IncidentResolve {
		return core.AlertIncident{}, fmt.Errorf("history: unknown incident action %q", a)
	}
	var out core.AlertIncident
	wrote := false
	err := s.inTx(ctx, rc.Org, store.TxOptions{}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, ackStatementTimeout); err != nil {
			return err
		}
		return tx.SetLockTimeout(ctx, ackLockTimeout)
	}, func(ctx context.Context, rd *reader) error {
		var err error
		out, wrote, err = s.setIncident(ctx, rc, rd, n, a, readable, check)
		return err
	})
	if err != nil {
		return core.AlertIncident{}, err
	}
	if wrote && s.logger != nil {
		s.logger.InfoContext(ctx, "incident write", "op", "incident."+string(a), "incident", out.ID, "request_id", rc.RequestID)
	}
	return out, nil
}

// setIncident runs one write in rd's transaction and reports whether it wrote.
func (s *Service) setIncident(ctx context.Context, rc *core.RequestCtx, rd *reader, n int64, a core.IncidentAction, readable core.RuleSet,
	check core.RuleReadFilter) (core.AlertIncident, bool, error) {
	tx := rd.tx
	if a == core.IncidentResolve {
		ok, err := tx.GrouperStateShare(ctx)
		if err != nil {
			return core.AlertIncident{}, false, err
		}
		if !ok {
			return core.AlertIncident{}, false, core.ErrNotFound
		}
	}
	head, err := tx.IncidentByNumber(ctx, n, true)
	if err != nil {
		return core.AlertIncident{}, false, err
	}
	fs, err := readFacts(ctx, tx, rd.pol, []store.IncidentHead{head})
	if err != nil {
		return core.AlertIncident{}, false, err
	}
	f := fs[0]
	keep, err := keepRules(ctx, rc, readable, check, f.refs())
	if err != nil {
		return core.AlertIncident{}, false, err
	}
	row, visible, err := f.Build(keep)
	if err != nil {
		return core.AlertIncident{}, false, err
	}
	if !visible {
		return core.AlertIncident{}, false, core.ErrNotFound
	}
	// A merged incident's ack is frozen from the merge on (#693): ack and unack are refused,
	// nothing is written and nothing audited.
	if head.MergedInto != nil && (a == core.IncidentAck || a == core.IncidentUnack) {
		return core.AlertIncident{}, false, core.ErrIncidentMerged
	}
	actor := rc.Actor.ID
	var audit incidentAudit
	switch a {
	case core.IncidentAck:
		if row.Status != core.IncidentStatusOpen {
			return core.AlertIncident{}, false, core.ErrIncidentNotOpen
		}
		if head.AckedAt != nil {
			return row, false, nil
		}
		t, err := tx.ClockTimestamp(ctx)
		if err != nil {
			return core.AlertIncident{}, false, err
		}
		if err := tx.AckIncident(ctx, head.ID, t, actor); err != nil {
			return core.AlertIncident{}, false, err
		}
		acked := true
		audit.Acked = &acked
	case core.IncidentUnack:
		if head.AckedAt == nil {
			return row, false, nil
		}
		t, err := tx.ClockTimestamp(ctx)
		if err != nil {
			return core.AlertIncident{}, false, err
		}
		if err := tx.UnackIncident(ctx, head.ID, t); err != nil {
			return core.AlertIncident{}, false, err
		}
		acked := false
		audit.Acked = &acked
	case core.IncidentResolve:
		for _, m := range f.Members {
			if !keep[m.Rule] {
				return core.AlertIncident{}, false, core.ErrIncidentPartialRead
			}
		}
		if head.Status == store.IncidentResolved {
			return row, false, nil
		}
		t, err := tx.ClockTimestamp(ctx)
		if err != nil {
			return core.AlertIncident{}, false, err
		}
		// The members leave first: once resolved_by is set the guard freezes them.
		left, err := tx.LeaveIncidentMembers(ctx, head.ID, t)
		if err != nil {
			return core.AlertIncident{}, false, err
		}
		if err := tx.ResolveIncident(ctx, head.ID, t, actor); err != nil {
			return core.AlertIncident{}, false, err
		}
		if err := tx.ClearInstanceIncidents(ctx, left); err != nil {
			return core.AlertIncident{}, false, err
		}
		members := len(left)
		audit.Members = &members
	}
	if err := s.auditIncident(ctx, rc, tx, a, core.IncidentID(n), audit); err != nil {
		return core.AlertIncident{}, false, err
	}
	// The answer is the incident as this transaction now reads it.
	head, err = tx.IncidentByNumber(ctx, n, false)
	if err != nil {
		return core.AlertIncident{}, false, err
	}
	if fs, err = readFacts(ctx, tx, rd.pol, []store.IncidentHead{head}); err != nil {
		return core.AlertIncident{}, false, err
	}
	row, visible, err = fs[0].Build(keep)
	if err != nil {
		return core.AlertIncident{}, false, err
	}
	if !visible {
		return core.AlertIncident{}, false, core.ErrNotFound
	}
	return row, true, nil
}

// auditIncident appends the write's audit event (T11-017): incident.<action> on the incident.
func (s *Service) auditIncident(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, a core.IncidentAction, id string, d incidentAudit) error {
	diff, err := json.Marshal(d)
	if err != nil {
		return fmt.Errorf("history: incident audit diff: %w", err)
	}
	evID, err := core.NewID()
	if err != nil {
		return fmt.Errorf("history: new audit id: %w", err)
	}
	t, err := tx.ClockTimestamp(ctx)
	if err != nil {
		return err
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: evID, At: t, Actor: rc.Actor, Action: "incident." + string(a), ResourceKind: "incident",
		ResourceID: id, RequestID: rc.RequestID, Diff: diff})
	return err
}
