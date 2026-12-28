package store

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The names of the users and service accounts that answers mention by id (#60): as they are now, also of a disabled user, whose row stays.
// Only the API's reads and the alert feed ask, never the evaluation or the delivery of alerts.

// UserNames are the display names of ids, of users and service accounts. An id that is neither's has none, and the local principal is never asked
// about: while nobody has signed in, this costs no statement.
func (t *OrgTx) UserNames(ctx context.Context, ids ...*uuid.UUID) (map[uuid.UUID]string, error) {
	seen := map[uuid.UUID]bool{uuid.Nil: true, core.LocalPrincipalID: true}
	var ask []pgtype.UUID
	for _, id := range ids {
		if id != nil && !seen[*id] {
			seen[*id] = true
			ask = append(ask, pgUUID(*id))
		}
	}
	if len(ask) == 0 {
		return nil, nil
	}
	rows, err := t.q.UserNames(ctx, dbgen.UserNamesParams{OrgID: pgUUID(t.org), Ids: ask})
	if err != nil {
		return nil, fmt.Errorf("store: user names: %w", err)
	}
	out := make(map[uuid.UUID]string, len(rows))
	for _, r := range rows {
		out[uuid.UUID(r.ID.Bytes)] = r.DisplayName
	}
	return out, nil
}

// unnamed: a person or a service account whose name isn't known yet.
func unnamed(a *core.Actor) bool {
	return (a.Kind == core.ActorUser || a.Kind == core.ActorServiceAccount) && a.Name == ""
}

// NameActors fills in the names of the users and service accounts among actors that have none.
func (t *OrgTx) NameActors(ctx context.Context, actors ...*core.Actor) error {
	var ids []*uuid.UUID
	for _, a := range actors {
		if unnamed(a) {
			ids = append(ids, &a.ID)
		}
	}
	names, err := t.UserNames(ctx, ids...)
	if err != nil {
		return err
	}
	for _, a := range actors {
		if unnamed(a) {
			a.Name = names[a.ID]
		}
	}
	return nil
}

// nameAcks fills in who acknowledged the instances.
func (t *OrgTx) nameAcks(ctx context.Context, recs []*InstanceRecord) error {
	ids := make([]*uuid.UUID, len(recs))
	for i, r := range recs {
		ids[i] = r.AckedBy
	}
	names, err := t.UserNames(ctx, ids...)
	if err != nil {
		return err
	}
	for _, r := range recs {
		if r.AckedBy != nil {
			r.AckedByName = names[*r.AckedBy]
		}
	}
	return nil
}

// named is nameAcks for a page of records.
func (t *OrgTx) named(ctx context.Context, recs []InstanceRecord) ([]InstanceRecord, error) {
	ps := make([]*InstanceRecord, len(recs))
	for i := range recs {
		ps[i] = &recs[i]
	}
	if err := t.nameAcks(ctx, ps); err != nil {
		return nil, err
	}
	return recs, nil
}

// byKey is nameAcks, then the records by their keys.
func (t *OrgTx) byKey(ctx context.Context, recs []InstanceRecord) (map[core.InstanceKey]InstanceRecord, error) {
	recs, err := t.named(ctx, recs)
	if err != nil {
		return nil, err
	}
	out := make(map[core.InstanceKey]InstanceRecord, len(recs))
	for _, r := range recs {
		out[core.InstanceKey{Rule: r.Rule, LabelsHash: r.LabelsHash}] = r
	}
	return out, nil
}

// namedTransitions fills in who made the changes that a person made.
func (t *OrgTx) namedTransitions(ctx context.Context, recs []TransitionRecord) ([]TransitionRecord, error) {
	ids := make([]*uuid.UUID, len(recs))
	for i, r := range recs {
		ids[i] = r.ActorID
	}
	names, err := t.UserNames(ctx, ids...)
	if err != nil {
		return nil, err
	}
	for i, r := range recs {
		if r.ActorID != nil {
			recs[i].ActorName = names[*r.ActorID]
		}
	}
	return recs, nil
}
