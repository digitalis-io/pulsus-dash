// Package contacts is the contact-point service (#600, ALR-061, ALR-062, T16-028, T18-020): the
// contact points of an organisation with write-only secrets, and the test send of one
// integration through the delivery worker's path.
//
// A write follows the secret store's owner contract in one organisation-bound transaction: the
// row is locked (or inserted), the body's secret inputs are resolved and validated in memory,
// ApplyAll seals them, the row is written with refs only, and the contact point's audit event
// comes last (#571 §4.1). Reads show only secret statuses.
package contacts

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// ownerTable is the secrets owner table of contact points.
const ownerTable = "contact_points"

// listMax is the most contact points a list shows.
const listMax = store.ContactPointListLimit - 1

// contactPointUIDs is the length of a generated contact point uid.
const contactPointUIDs = 12

// defaultIndex is the unique index of the organisation's default contact point; fallbackIndex
// that of its fallback (#577, built by migrate's follow-up step).
const (
	defaultIndex   = "contact_points_default"
	fallbackIndex  = "contact_points_fallback"
	heartbeatIndex = "contact_points_heartbeat" // #645
	// heartbeatCheck refuses a contact point both the heartbeat and the fallback (#645).
	heartbeatCheck = "contact_points_heartbeat_not_fallback"
)

// errHeartbeatFallback is a body making the heartbeat point the fallback too (#645 §3.5).
var errHeartbeatFallback = &core.FieldsError{Fields: []core.FieldIssue{{Pointer: "/isHeartbeat", Key: "contact.isHeartbeat.fallback"}}}

// heartbeatRefused refuses a heartbeat contact point with an ordered integration (#754, #756;
// incidentKind): the heartbeat is a firing Watchdog about once a minute under one group, so it would
// keep one incident open and page, never acting as a dead-man's switch. nil when integs has none.
func heartbeatRefused(integs []integ) error {
	kind := incidentKind(integs)
	if kind == "" {
		return nil
	}
	return &core.FieldsError{Fields: []core.FieldIssue{{Pointer: "/isHeartbeat", Key: "contact.isHeartbeat." + kind}}}
}

// errUnchanged rolls back a save that changes nothing.
var errUnchanged = errors.New("contacts: unchanged")

// hooks are itest hooks; nil in production.
type hooks struct {
	afterLock, beforeCAS, afterCAS, workDone, afterRowRead, afterLibraryRead, afterGate, deleted func()
}

func call(f func()) {
	if f != nil {
		f()
	}
}

// ErrDeliveryDisabled is the test send's answer while alerting.delivery.enabled is false (#617).
var ErrDeliveryDisabled = core.ErrDeliveryDisabled

// Service implements core.ContactPoints over the store and the secret store.
type Service struct {
	eng      *templates.Engine
	redact   redact.Loader
	db       *store.Db
	sec      *secrets.Store
	logger   *slog.Logger
	now      func() time.Time
	hooks    hooks
	delivery bool
	// authz is the caller's rule scope for used-by and delete (#635; nil: Roles); policies the
	// compiled policy versions used-by reads.
	authz    core.Authorizer
	policies *policy.Cache
}

var _ core.ContactPoints = (*Service)(nil)

// New returns the service over db (the pulsus_app pool) and sec, the secret store the delivery
// worker uses too; a nil logger discards. deliveryEnabled is alerting.delivery.enabled: without
// it a test send answers ErrDeliveryDisabled (#617). eng is the process's template engine (the
// worker's too, #573); nil makes one.
func New(db *store.Db, sec *secrets.Store, logger *slog.Logger, deliveryEnabled bool, eng *templates.Engine) *Service {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	if eng == nil {
		eng = templates.New()
	}
	loader, err := redact.NewLoader(redact.LoaderOptions{Logger: logger})
	if err != nil {
		panic(err) // without a registerer the loader cannot fail
	}
	return &Service{eng: eng, redact: loader, db: db, sec: sec, logger: logger, now: time.Now, delivery: deliveryEnabled, policies: policy.NewCache()}
}

// checkTemplates is the engine's save check of the overrides over the integrations' kinds
// (#573 §4.2), in the save's transaction: with the organisation's library held shared until
// COMMIT (#628 §4.2), so a library write cannot strand what the save commits. Every failure in
// one *core.FieldsError.
func (s *Service) checkTemplates(ctx context.Context, tx *store.OrgTx, p *prepared) error {
	if p.Templates.IsZero() {
		return nil
	}
	lib, err := s.storedLibrary(ctx, tx)
	if err != nil {
		return err
	}
	kinds := make([]string, 0, len(p.Integrations))
	for _, in := range p.Integrations {
		if in.Kind != "" && !slices.Contains(kinds, in.Kind) {
			kinds = append(kinds, in.Kind)
		}
	}
	if bad := s.eng.Validate(kinds, p.Templates, lib); len(bad) > 0 {
		slices.SortFunc(bad, func(a, b core.FieldIssue) int { return strings.Compare(a.Pointer, b.Pointer) })
		return &core.FieldsError{Fields: bad}
	}
	return nil
}

// PreviewTemplates renders the sample notification for kind with the overrides under the
// organisation's redaction policy, read in its own transaction as the worker reads it (#573
// §3.3), with the organisation's library read there too (#628): the stored one, or with draft
// replacing or adding an entry for this preview only. An unusable policy is redact.ErrPolicy.
func (s *Service) PreviewTemplates(ctx context.Context, rc *core.RequestCtx, kind string, o core.ContactPointTemplates, draft *core.TemplateDraft) (templates.PreviewResult, error) {
	var rp redact.Policy
	var lib []model.NamedTemplate
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if rp, err = s.redact.PolicyFor(ctx, rc.Org, tx); err != nil {
			return err
		}
		lib, err = previewLibrary(ctx, tx)
		return err
	})
	if err != nil {
		return templates.PreviewResult{}, err
	}
	if draft != nil {
		return s.eng.PreviewDraft(ctx, kind, o, lib, model.NamedTemplate{Name: draft.Name, Body: draft.Body}, rp)
	}
	l, _ := s.eng.ResolveLibrary(rc.Org, lib).(*templates.Library)
	return s.eng.Preview(ctx, kind, o, l, rp)
}

// mapErr maps the store's and the secret store's errors to the API's (§3.1): a second default
// or fallback (23505 on contact_points_default or contact_points_fallback, seen after the
// rollback) is a conflict; a missing KEK is
// ErrSecretStoreUnconfigured; an unreadable secret ErrSecretUnreadable.
func mapErr(err error) error {
	switch {
	case err == nil:
		return nil
	case store.UniqueConstraint(err) == defaultIndex:
		return &core.ContactPointConflictError{Reason: core.ConflictDefaultTaken}
	case store.UniqueConstraint(err) == fallbackIndex:
		return &core.ContactPointConflictError{Reason: core.ConflictFallbackTaken}
	case store.UniqueConstraint(err) == heartbeatIndex:
		return &core.ContactPointConflictError{Reason: core.ConflictHeartbeatTaken}
	case store.CheckConstraint(err) == heartbeatCheck:
		return errHeartbeatFallback
	case errors.Is(err, secrets.ErrDisabled):
		return core.ErrSecretStoreUnconfigured
	case errors.Is(err, secrets.ErrKEKUnavailable), errors.Is(err, secrets.ErrBinding):
		return core.ErrSecretUnreadable
	}
	return err
}

// audit appends an audit event of the contact point subject, which has the uid, or had it until now.
func (s *Service) audit(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, action, uid string, subject uuid.UUID, diff []byte) error {
	return s.auditKind(ctx, tx, rc, "contact_point", action, uid, subject, diff)
}

// auditKind appends one audit event of a resource kind (T11-017); subject is uuid.Nil for a kind without (core.AuditEvent).
func (s *Service) auditKind(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, kind, action, id string, subject uuid.UUID, diff []byte) error {
	eid, err := core.NewID()
	if err != nil {
		return fmt.Errorf("contacts: audit id: %w", err)
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: eid, At: s.now(), Actor: rc.Actor, Action: action, ResourceKind: kind,
		ResourceID: id, RequestID: rc.RequestID, Diff: diff, Subject: subject})
	return err
}

// read is step 8: the live row and its secrets' statuses as the read view.
func (s *Service) read(ctx context.Context, tx *store.OrgTx, uid string) (core.ContactPoint, error) {
	row, err := tx.ContactPointByUID(ctx, uid)
	if err != nil {
		return core.ContactPoint{}, err
	}
	return s.view(ctx, tx, row)
}

func (s *Service) view(ctx context.Context, tx *store.OrgTx, row store.ContactPointRow) (core.ContactPoint, error) {
	st, err := s.sec.Statuses(ctx, tx, ownerTable, row.ID)
	if err != nil {
		return core.ContactPoint{}, err
	}
	out, err := readView(row, st)
	if err != nil {
		return core.ContactPoint{}, err
	}
	// The deployment's rate-limit activation (#633): a limit or digest is enforced only while active.
	out.LimitsState, err = tx.LimitsState(ctx)
	return out, err
}

// stale is the conflict of a stale If-Match, with the contact point as it is under the lock.
func (s *Service) stale(ctx context.Context, tx *store.OrgTx, row store.ContactPointRow) error {
	cur, err := s.view(ctx, tx, row)
	if err != nil {
		return err
	}
	return &core.ContactPointConflictError{Reason: core.ConflictStale, Current: &cur}
}

// ListContactPoints returns at most 1000 live contact points by lower(name), uid, and whether
// there were more. Their route counts come from a second read (#763 §3.1): when the policy cannot
// be read the list still answers, without them, since the rule editor needs it.
func (s *Service) ListContactPoints(ctx context.Context, rc *core.RequestCtx) ([]core.ContactPointSummary, bool, error) {
	var rows []store.ContactPointSummaryRow
	var marked map[string]map[string]string
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if rows, err = tx.ListContactPoints(ctx); err != nil {
			return err
		}
		marked, err = tx.LastFailedIntegrations(ctx)
		return err
	})
	if err != nil {
		return nil, false, err
	}
	truncated := len(rows) > listMax
	if truncated {
		rows = rows[:listMax]
	}
	out := make([]core.ContactPointSummary, 0, len(rows))
	for _, r := range rows {
		sum := core.ContactPointSummary{UID: r.UID, Name: r.Name, IsDefault: r.IsDefault, IsFallback: r.IsFallback, IsHeartbeat: r.IsHeartbeat,
			Version: r.Version, UpdatedAt: r.UpdatedAt.UTC(), ManagedBy: r.ManagedBy,
			Integrations: make([]core.ContactPointIntegrationSummary, 0, len(r.Integrations))}
		for _, i := range r.Integrations {
			sum.Integrations = append(sum.Integrations, core.ContactPointIntegrationSummary{UID: i.UID, Kind: i.Kind, Disabled: i.Disabled})
			if !i.Disabled && marked[r.UID][i.UID] == i.Kind {
				sum.LastFailed = append(sum.LastFailed, i.UID)
			}
		}
		out = append(out, sum)
	}
	counts, err := s.routeCounts(ctx, rc, out)
	if err != nil {
		if ctx.Err() != nil {
			return nil, false, err
		}
		s.logger.WarnContext(ctx, "contact point route counts", "error", err.Error(), "request_id", rc.RequestID)
		return out, truncated, nil
	}
	for i := range out {
		n := counts[out[i].UID]
		out[i].RouteCount = &n
	}
	return out, truncated, nil
}

// GetContactPoint returns a live contact point's read view, or core.ErrNotFound. The row, its
// secrets' statuses and its health over the last hour (#615) and 7 days (#765) are read in one
// REPEATABLE READ snapshot, so the version and its statuses always belong together (#600 review r1).
func (s *Service) GetContactPoint(ctx context.Context, rc *core.RequestCtx, uid string) (core.ContactPoint, error) {
	var out core.ContactPoint
	err := s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		row, err := tx.ContactPointByUID(ctx, uid)
		if err != nil {
			return err
		}
		call(s.hooks.afterRowRead)
		if out, err = s.view(ctx, tx, row); err != nil {
			return err
		}
		h, err := tx.ContactPointHealth(ctx, row.ID, s.now().Add(-core.DeliveryHealthWindow))
		if err != nil {
			return err
		}
		rec, err := tx.ContactPointWeek(ctx, row.ID)
		if err != nil {
			return err
		}
		h.Week = week(rec, out.Integrations)
		out.Health = &h
		return nil
	})
	return out, mapErr(err)
}

// apply is steps 4 and 5: ApplyAll over the inputs (the #571 lock order; secret.* audit events),
// then each set slot gets its ref and the refs are checked. It returns the canonical
// integrations.
func (s *Service) apply(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, owner secrets.OwnerRow, p *prepared) ([]byte, error) {
	refs, err := s.sec.ApplyAll(ctx, tx, rc.Actor, owner, p.Inputs)
	if err != nil {
		return nil, err
	}
	if err := seal(p, refs); err != nil {
		return nil, err
	}
	return canonicalIntegrations(p.Integrations)
}

func deliveryJSON(d core.ContactPointDelivery) ([]byte, error) { return spec.Canonical(d) }

// auditFreed records that the deleted contact point subject gave uid up and has the uid fresh now.
func (s *Service) auditFreed(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, subject uuid.UUID, uid, fresh string) error {
	diff, err := spec.Canonical([]map[string]any{{"op": "test", "path": "/uid", "value": uid}, {"op": "replace", "path": "/uid", "value": fresh}})
	if err != nil {
		return err
	}
	return s.audit(ctx, tx, rc, "contact_point.uid.free", uid, subject, diff)
}

// CreateContactPoint creates a contact point at version 1, or at the next version of a deleted one whose uid it asks for (#600 §4): the row is inserted with no
// integrations, the secrets are sealed, then the integrations are written with refs only, and
// contact_point.create is audited last. A create sent again under its uid is uid_taken, whatever
// roles it asks for (#801).
func (s *Service) CreateContactPoint(ctx context.Context, rc *core.RequestCtx, body []byte) (core.ContactPoint, error) {
	p, err := prepare(body, "", nil)
	if err != nil {
		return core.ContactPoint{}, err
	}
	tpl, err := templatesJSON(p.Templates)
	if err != nil {
		return core.ContactPoint{}, err
	}
	if p.UID == "" {
		if p.UID, err = randomID(contactPointUIDs); err != nil {
			return core.ContactPoint{}, err
		}
	}
	delivery, err := deliveryJSON(p.Delivery)
	if err != nil {
		return core.ContactPoint{}, err
	}
	var out core.ContactPoint
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := s.checkTemplates(ctx, tx, p); err != nil {
			return err
		}
		if _, err := s.gateWebhookAuth(ctx, tx, p); err != nil {
			return err
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("contacts: new id: %w", err)
		}
		fallback := p.IsFallback != nil && *p.IsFallback
		heartbeat := p.IsHeartbeat != nil && *p.IsHeartbeat
		if fallback && heartbeat {
			return errHeartbeatFallback
		}
		if heartbeat {
			if err := heartbeatRefused(p.Integrations); err != nil {
				return err
			}
		}
		if fallback {
			if err := fallbackFree(ctx, tx, id); err != nil {
				return err
			}
		}
		if heartbeat {
			if err := heartbeatFree(ctx, tx, id); err != nil {
				return err
			}
		}
		// A deleted contact point gives its uid up. This is a new row, which nothing of that one hangs on: no secret, and no message that
		// still waits for it.
		fresh, err := randomID(contactPointUIDs)
		if err != nil {
			return err
		}
		freed, err := tx.FreeContactPointUID(ctx, p.UID, fresh)
		if err != nil {
			return err
		}
		// The insert locks the new row: ApplyAll's precondition.
		ok, err := tx.CreateContactPoint(ctx, store.ContactPointRow{ID: id, UID: p.UID, Name: p.Name, Delivery: delivery, IsDefault: p.IsDefault,
			IsFallback: fallback, IsHeartbeat: heartbeat, Templates: tpl}, freed)
		if err != nil {
			return err
		}
		if !ok {
			return &core.ContactPointConflictError{Reason: core.ConflictUIDTaken}
		}
		dests := destinationsOf(p)
		integs, err := s.apply(ctx, tx, rc, secrets.OwnerRow{Table: ownerTable, ID: id, RequestID: rc.RequestID}, p)
		if err != nil {
			return err
		}
		if err := tx.SetContactPointIntegrations(ctx, id, integs); err != nil {
			return err
		}
		view, err := auditView(p.UID, p.Name, p.IsDefault, flags{fallback, heartbeat}, p.Delivery, p.Integrations, p.Templates)
		if err != nil {
			return err
		}
		diff, err := spec.Diff(nil, view)
		if err != nil {
			return err
		}
		if freed != nil { // after the secrets, whose events come first
			if err := s.auditFreed(ctx, tx, rc, freed.ID, p.UID, fresh); err != nil {
				return err
			}
		}
		if err := s.audit(ctx, tx, rc, "contact_point.create", p.UID, id, diff); err != nil {
			return err
		}
		if heartbeat {
			// The evaluators discover the new heartbeat organisation at once (#645 §4.1).
			if err := tx.NotifyAlertingRules(ctx); err != nil {
				return err
			}
		}
		if out, err = s.read(ctx, tx, p.UID); err != nil {
			return err
		}
		return recordHosts(ctx, tx, id, dests, p.Integrations, 0, out.Version)
	})
	if err != nil {
		return core.ContactPoint{}, s.uidFirst(ctx, rc, p.UID, mapErr(err))
	}
	s.logger.InfoContext(ctx, "contact point saved", "op", "create", "contact_point", out.UID, "version", out.Version,
		"integrations", len(out.Integrations), "request_id", rc.RequestID)
	return out, nil
}

// uidFirst turns the refusal of a create whose role is taken into uid_taken when its uid is too
// (#801): the holder is then most likely the same create, sent before, whose answer was lost, and
// only uid_taken tells the client to look for it. The uid is read once the refused transaction has
// rolled back, so the create takes no lock for it; what refused the role has committed by then.
func (s *Service) uidFirst(ctx context.Context, rc *core.RequestCtx, uid string, refused error) error {
	var c *core.ContactPointConflictError
	if !errors.As(refused, &c) {
		return refused
	}
	switch c.Reason {
	case core.ConflictDefaultTaken, core.ConflictFallbackTaken, core.ConflictHeartbeatTaken:
	default:
		return refused
	}
	var taken bool
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		taken, err = tx.ContactPointUIDTaken(ctx, uid)
		return err
	})
	switch {
	case err != nil:
		return fmt.Errorf("contacts: uid of a refused create: %w", err)
	case taken:
		return &core.ContactPointConflictError{Reason: core.ConflictUIDTaken}
	}
	return refused
}

// SaveContactPoint saves body as the next version when ifMatch equals the version (T11-005). A
// save that changes no row field and sets or clears no stored secret writes nothing (Changed
// false).
func (s *Service) SaveContactPoint(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, body []byte) (core.ContactPointSaveResult, error) {
	var res core.ContactPointSaveResult
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		row, err := tx.LockContactPoint(ctx, uid)
		if err != nil {
			return err
		}
		if provisioned(row) {
			return &core.ContactPointConflictError{Reason: core.ConflictManaged}
		}
		if row.Version != ifMatch {
			return s.stale(ctx, tx, row)
		}
		stored, err := decodeStored(row.Integrations)
		if err != nil {
			return err
		}
		storedDel, err := storedDelivery(row.Delivery)
		if err != nil {
			return err
		}
		p, err := prepare(body, uid, stored)
		if err != nil {
			return err
		}
		if err := s.checkTemplates(ctx, tx, p); err != nil {
			return err
		}
		// The roll-out gate (#602): under the contact point's FOR UPDATE, taken above.
		authUIDs, err := s.gateWebhookAuth(ctx, tx, p)
		if err != nil {
			return err
		}
		tpl, err := templatesJSON(p.Templates)
		if err != nil {
			return err
		}
		storedTpl, err := storedTemplates(row.Templates)
		if err != nil {
			return err
		}
		oldTpl, err := templatesJSON(storedTpl)
		if err != nil {
			return err
		}
		// Every secret row of the owner, referenced or not (an unsupported kind's, an orphan),
		// is cleared unless the request keeps or sets its field.
		st, err := s.sec.Statuses(ctx, tx, ownerTable, row.ID)
		if err != nil {
			return err
		}
		fields := make([]string, 0, len(st))
		for f := range st {
			fields = append(fields, f)
		}
		p.clearFields(fields)
		dests := destinationsOf(p)
		integs, err := s.apply(ctx, tx, rc, secrets.OwnerRow{Table: ownerTable, ID: row.ID, RequestID: rc.RequestID}, p)
		if err != nil {
			return err
		}
		delivery, err := deliveryJSON(p.Delivery)
		if err != nil {
			return err
		}
		oldIntegs, err := canonicalIntegrations(stored)
		if err != nil {
			return err
		}
		oldDelivery, err := deliveryJSON(storedDel)
		if err != nil {
			return err
		}
		fallback := row.IsFallback
		if p.IsFallback != nil {
			fallback = *p.IsFallback
		}
		heartbeat := row.IsHeartbeat
		if p.IsHeartbeat != nil {
			heartbeat = *p.IsHeartbeat
		}
		if fallback && heartbeat {
			return errHeartbeatFallback
		}
		if heartbeat {
			if err := heartbeatRefused(p.Integrations); err != nil {
				return err
			}
		}
		if fallback && !row.IsFallback {
			if err := fallbackFree(ctx, tx, row.ID); err != nil {
				return err
			}
		}
		if heartbeat && !row.IsHeartbeat {
			if err := heartbeatFree(ctx, tx, row.ID); err != nil {
				return err
			}
		}
		if p.Name == row.Name && p.IsDefault == row.IsDefault && fallback == row.IsFallback && heartbeat == row.IsHeartbeat &&
			bytes.Equal(delivery, oldDelivery) &&
			bytes.Equal(integs, oldIntegs) &&
			bytes.Equal(tpl, oldTpl) && !secretsChanged(p) {
			// Nothing to write: the transaction rolls back (no secret SQL wrote anything either).
			if res.ContactPoint, err = s.view(ctx, tx, row); err != nil {
				return err
			}
			return errUnchanged
		}
		if err := tx.UpdateContactPoint(ctx, store.ContactPointRow{ID: row.ID, Name: p.Name, Integrations: integs, Delivery: delivery,
			IsDefault: p.IsDefault, IsFallback: fallback, IsHeartbeat: heartbeat, Templates: tpl}); err != nil {
			return err
		}
		if err := hideAuthJobs(ctx, tx, row.ID, authUIDs); err != nil {
			return err
		}
		if heartbeat != row.IsHeartbeat {
			if err := tx.NotifyAlertingRules(ctx); err != nil {
				return err
			}
		}
		before, err := auditView(uid, row.Name, row.IsDefault, flags{row.IsFallback, row.IsHeartbeat}, storedDel, stored, storedTpl)
		if err != nil {
			return err
		}
		after, err := auditView(uid, p.Name, p.IsDefault, flags{fallback, heartbeat}, p.Delivery, p.Integrations, p.Templates)
		if err != nil {
			return err
		}
		diff, err := spec.Diff(before, after)
		if err != nil {
			return err
		}
		if err := s.audit(ctx, tx, rc, "contact_point.update", uid, row.ID, diff); err != nil {
			return err
		}
		if res.ContactPoint, err = s.read(ctx, tx, uid); err != nil {
			return err
		}
		res.Changed = true
		// The integrations' destination hosts at the new version (#633 §4.6).
		return recordHosts(ctx, tx, row.ID, dests, p.Integrations, row.Version, res.ContactPoint.Version)
	})
	if errors.Is(err, errUnchanged) {
		return res, nil
	}
	if err != nil {
		return core.ContactPointSaveResult{}, mapErr(err)
	}
	s.logger.InfoContext(ctx, "contact point saved", "op", "update", "contact_point", uid, "version", res.ContactPoint.Version,
		"integrations", len(res.ContactPoint.Integrations), "request_id", rc.RequestID)
	return res, nil
}

// secretsChanged reports whether the inputs set a value or clear a stored secret.
func secretsChanged(p *prepared) bool {
	if len(p.sets) > 0 {
		return true
	}
	for f, in := range p.Inputs {
		if p.storedFields[f] && in.Op() == secrets.OpClear {
			return true
		}
	}
	return false
}

// DeleteContactPoint soft-deletes a contact point when ifMatch equals its version: its secrets
// are deleted (secret.delete each), then contact_point.delete is audited. Its uid can be
// given to a new one; its pending jobs fail as "contact point deleted". One that a route of the routed or
// head version places alerts under needs an organisation-wide caller and confirm, its used-by
// digest, recomputed under the contact point's and the routing lock (#635 §3.3): a
// *policy.UsedByRefusal otherwise. When only a policy version that nothing goes by any more stands in the
// way, the delete puts the newest one in use (#771).
func (s *Service) DeleteContactPoint(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, confirm string) error {
	set, err := s.readable(ctx, rc)
	if err != nil {
		return err
	}
	var moved store.PolicyUse // the versions before and after, when the delete put the newest in use
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		row, err := tx.LockContactPoint(ctx, uid)
		if err != nil {
			return err
		}
		if err := tx.LockRouting(ctx); err != nil {
			return err
		}
		// The deployment heartbeat's point may be deleted: that is the operator's removal step
		// (#645 §3.8); any other provisioned point is not the API's to delete.
		if provisioned(row) && (row.ManagedBy == nil || *row.ManagedBy != core.DeploymentHeartbeatOwner) {
			return &core.ContactPointConflictError{Reason: core.ConflictManaged}
		}
		if row.Version != ifMatch {
			return s.stale(ctx, tx, row)
		}
		u, err := s.use(ctx, tx, rc.Org, row, set)
		if err != nil {
			return err
		}
		if err := confirmDelete(u.forDelete, set, confirm); err != nil {
			return err
		}
		if !u.forDelete.Deletable {
			return errHeld
		}
		if _, err := s.sec.DeleteOwner(ctx, tx, rc.Actor, secrets.OwnerRow{Table: ownerTable, ID: row.ID, RequestID: rc.RequestID}); err != nil {
			return err
		}
		if row.IsHeartbeat {
			if err := tx.NotifyAlertingRules(ctx); err != nil {
				return err
			}
		}
		// The audit entry waits for the organisation's audit lock, so it too comes ahead of remove; it
		// has the change of the version in use, if there is one.
		var diff []byte
		if u.moves {
			moved = u.policy
			if diff, err = spec.Diff(versionInUse(moved.Routed), versionInUse(moved.Head)); err != nil {
				return err
			}
		}
		if err := s.audit(ctx, tx, rc, "contact_point.delete", uid, row.ID, diff); err != nil {
			return err
		}
		if err := remove(ctx, tx, row.ID, u); err != nil {
			return err
		}
		call(s.hooks.deleted)
		return nil
	})
	if errors.Is(err, errHeld) || store.SQLState(err) == sqlstateInUse {
		return s.inUse(ctx, rc, uid)
	}
	if err != nil {
		return mapErr(err)
	}
	if moved.Head > 0 {
		s.logger.InfoContext(ctx, "alerting_policy_switched", "org", rc.Org.String(), "from", moved.Routed, "version", moved.Head,
			"by", "contact point delete", "contact_point", uid, "request_id", rc.RequestID)
	}
	s.logger.InfoContext(ctx, "contact point deleted", "op", "delete", "contact_point", uid, "request_id", rc.RequestID)
	return nil
}

// versionInUse is the audit image of the policy version in use.
func versionInUse(v int64) []byte { return fmt.Appendf(nil, `{"policyVersionInUse":%d}`, v) }

// sqlstateInUse is the in-use trigger's refusal (#575): a policy or a group names the contact
// point being deleted.
const sqlstateInUse = "PD409"

// inUse is the conflict of a delete the in-use trigger refused, with what names the contact
// point (read after the refused transaction rolled back).
func (s *Service) inUse(ctx context.Context, rc *core.RequestCtx, uid string) error {
	var refs store.PolicyRefs
	var use store.PolicyUse
	err := s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if refs, err = tx.PolicyRefsInUse(ctx, uid); err != nil {
			return err
		}
		use, err = tx.PolicyUse(ctx)
		return err
	})
	if err != nil {
		return fmt.Errorf("contacts: policy references: %w", err)
	}
	refs.Versions = use.Holding(refs.Versions)
	if len(refs.Versions) == 0 && refs.Groups == 0 {
		// What held it is over by now, or the leader wrote for longer than the trigger waits.
		return &core.ContactPointConflictError{Reason: core.ConflictBusy}
	}
	s.logger.InfoContext(ctx, "contact point in use", "op", "delete", "contact_point", uid, "versions", len(refs.Versions), "groups", refs.Groups,
		"request_id", rc.RequestID)
	return &core.ContactPointConflictError{Reason: core.ConflictInUse, Refs: &core.ContactPointRefs{Versions: refs.Versions,
		Groups: refs.Groups, Newest: use.Head, SendingOff: !s.delivery && !use.Dispatching}}
}

// fallbackFree takes the organisation's contact-point flag lock and refuses with fallback_taken
// when a live contact point other than id is the fallback (#577, T16-017: one fallback per
// organisation; the unique index contact_points_fallback backs it).
func fallbackFree(ctx context.Context, tx *store.OrgTx, id uuid.UUID) error {
	taken, err := tx.FallbackTaken(ctx, id)
	if err != nil {
		return err
	}
	if taken {
		return &core.ContactPointConflictError{Reason: core.ConflictFallbackTaken}
	}
	return nil
}

// heartbeatFree takes the organisation's contact-point flag lock and refuses with heartbeat_taken
// when a live contact point other than id is the heartbeat point (#645; the unique index
// contact_points_heartbeat backs it).
func heartbeatFree(ctx context.Context, tx *store.OrgTx, id uuid.UUID) error {
	taken, err := tx.HeartbeatTaken(ctx, id)
	if err != nil {
		return err
	}
	if taken {
		return &core.ContactPointConflictError{Reason: core.ConflictHeartbeatTaken}
	}
	return nil
}

// provisioned reports whether row is a provisioned contact point (managed_by provisioning:…).
func provisioned(row store.ContactPointRow) bool {
	return row.ManagedBy != nil && strings.HasPrefix(*row.ManagedBy, core.ProvisioningPrefix)
}
