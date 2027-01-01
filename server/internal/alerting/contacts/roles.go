package contacts

import (
	"context"
	"errors"
	"slices"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// roleFlag is the row's flag of a role.
func roleFlag(row *store.ContactPointRow, role core.ContactPointRole) *bool {
	switch role {
	case core.RoleFallback:
		return &row.IsFallback
	case core.RoleHeartbeat:
		return &row.IsHeartbeat
	default:
		return &row.IsDefault
	}
}

// MoveRole moves role to the contact point uid from the contact point from, the holder its caller
// was shown (#764 §3.3), in one transaction: a read sees one holder, before and after. Both rows
// are locked in uid order and then the flag lock is taken, as a save takes them; the holder is
// judged under both. One that holds the role already is answered unchanged, so a move whose
// answer was lost can be repeated; another holder than from is a holder_changed conflict that
// names it. Both contact points go up one version, with their rate-limit hosts, each audited.
func (s *Service) MoveRole(ctx context.Context, rc *core.RequestCtx, uid string, role core.ContactPointRole, from string) (core.ContactPointSaveResult, error) {
	var res core.ContactPointSaveResult
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		rows := map[string]store.ContactPointRow{}
		uids := []string{uid, from}
		slices.Sort(uids)
		for _, u := range slices.Compact(uids) {
			row, err := tx.LockContactPoint(ctx, u)
			switch {
			case errors.Is(err, core.ErrNotFound) && u != uid:
				continue // a holder that is gone holds nothing: judged below
			case err != nil:
				return err
			}
			// Before the flag lock, which provisioning takes first.
			if provisioned(row) {
				return &core.ContactPointConflictError{Reason: core.ConflictManaged}
			}
			rows[u] = row
		}
		if err := tx.LockContactPointFlags(ctx); err != nil {
			return err
		}
		holder, err := tx.ContactPointRoleHolder(ctx, role)
		if err != nil {
			return err
		}
		to := rows[uid]
		if holder != nil && holder.UID == uid {
			res.ContactPoint, err = s.view(ctx, tx, to)
			return err
		}
		if holder == nil || holder.UID != from {
			return &core.ContactPointConflictError{Reason: core.ConflictHolderChanged, Holder: holder}
		}
		if err := s.setRole(ctx, tx, rc, rows[from], role, false); err != nil {
			return err
		}
		if err := s.setRole(ctx, tx, rc, to, role, true); err != nil {
			return err
		}
		if role == core.RoleHeartbeat {
			if err := tx.NotifyAlertingRules(ctx); err != nil {
				return err
			}
		}
		res.Changed = true
		res.ContactPoint, err = s.read(ctx, tx, uid)
		return err
	})
	if err != nil {
		return core.ContactPointSaveResult{}, mapErr(err)
	}
	s.logger.InfoContext(ctx, "contact point role moved", "op", "move_role", "role", string(role), "contact_point", uid, "from", from,
		"changed", res.Changed, "request_id", rc.RequestID)
	return res, nil
}

// setRole writes role on the locked row as its next version, under a save's checks of the roles.
func (s *Service) setRole(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, row store.ContactPointRow, role core.ContactPointRole, on bool) error {
	stored, err := decodeStored(row.Integrations)
	if err != nil {
		return err
	}
	delivery, err := storedDelivery(row.Delivery)
	if err != nil {
		return err
	}
	tpl, err := storedTemplates(row.Templates)
	if err != nil {
		return err
	}
	image := func() ([]byte, error) {
		return auditView(row.UID, row.Name, row.IsDefault, flags{row.IsFallback, row.IsHeartbeat}, delivery, stored, tpl)
	}
	before, err := image()
	if err != nil {
		return err
	}
	*roleFlag(&row, role) = on
	if row.IsFallback && row.IsHeartbeat {
		return errHeartbeatFallback
	}
	if row.IsHeartbeat {
		if err := heartbeatRefused(stored); err != nil {
			return err
		}
	}
	if err := tx.UpdateContactPoint(ctx, row); err != nil {
		return err
	}
	uids := make([]string, 0, len(stored))
	for _, in := range stored {
		uids = append(uids, in.UID)
	}
	if err := tx.RestampIntegrationHosts(ctx, row.ID, uids, row.Version, row.Version+1); err != nil {
		return err
	}
	after, err := image()
	if err != nil {
		return err
	}
	diff, err := spec.Diff(before, after)
	if err != nil {
		return err
	}
	return s.audit(ctx, tx, rc, "contact_point.update", row.UID, row.ID, diff)
}
