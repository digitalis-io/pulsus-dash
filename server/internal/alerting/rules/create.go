package rules

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/zeebo/xxh3"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// CreateRule validates spec and writes the rule at version 1 in the organisation's root folder,
// owned by the caller, with its link rows, an alert_rule.create audit event whose diff adds the
// whole spec, and a notification at commit.
func (s *Service) CreateRule(ctx context.Context, rc *core.RequestCtx, raw []byte) (core.AlertRule, error) {
	res, err := s.CreateRuleKeyed(ctx, rc, raw, "", nil, core.RuleCreateOptions{})
	return res.Rule, err
}

// CreateRuleKeyed is CreateRule with its 201 body (render's; nil renders none) and an
// Idempotency-Key (#629; "" is none, else render is required). After the checks of a create (the
// spec, the data scope), the create's transaction takes the key's advisory lock, refuses a key a
// batch holds live (core.ErrIdempotencyKeyReused, #527), deletes up to 100 of the organisation's
// expired keys of each table and claims key for the new rule before inserting it; the answer (uid,
// ETag, body) is stored with the key before COMMIT. When a live key (under 24 h old) holds it,
// nothing else is written: the same canonical spec answers the stored answer verbatim (Replayed),
// whatever the rule has become since, to a caller who can read the rule (else
// core.ErrIdempotencyReplayForbidden), and another spec is core.ErrIdempotencyKeyReused. A
// concurrent create with the same key waits for the first to commit, then replays it.
//
// o.Paused creates the rule paused in the same write (#627): the row paused, an open pause span,
// one alert_rule.create event and no alert_rule.pause. The key's request hash binds the flag
// (createHash), so the same key and spec with the other flag is core.ErrIdempotencyKeyReused.
func (s *Service) CreateRuleKeyed(ctx context.Context, rc *core.RequestCtx, raw []byte, key core.IdempotencyKey, render core.RuleRender, o core.RuleCreateOptions) (core.RuleCreateResult, error) {
	if key != "" && !key.Valid() {
		return core.RuleCreateResult{}, errInvalidKey
	}
	if key != "" && render == nil {
		return core.RuleCreateResult{}, errNoRender
	}
	if o.UID == reservedUID {
		return core.RuleCreateResult{}, errUIDReserved
	}
	p, err := s.prepare(ctx, rc, raw)
	if err != nil {
		return core.RuleCreateResult{}, err
	}
	if err := s.checkCreate(ctx, rc, p.rule); err != nil {
		return core.RuleCreateResult{}, err
	}
	var out core.AlertRule
	var res core.RuleCreateResult
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("rules: new rule id: %w", err)
		}
		holder, err := uidHolder(ctx, tx, o.UID)
		if err != nil {
			return err
		}
		if holder != nil && holder.Deleted {
			id = holder.ID // the rule that comes back is the key's
		}
		if key != "" {
			first, claimed, err := s.claimKey(ctx, tx, key, createHash(p.hash, o), id)
			if err != nil || !claimed {
				if err == nil {
					err = s.checkReplay(ctx, rc, tx, first.UID)
				}
				if err == nil {
					res = core.RuleCreateResult{UID: first.UID, ETag: first.ETag, Body: first.Response, Replayed: true}
				}
				return err
			}
		}
		var old *importTarget
		if holder != nil {
			if old, err = s.deletedRule(ctx, rc, tx, *holder); err != nil {
				return err
			}
		}
		// No rule row lock on a create (the rule is new, or deletedRule locked it): the link locks of its boards, once, before
		// any board read (#579 §4).
		locks, err := s.lockLinks(ctx, tx, p.rule.Links)
		if err != nil {
			return err
		}
		if old != nil {
			out, err = s.restoreRule(ctx, rc, tx, *old, p, locks, o.Paused)
		} else {
			out, err = s.insertRule(ctx, rc, tx, id, p, "", locks, insertOpts{UID: o.UID, Paused: o.Paused})
		}
		if errors.Is(err, errUIDTaken) {
			return &core.UIDTakenError{}
		}
		if err != nil {
			return err
		}
		res = core.RuleCreateResult{Rule: out, UID: out.UID, ETag: out.ETag}
		if render == nil {
			return nil
		}
		if res.Body, err = render(out); err != nil {
			return fmt.Errorf("rules: render the create's answer: %w", err)
		}
		if key == "" {
			return nil
		}
		return tx.SetRuleIdempotencyResponse(ctx, key, out.UID, out.ETag, res.Body)
	})
	if err != nil {
		return core.RuleCreateResult{}, err
	}
	if res.Replayed {
		s.logger.InfoContext(ctx, "alert rule create replayed", "op", "create", "rule", res.UID, "request_id", rc.RequestID)
	} else {
		s.logger.InfoContext(ctx, "alert rule saved", "op", "create", "rule", out.UID, "version", out.Version,
			"links", len(out.LinkStatus), "keyed", key != "", "paused", o.Paused, "request_id", rc.RequestID)
	}
	return res, nil
}

// createHash is the request hash a single create's Idempotency-Key is claimed with (#627): the
// canonical spec's hash h for a live create (as before the flag existed, so a stored key of a live
// create still replays), sha256(h || "\x00paused") for a paused one.
//
// A uid the caller asks for is bound in the same way, after the flag.
func createHash(h [32]byte, o core.RuleCreateOptions) [32]byte {
	b := h[:]
	if o.Paused {
		b = append(b, "\x00paused"...)
	}
	if o.UID != "" {
		b = append(b, "\x00uid:"+o.UID...)
	}
	if len(b) == len(h) {
		return h
	}
	return sha256.Sum256(b)
}

// uidHolder is the rule with the uid, live or deleted, nil for none or for no uid. It holds the uid as an import does, so that two
// creates of it run one after the other.
func uidHolder(ctx context.Context, tx *store.OrgTx, uid string) (*store.ImportTarget, error) {
	if uid == "" {
		return nil, nil
	}
	if err := tx.LockImportUIDs(ctx, []string{uid}); err != nil {
		return nil, err
	}
	rows, err := tx.ImportTargets(ctx, []string{uid})
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return &rows[0], nil
}

// deletedRule locks the deleted rule have, which a create brings back. A rule that is live, that the caller may
// not read, or that is managed from its source is a *core.UIDTakenError; one that they may read but not change a
// *core.ForbiddenError.
func (s *Service) deletedRule(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, have store.ImportTarget) (*importTarget, error) {
	ref := core.RuleAuthzRef{ID: have.ID, UID: have.UID, OwnerTeam: have.OwnerTeam, Deleted: have.Deleted}
	ok, err := s.authz.RuleAllowed(ctx, rc, core.PermRuleRead, ref)
	switch {
	case err != nil:
		return nil, authzFailed(err)
	case !ok, have.Deleted && have.ManagedBy != "":
		return nil, &core.UIDTakenError{}
	case !have.Deleted:
		return nil, &core.UIDTakenError{UID: have.UID}
	}
	if err := s.checkWrite(ctx, rc, ref); err != nil {
		return nil, err
	}
	head, err := rulespec.Decode(have.Spec, have.SchemaVersion)
	if err != nil {
		return nil, err
	}
	locked, err := lockTargets(ctx, tx, []importTarget{{row: have, head: head}})
	if errors.Is(err, core.ErrImportChanged) {
		return nil, core.ErrUIDBusy
	}
	if err != nil {
		return nil, err
	}
	if !locked[0].Deleted || locked[0].ETag != have.ETag {
		return nil, core.ErrUIDBusy
	}
	return &importTarget{row: have, head: head}, nil
}

// errUIDReserved is a uid that is a path of its own.
var errUIDReserved = &rulespec.ValidationError{Fields: []rulespec.FieldError{{Pointer: "/uid", MessageKey: "rule.uid.reserved"}}}

// restoreRule brings a deleted rule back as its next version with p, at the top of Shared as any rule just created.
func (s *Service) restoreRule(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, old importTarget, p prepared, locks store.LinkLocks, paused bool) (core.AlertRule, error) {
	if err := checkTenant(ctx, tx, p.rule); err != nil {
		return core.AlertRule{}, err
	}
	root, err := tx.EnsureRootFolder(ctx)
	if err != nil {
		return core.AlertRule{}, err
	}
	if err := tx.RefileRules(ctx, []uuid.UUID{old.row.ID}, root); err != nil {
		return core.AlertRule{}, err
	}
	as := restoreLive
	if paused {
		as = restorePaused
	}
	var told []map[string]any
	if old.row.Folder != rootFolder {
		told = append(told, map[string]any{"op": "replace", "path": "/folder", "value": rootFolder})
	}
	if err := s.writeVersion(ctx, rc, tx, old.row.ID, old.row.UID, old.row.Version, old.head, p.rule, "alert_rule.restore", locks, "", as, told...); err != nil {
		return core.AlertRule{}, err
	}
	return readBack(ctx, tx, old.row.UID)
}

// errUIDTaken is an import's create whose uid a rule took since its read (#682): the import
// changed (core.ErrImportChanged).
var errUIDTaken = fmt.Errorf("rules: uid taken: %w", core.ErrImportChanged)

// insertOpts are the choices of insertRule (#682 §3.4). UID "" draws fresh uids (a create, a
// batch), else the rule takes exactly it (taken: errUIDTaken). Folder uuid.Nil is the
// organisation's root folder; In is its uid, for the audit event. Paused starts the rule paused with an open pause span. Source is
// the version's source ("" is 'ui') and Action the audit action ("" is alert_rule.create).
type insertOpts struct {
	UID, In        string
	Folder         uuid.UUID
	Paused         bool
	Source, Action string
}

// insertRule writes a prepared spec as a new rule id at version 1 (#527 §3.2, shared by a create,
// each spec of a batch and an import's create): the rule row (in o.Folder, under o.UID or a fresh
// uid, paused when o.Paused), the tenant's check (its pointer under prefix), the version, the link
// rows with their states against the boards of locks (which the caller took, #579), an audit
// event of o.Action whose diff adds the whole spec, and that it is paused or in a folder, the pause span of a paused rule and a
// notification at commit; it returns the rule as read back.
func (s *Service) insertRule(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, id uuid.UUID, p prepared, prefix string,
	locks store.LinkLocks, o insertOpts) (core.AlertRule, error) {
	diff, err := spec.Diff(nil, p.canon)
	if err != nil {
		return core.AlertRule{}, err
	}
	var told []map[string]any
	if o.Paused {
		told = append(told, map[string]any{"op": "add", "path": "/paused", "value": true})
	}
	if o.In != "" && o.In != rootFolder {
		told = append(told, map[string]any{"op": "add", "path": "/folder", "value": o.In})
	}
	if diff, err = spec.PatchWith(diff, told...); err != nil {
		return core.AlertRule{}, err
	}
	folder := o.Folder
	if folder == uuid.Nil {
		if folder, err = tx.EnsureRootFolder(ctx); err != nil {
			return core.AlertRule{}, err
		}
	}
	shard := int16(xxh3.Hash(id[:]) % shards) //nolint:gosec // < 256
	uid := ""
	if o.UID != "" {
		ok, err := tx.InsertRule(ctx, id, o.UID, folder, rc.Actor.ID, p.rule.Title, p.rule.Kind, shard, o.Paused)
		if err != nil {
			return core.AlertRule{}, err
		}
		if !ok {
			return core.AlertRule{}, errUIDTaken
		}
		uid = o.UID
	}
	for attempt := 0; uid == "" && attempt < uidAttempts; attempt++ {
		candidate, err := s.newUID()
		if err != nil {
			return core.AlertRule{}, err
		}
		ok, err := tx.InsertRule(ctx, id, candidate, folder, rc.Actor.ID, p.rule.Title, p.rule.Kind, shard, o.Paused)
		if err != nil {
			return core.AlertRule{}, err
		}
		if ok {
			uid = candidate
		}
	}
	if uid == "" {
		return core.AlertRule{}, errNoFreeUID
	}
	if err := checkTenant(ctx, tx, p.rule); err != nil {
		return core.AlertRule{}, withPrefix(err, prefix)
	}
	rows, err := linkstate.RuleRows(ctx, tx, locks, id, p.rule)
	if err != nil {
		return core.AlertRule{}, err
	}
	if err := tx.InsertRuleVersion(ctx, store.NewRuleVersion{RuleID: id, Version: 1, SchemaVersion: rulespec.SchemaVersionOf(p.rule),
		Spec: p.canon, ContentHash: p.hash[:], Author: rc.Actor, Source: o.Source}); err != nil {
		return core.AlertRule{}, err
	}
	if err := tx.ReplaceRuleLinks(ctx, id, rows); err != nil {
		return core.AlertRule{}, err
	}
	if o.Paused {
		if err := tx.OpenPauseSpan(ctx, id); err != nil {
			return core.AlertRule{}, err
		}
	}
	action := o.Action
	if action == "" {
		action = "alert_rule.create"
	}
	ev, err := s.event(rc, action, uid, diff)
	if err != nil {
		return core.AlertRule{}, err
	}
	if _, err := tx.AppendAudit(ctx, ev); err != nil {
		return core.AlertRule{}, err
	}
	if err := tx.NotifyRules(ctx, id); err != nil {
		return core.AlertRule{}, err
	}
	return readBack(ctx, tx, uid)
}

// withPrefix puts prefix before the body pointers of a refusal (#527 §3.1: a batch's spec i is
// /rules/<i>): a *rulespec.ValidationError's fields (relative to the spec, so prefix ends in
// /spec) and a *core.ForbiddenError's pointer (relative to an AlertRuleWrite body). Any other error,
// or an empty prefix, is returned as it is.
func withPrefix(err error, prefix string) error {
	if prefix == "" {
		return err
	}
	var ve *rulespec.ValidationError
	if errors.As(err, &ve) {
		out := make([]rulespec.FieldError, len(ve.Fields))
		for i, f := range ve.Fields {
			out[i] = rulespec.FieldError{Pointer: prefix + f.Pointer, MessageKey: f.MessageKey}
		}
		return &rulespec.ValidationError{Fields: out}
	}
	var fe *core.ForbiddenError
	if errors.As(err, &fe) && fe.Pointer != "" {
		c := *fe
		c.Pointer = prefix + fe.Pointer
		return &c
	}
	return err
}

// checkReplay asks alert.rule.read on the rule a held key created, deleted or not (#530 §4): a
// caller who cannot read it gets core.ErrIdempotencyReplayForbidden, never the stored answer
// (#527 §3.1; 403, was 422).
func (s *Service) checkReplay(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, uid string) error {
	ref, err := tx.RuleAuthzRef(ctx, uid)
	if errors.Is(err, core.ErrNotFound) {
		return core.ErrIdempotencyReplayForbidden
	}
	if err != nil {
		return err
	}
	ok, err := s.authz.RuleAllowed(ctx, rc, core.PermRuleRead, ref)
	if err != nil {
		return authzFailed(err)
	}
	if !ok {
		return core.ErrIdempotencyReplayForbidden
	}
	return nil
}

// lockKey takes key's advisory lock, refuses it when the other create path holds it live (batch
// true: a single create's key; false: a batch's) and prunes up to 100 expired keys of each table
// (#527 §3.1).
func lockKey(ctx context.Context, tx *store.OrgTx, key core.IdempotencyKey, batch bool) error {
	if err := tx.LockIdempotencyKey(ctx, key); err != nil {
		return err
	}
	live, err := tx.BatchIdempotencyKeyLive(ctx, key)
	if batch {
		live, err = tx.RuleIdempotencyKeyLive(ctx, key)
	}
	if err != nil {
		return err
	}
	if live {
		return core.ErrIdempotencyKeyReused
	}
	if _, err := tx.PruneRuleIdempotencyKeys(ctx); err != nil {
		return err
	}
	_, err = tx.PruneBatchIdempotencyKeys(ctx)
	return err
}

// claimKey locks and checks key (lockKey), then claims it for the rule id with the spec's hash.
// When a live key holds it, claimed is false and holder is its row with the stored answer; a
// holder sent with another spec is core.ErrIdempotencyKeyReused.
func (s *Service) claimKey(ctx context.Context, tx *store.OrgTx, key core.IdempotencyKey, hash [32]byte, id uuid.UUID) (store.RuleKeyHolder, bool, error) {
	var none store.RuleKeyHolder
	if err := lockKey(ctx, tx, key, false); err != nil {
		return none, false, err
	}
	ok, err := tx.ClaimRuleIdempotencyKey(ctx, key, hash[:], id)
	if err != nil || ok {
		return none, ok, err
	}
	h, err := tx.RuleIdempotencyKey(ctx, key)
	if errors.Is(err, core.ErrNotFound) {
		// The claim found the key live as of this transaction's now(), so this is not a 404.
		return none, false, errKeyUnreadable
	}
	if err != nil {
		return none, false, err
	}
	if !bytes.Equal(h.RequestHash, hash[:]) {
		return none, false, core.ErrIdempotencyKeyReused
	}
	return h, false, nil
}
