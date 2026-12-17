package contacts

import (
	"context"
	"encoding/hex"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pagerduty"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The PagerDuty incidents a save or a delete leaves without their destination (#754, T16 §4.9).
// Under the contact point's FOR UPDATE, before its secrets apply: the stored pagerduty
// integrations that the save removes, disables or gives another routing key (and every one of a
// deleted contact point) have their open incidents orphaned, each with a resolve bound to the
// destination the trigger went to; and every incident row whose recorded routing key the save
// replaces or clears gets a retained copy of it first (ApplyAllRetaining), so those resolves can
// still be sent. The copies belong to the rows and are deleted with them.

// incidentPlan is a save's or a delete's incident work.
type incidentPlan struct {
	orphan []string         // integration uids whose open incidents are orphaned now
	retain []secrets.Retain // the routing keys to copy, parallel to rows
	rows   []uuid.UUID
	// moved: a kept, enabled integration's routing key is replaced, so the contact point's
	// lineages are retired and the next notification triggers at the new destination.
	moved bool
}

// planIncidents reads the incident rows that send with the stored pagerduty integrations' keys.
// next is the saved integrations (nil: the contact point is deleted); inputs the save's secret
// inputs.
func planIncidents(ctx context.Context, tx *store.OrgTx, cp uuid.UUID, stored, next []integ, inputs map[string]secrets.Input) (incidentPlan, error) {
	var plan incidentPlan
	org := uuid.UUID(tx.OrgID())
	for _, st := range stored {
		if st.Kind != pagerduty.Kind {
			continue
		}
		field := st.UID + "." + pagerduty.RoutingKeySecret
		var nx *integ
		for i := range next {
			if next[i].UID == st.UID {
				nx = &next[i]
			}
		}
		op := secrets.OpClear
		if nx != nil {
			op = secrets.OpKeep
			if in, ok := inputs[field]; ok {
				op = in.Op()
			}
		}
		replaced := op != secrets.OpKeep
		if replaced || nx.Disabled || nx.Kind != pagerduty.Kind {
			plan.orphan = append(plan.orphan, st.UID)
		}
		if nx != nil && op == secrets.OpSet && !nx.Disabled {
			plan.moved = true
		}
		if !replaced {
			continue
		}
		uses, err := tx.PagerDutyIncidentsOfSecret(ctx, ownerTable, cp, field)
		if err != nil {
			return incidentPlan{}, err
		}
		for _, u := range uses {
			plan.rows = append(plan.rows, u.ID)
			plan.retain = append(plan.retain, secrets.Retain{Field: field, Ref: u.SecretID, RotatedAt: u.RotatedAt,
				To: secrets.Owner{Table: "orgs", ID: org, Field: secrets.RetainedPrefix + "pagerduty." + hex.EncodeToString(u.ID[:])}})
		}
	}
	return plan, nil
}

// finish points the rows at their retained copies (a zero copy: the slot no longer held the
// recorded version, and the row's resolve fails as unreachable) and orphans the open incidents.
func (plan incidentPlan) finish(ctx context.Context, tx *store.OrgTx, cp uuid.UUID, kept []secrets.Retained) error {
	org := uuid.UUID(tx.OrgID())
	for i, k := range kept {
		if k.Ref == uuid.Nil {
			continue
		}
		if err := tx.RetainPagerDutySecret(ctx, plan.rows[i], store.PagerDutyDest{SecretID: k.Ref, Table: "orgs", Owner: org,
			Field: plan.retain[i].To.Field, RotatedAt: k.RotatedAt}); err != nil {
			return err
		}
	}
	if len(plan.orphan) == 0 {
		return nil
	}
	open, err := tx.OpenPagerDutyIncidentsOfIntegrations(ctx, cp, plan.orphan)
	if err != nil || len(open) == 0 {
		return err
	}
	return notify.OrphanIncidents(ctx, tx, open, 0, 0)
}
