package secrets

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The secrets that the server makes for each organisation (owner table "orgs", owner id the
// organisation) and makes again when they are missing. Nobody enters them, so after a KEK loss only
// Recover can replace them (#603). A new one belongs in serverKeyFields.
const (
	GroupKeyField    = "notify.group-key"      // the group ids of every notification (#572)
	InstanceKeyField = "alerting.instance-key" // instance ids and cursors of the alert history (#576)
	VAPIDKeyField    = "alerting.push.vapid"   // the push integration's key pair (#662)
)

const serverKeyTable = "orgs"

// serverKeyFields in ascending byte order: the slot locks' order.
var serverKeyFields = []string{InstanceKeyField, VAPIDKeyField, GroupKeyField}

// The refusals of Recover; nothing was changed.
var (
	// ErrKEKConfigured: the named KEK is configured, so the data keys it wraps open.
	ErrKEKConfigured = errors.New("secrets: the KEK is configured")
	// ErrDataKeyOpens: the named data key opens, so there is nothing to recover.
	ErrDataKeyOpens = errors.New("secrets: the data key opens")
	// ErrNoDataKey: no data key has the id, or is wrapped by the KEK, that was named.
	ErrNoDataKey = errors.New("secrets: no such data key")
)

// RecoverOptions name the data keys that no longer open: either every one wrapped by LostKEK, a KEK
// that is not configured, or the one DataKey, damaged. Either way a data key that any configured KEK
// opens is refused, whatever its label.
type RecoverOptions struct {
	LostKEK string
	DataKey uuid.UUID
	// ReplaceServerKeys deletes the server-made keys sealed under those data keys, so that the server
	// makes new ones on first use. The old ones are gone for good, also if the KEK is found again.
	ReplaceServerKeys bool
}

// DataKeyOpensError is ErrDataKeyOpens and names the KEK that opens the data key.
type DataKeyOpensError struct{ KEK string }

func (e *DataKeyOpensError) Error() string { return ErrDataKeyOpens.Error() + " with " + e.KEK }

// Is matches ErrDataKeyOpens.
func (e *DataKeyOpensError) Is(target error) bool { return target == ErrDataKeyOpens }

// ServerKey is a server-made key that no longer opens.
type ServerKey struct {
	Org   core.OrgID
	Field string
}

// RecoverReport is the outcome of Recover. ServerKeys were deleted when Replaced, else only found.
type RecoverReport struct {
	Retired    int
	ServerKeys []ServerKey
	Replaced   bool
	// Opens are the data keys labelled with the lost KEK that a configured KEK opens: nothing was done
	// about them, and Rewrap corrects their labels.
	Opens  []MislabelledKey
	Failed []OrgFailure
}

// Recover lets organisations write secrets again whose active data key no longer opens: it retires
// that key, so that the next write makes a new one under the primary KEK. With ReplaceServerKeys it
// also deletes, in the same transaction, the server-made keys sealed under the named data keys. It
// never deletes a data key or any other secret; those open again if the lost KEK is configured as an
// extra key. Each organisation commits on its own, audited (secret.dek_retire, secret.delete), and
// one that fails is reported without stopping the others. A rerun is harmless. Pools as in Rewrap.
func Recover(ctx context.Context, app, maint *store.Db, ring *Keyring, o RecoverOptions, actor core.Actor) (RecoverReport, error) {
	return recoverKeys(ctx, app, maint, ring, o, actor, rewrapOptions{})
}

func recoverKeys(ctx context.Context, app, maint *store.Db, ring *Keyring, o RecoverOptions, actor core.Actor, ro rewrapOptions) (RecoverReport, error) {
	rep := RecoverReport{Replaced: o.ReplaceServerKeys}
	pick := func(k store.OrgDataKey) bool { return k.KekRef == o.LostKEK }
	switch {
	case ring == nil:
		return rep, ErrDisabled
	case (o.LostKEK == "") == (o.DataKey == uuid.Nil):
		return rep, errors.New("secrets: recover needs a lost KEK or a data key, not both")
	case o.DataKey != uuid.Nil:
		pick = func(k store.OrgDataKey) bool { return k.ID == o.DataKey }
	case ring.has(o.LostKEK):
		return rep, ErrKEKConfigured
	}
	matched := false
	var refused error
	failed, err := eachOrg(ctx, maint, ro.page, pick, func(org core.OrgID, ids []uuid.UUID) error {
		matched = true
		var res orgRecover
		err := orgTx(ctx, app, ro.budget, org, func(ctx context.Context, tx *store.OrgTx) error {
			res = orgRecover{}
			return res.run(ctx, tx, ring, o, actor, ids)
		})
		if o.DataKey != uuid.Nil && (errors.Is(err, ErrDataKeyOpens) || errors.Is(err, ErrKEKUnavailable)) {
			refused = err
			return nil
		}
		if err != nil {
			return err
		}
		rep.Retired += res.retired
		rep.Opens = append(rep.Opens, res.opens...)
		for _, k := range res.keys {
			rep.ServerKeys = append(rep.ServerKeys, ServerKey{Org: org, Field: k.Field})
		}
		return nil
	})
	rep.Failed = failed
	switch {
	case err != nil:
		return rep, err
	case refused != nil:
		return rep, refused
	case !matched:
		return rep, ErrNoDataKey
	}
	return rep, nil
}

// orgRecover is one organisation's part of the report.
type orgRecover struct {
	retired int
	keys    []store.SecretRow
	opens   []MislabelledKey
}

// run takes its locks in the order of every secret write: the owner key and the slot keys of the
// server-made keys, the data key rows, then the audit lock with the events.
func (r *orgRecover) run(ctx context.Context, tx *store.OrgTx, ring *Keyring, o RecoverOptions, actor core.Actor, ids []uuid.UUID) error {
	org := tx.OrgID()
	owner := OwnerRow{Table: serverKeyTable, ID: uuid.UUID(org)}
	if o.ReplaceServerKeys {
		locks := []int64{ownerKey(org, owner)}
		for _, f := range serverKeyFields {
			locks = append(locks, slotKey(org, Owner{Table: owner.Table, ID: owner.ID, Field: f}))
		}
		for _, k := range locks {
			if err := tx.LockSecretSlot(ctx, k); err != nil {
				return err
			}
		}
	}
	dead := map[uuid.UUID]bool{}
	var retired []store.DataKeyRow
	for _, id := range ids {
		row, found, err := tx.DataKey(ctx, id, true)
		if err != nil {
			return err
		}
		if !found {
			continue
		}
		if o.DataKey == uuid.Nil && row.KekRef != o.LostKEK {
			continue // re-wrapped since the scan
		}
		dek, opened, err := ring.openAny(uuid.UUID(org), id, row.Wrapped)
		clear(dek)
		switch {
		case err == nil && o.DataKey != uuid.Nil:
			return &DataKeyOpensError{KEK: opened}
		case err == nil:
			r.opens = append(r.opens, MislabelledKey{OrgDataKey: store.OrgDataKey{Org: org, ID: id, KekRef: row.KekRef}, OpenedBy: opened})
			continue
		case !errors.Is(err, ErrBinding):
			return err
		case o.DataKey != uuid.Nil && !ring.has(row.KekRef):
			return ErrKEKUnavailable // it may be healthy
		}
		dead[id] = true
		if row.RetiredAt == nil {
			if err := tx.RetireDataKey(ctx, id); err != nil {
				return err
			}
			retired = append(retired, row)
		}
	}
	rows, err := tx.SecretsByOwner(ctx, owner.Table, owner.ID)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if !dead[row.DekID] || !slices.Contains(serverKeyFields, row.Field) {
			continue
		}
		r.keys = append(r.keys, row)
		if o.ReplaceServerKeys {
			if _, err := tx.DeleteSecret(ctx, row.ID); err != nil {
				return err
			}
		}
	}
	r.retired = len(retired)
	for _, k := range retired {
		if err := auditKey(ctx, tx, actor, "secret.dek_retire", "data_key", k.ID.String(), map[string]any{"kek_ref": k.KekRef, "dek_id": k.ID.String()}); err != nil {
			return err
		}
	}
	if !o.ReplaceServerKeys {
		return nil
	}
	for _, k := range r.keys {
		slot := Owner{Table: k.OwnerTable, ID: k.OwnerID, Field: k.Field}
		if err := auditKey(ctx, tx, actor, "secret.delete", "secret", k.ID.String(), diffOf(slot, k.Kind, k.DekID)); err != nil {
			return err
		}
	}
	return nil
}

// auditKey appends one event of a rotation or a recovery; diff names ids, fields and counts only.
func auditKey(ctx context.Context, tx *store.OrgTx, actor core.Actor, action, kind, resource string, diff any) error {
	b, err := json.Marshal(diff)
	if err != nil {
		return fmt.Errorf("secrets: audit diff: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("secrets: audit id: %w", err)
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: time.Now(), Actor: actor, Action: action, ResourceKind: kind, ResourceID: resource, Diff: b})
	return err
}
