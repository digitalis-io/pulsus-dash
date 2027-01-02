package contacts

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The deployment heartbeat's contact point (#645 §3.8, T19 §4.6): the alerting leader, and only
// it, provisions dash-deployment-heartbeat from alerting.heartbeat's references, in its fenced
// transaction of the bootstrap organisation. Nothing is ever deleted automatically: removing the
// point is the operator's DELETE, and a configured leader restores a deleted managed point.

// HeartbeatSpec is the deployment heartbeat's receiver: its URL and optional bearer token,
// resolved from alerting.heartbeat's references. Never logged.
type HeartbeatSpec struct{ URL, Token string }

// The reasons ProvisionHeartbeat reports.
const (
	ReasonUIDTaken       = core.ConflictUIDTaken
	ReasonHeartbeatTaken = core.ConflictHeartbeatTaken
	ReasonEgress         = "egress"
	ReasonKEK            = "kek"
	ReasonDB             = "db"
)

// hbKind is the deployment heartbeat's integration kind.
const hbKind = "webhook"

// The owner fields of the deployment heartbeat's secrets.
const (
	hbURLField   = core.DeploymentHeartbeatIntegration + ".url"
	hbTokenField = core.DeploymentHeartbeatIntegration + ".auth.token"
)

// errHBSettings is the webhook's refusal of the configured URL or token (the reason egress).
var errHBSettings = errors.New("contacts: the deployment heartbeat's receiver settings are refused")

// ProvisionHeartbeat provisions the deployment heartbeat's contact point in tx, the caller's
// fenced transaction of the bootstrap organisation (§3.8), under the contact-point flag lock and
// the fixed uid's row lock. A nil spec writes nothing (unconfigured); an unmanaged row with the
// uid, live or deleted, or another heartbeat point is never touched (conflict); otherwise the
// point is created, restored (same id) or updated, or left as it is when it already matches. A
// failure returns pending with egress, kek or db and the error: the caller rolls back.
func (s *Service) ProvisionHeartbeat(ctx context.Context, tx *store.OrgTx, hs *HeartbeatSpec) (core.DeploymentHeartbeat, string, error) {
	if err := tx.LockContactPointFlags(ctx); err != nil {
		return core.DeploymentPending, ReasonDB, err
	}
	row, found, err := tx.ContactPointByUIDAnyForUpdate(ctx, core.DeploymentHeartbeatUID)
	if err != nil {
		return core.DeploymentPending, ReasonDB, err
	}
	if hs == nil {
		return core.DeploymentUnconfigured, "", nil
	}
	if found && (row.ManagedBy == nil || *row.ManagedBy != core.DeploymentHeartbeatOwner) {
		return core.DeploymentConflict, ReasonUIDTaken, nil
	}
	self := uuid.Nil
	if found {
		self = row.ID
	}
	taken, err := tx.HeartbeatTaken(ctx, self)
	if err != nil {
		return core.DeploymentPending, ReasonDB, err
	}
	if taken {
		return core.DeploymentConflict, ReasonHeartbeatTaken, nil
	}
	if err := checkHBSpec(hs); err != nil {
		return core.DeploymentPending, ReasonEgress, err
	}
	rc := &core.RequestCtx{Org: tx.OrgID(), Actor: core.Actor{Kind: core.ActorSystem}, RequestID: core.DeploymentHeartbeatOwner}
	switch {
	case !found:
		err = s.hbCreate(ctx, tx, rc, hs)
	case row.DeletedAt != nil:
		err = s.hbRestore(ctx, tx, rc, row, hs)
	default:
		var same bool
		if same, err = s.hbSame(ctx, tx, row, hs); err == nil && !same {
			err = s.hbUpdate(ctx, tx, rc, row, hs)
		}
	}
	if err != nil {
		return core.DeploymentPending, hbReason(err), err
	}
	return core.DeploymentProvisioned, "", nil
}

// hbReason classifies a provisioning failure.
func hbReason(err error) string {
	switch {
	case errors.Is(err, errHBSettings):
		return ReasonEgress
	case errors.Is(err, secrets.ErrDisabled), errors.Is(err, secrets.ErrKEKUnavailable), errors.Is(err, secrets.ErrBinding):
		return ReasonKEK
	}
	return ReasonDB
}

// checkHBSpec runs the webhook's own checks over the written values (the URL's scheme under the
// egress policy's allow_http, the token's characters). The error never carries a value.
func checkHBSpec(hs *HeartbeatSpec) error {
	nt, ok := notify.Lookup(hbKind)
	if !ok {
		return fmt.Errorf("%w: no webhook integration", errHBSettings)
	}
	value := func(v string) any { return map[string]string{"value": v} }
	raw, err := json.Marshal(hbSettings(value(hs.URL), hs.Token != "", value(hs.Token)))
	if err != nil {
		return errHBSettings
	}
	if err := nt.Validate(raw); err != nil {
		return errHBSettings
	}
	return nil
}

// hbSettings is the webhook's settings: the url slot, and bearer auth with the token slot.
func hbSettings(url any, withToken bool, token any) map[string]any {
	m := map[string]any{"url": url}
	if withToken {
		m["auth"] = map[string]any{"kind": "bearer", "token": token}
	}
	return m
}

// hbInput is the secret store's input setting v.
func hbInput(v string) (secrets.Input, error) {
	var in secrets.Input
	b, err := json.Marshal(map[string]string{"value": v})
	if err == nil {
		err = json.Unmarshal(b, &in)
	}
	if err != nil {
		return secrets.Input{}, errHBSettings
	}
	return in, nil
}

// hbSeal seals the spec's secrets for owner id (every other secret of the owner is cleared, in
// one ApplyAll) and returns the canonical integrations, refs only.
func (s *Service) hbSeal(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, id uuid.UUID, hs *HeartbeatSpec) ([]byte, error) {
	inputs := map[string]secrets.Input{}
	st, err := s.sec.Statuses(ctx, tx, ownerTable, id)
	if err != nil {
		return nil, err
	}
	for f := range st {
		inputs[f] = clearInput()
	}
	if inputs[hbURLField], err = hbInput(hs.URL); err != nil {
		return nil, err
	}
	if hs.Token != "" {
		if inputs[hbTokenField], err = hbInput(hs.Token); err != nil {
			return nil, err
		}
	}
	refs, err := s.sec.ApplyAll(ctx, tx, rc.Actor, secrets.OwnerRow{Table: ownerTable, ID: id, RequestID: rc.RequestID}, inputs)
	if err != nil {
		return nil, err
	}
	ref := func(f string) any { return map[string]string{"ref": refs[f].String()} }
	settings := hbSettings(ref(hbURLField), hs.Token != "", ref(hbTokenField))
	return spec.Canonical([]integ{{UID: core.DeploymentHeartbeatIntegration, Kind: hbKind, Settings: settings}})
}

// hbAuditView is the managed point's audit image.
func hbAuditView(integs []byte) ([]byte, error) {
	stored, err := decodeStored(integs)
	if err != nil {
		return nil, err
	}
	return auditView(core.DeploymentHeartbeatUID, core.DeploymentHeartbeatName, false, flags{heartbeat: true}, defaultDelivery, stored,
		core.ContactPointTemplates{})
}

func (s *Service) hbCreate(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, hs *HeartbeatSpec) error {
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("contacts: new id: %w", err)
	}
	delivery, err := deliveryJSON(defaultDelivery)
	if err != nil {
		return err
	}
	owner := core.DeploymentHeartbeatOwner
	ok, err := tx.CreateContactPoint(ctx, store.ContactPointRow{ID: id, UID: core.DeploymentHeartbeatUID, Name: core.DeploymentHeartbeatName,
		Delivery: delivery, IsHeartbeat: true, ManagedBy: &owner}, nil)
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("contacts: the deployment heartbeat's uid was taken under its lock")
	}
	integs, err := s.hbSeal(ctx, tx, rc, id, hs)
	if err != nil {
		return err
	}
	if err := tx.SetContactPointIntegrations(ctx, id, integs); err != nil {
		return err
	}
	return s.hbAudit(ctx, tx, rc, "contact_point.create", id, nil, integs, true)
}

func (s *Service) hbRestore(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, row store.ContactPointRow, hs *HeartbeatSpec) error {
	integs, err := s.hbSeal(ctx, tx, rc, row.ID, hs)
	if err != nil {
		return err
	}
	if err := tx.RestoreContactPoint(ctx, store.ContactPointRow{ID: row.ID, Integrations: integs}); err != nil {
		return err
	}
	return s.hbAudit(ctx, tx, rc, "contact_point.restore", row.ID, nil, integs, true)
}

func (s *Service) hbUpdate(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, row store.ContactPointRow, hs *HeartbeatSpec) error {
	before, err := hbAuditView(row.Integrations)
	if err != nil {
		before = nil // an unreadable stored image is replaced whole
	}
	integs, err := s.hbSeal(ctx, tx, rc, row.ID, hs)
	if err != nil {
		return err
	}
	delivery, err := deliveryJSON(defaultDelivery)
	if err != nil {
		return err
	}
	if err := tx.UpdateContactPoint(ctx, store.ContactPointRow{ID: row.ID, Name: core.DeploymentHeartbeatName, Integrations: integs,
		Delivery: delivery, IsHeartbeat: true}); err != nil {
		return err
	}
	return s.hbAudit(ctx, tx, rc, "contact_point.update", row.ID, before, integs, !row.IsHeartbeat)
}

// hbAudit audits action with the diff from before to the image of integs, and wakes the
// evaluators when the point became the heartbeat point.
func (s *Service) hbAudit(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, action string, subject uuid.UUID, before, integs []byte, wake bool) error {
	after, err := hbAuditView(integs)
	if err != nil {
		return err
	}
	diff, err := spec.Diff(before, after)
	if err != nil {
		return err
	}
	if err := s.audit(ctx, tx, rc, action, core.DeploymentHeartbeatUID, subject, diff); err != nil {
		return err
	}
	if wake {
		return tx.NotifyAlertingRules(ctx)
	}
	return nil
}

// hbSame reports whether the live managed row already is the spec: flagged, named, one enabled
// webhook integration holding exactly the spec's secret fields, each equal to the spec's value
// (compared in constant time; decrypted only for the comparison).
func (s *Service) hbSame(ctx context.Context, tx *store.OrgTx, row store.ContactPointRow, hs *HeartbeatSpec) (bool, error) {
	if !row.IsHeartbeat || row.Name != core.DeploymentHeartbeatName || row.IsDefault || row.IsFallback {
		return false, nil
	}
	stored, err := decodeStored(row.Integrations)
	if err != nil || len(stored) != 1 || stored[0].UID != core.DeploymentHeartbeatIntegration || stored[0].Kind != hbKind || stored[0].Disabled {
		return false, nil
	}
	nt, _ := notify.Lookup(hbKind)
	sf, ok := nt.(notify.SecretFields)
	if !ok {
		return false, nil
	}
	raw, err := json.Marshal(stored[0].Settings)
	if err != nil {
		return false, nil
	}
	refs, err := sf.SecretRefs(raw)
	if err != nil {
		return false, nil
	}
	want := map[string]string{"url": hs.URL}
	if hs.Token != "" {
		want["auth.token"] = hs.Token
	}
	if len(refs) != len(want) {
		return false, nil
	}
	for k, ref := range refs {
		v, ok := want[k]
		if !ok {
			return false, nil
		}
		p, err := s.sec.GetForUse(ctx, tx, ref, secrets.Owner{Table: ownerTable, ID: row.ID, Field: core.DeploymentHeartbeatIntegration + "." + k})
		switch {
		case errors.Is(err, secrets.ErrNotFound), errors.Is(err, secrets.ErrBinding), errors.Is(err, secrets.ErrKEKUnavailable):
			// Replaced whole: the values come from the configuration. While the lost KEK's data key is
			// still active, the write itself fails with ErrKEKUnavailable (#603).
			return false, nil
		case err != nil:
			return false, err
		}
		eq := false
		if err := p.Use(func(b []byte) error { eq = subtle.ConstantTimeCompare(b, []byte(v)) == 1; return nil }); err != nil {
			return false, err
		}
		if !eq {
			return false, nil
		}
	}
	return true, nil
}
