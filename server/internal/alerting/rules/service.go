// Package rules is the alert rule store (#524 Part A, T16 §4.17, ADR-0069): rules as versioned
// documents in Postgres, saved with optimistic concurrency (T11-005), an immutable version per
// change, one hash-chained audit event per write (T11-006, T11-017), the rule's link rows
// rewritten from spec.links as 'unverified' (T16-032; states are #579), and a
// dash_alerting_rules notification at commit (ADR-0073). Boards are never read for a save nor
// changed (ALR-088); a save whose queries the caller's data scope does not cover is refused
// before any write (T16-036).
package rules

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/zeebo/xxh3"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// uidAttempts bounds the retries of CreateRule when a new uid is taken.
const uidAttempts = 5

// shards is the number of evaluation shards (alert_rules.shard, T16 §4.2.1).
const shards = 256

// errNoFreeUID is returned when uidAttempts fresh uids were all taken.
var errNoFreeUID = errors.New("rules: no free uid")

// errInvalidKey is an Idempotency-Key outside core.IdempotencyKey.Valid; the gateway refuses one
// with a 400 before the service is called.
var errInvalidKey = errors.New("rules: invalid idempotency key")

// errNoRender is a keyed create without a renderer: its answer could not be stored.
var errNoRender = errors.New("rules: a keyed create needs its answer rendered")

// errKeyUnreadable is a key the claim found held whose row the next statement did not read.
var errKeyUnreadable = errors.New("rules: idempotency key held but not readable")

// Service implements core.AlertRules over the store.
type Service struct {
	db     *store.Db
	scope  RuleScope
	now    func() time.Time
	newUID func() (string, error)
	logger *slog.Logger
	// pol is the redaction policy loader of the list's displayed titles (#576 review r1 #2).
	pol redact.Loader
}

var _ core.AlertRules = (*Service)(nil)

// New returns the service over db (the pulsus_app pool) with the production scope gate; a nil
// logger discards.
func New(db *store.Db, logger *slog.Logger) *Service { return NewWithScope(db, logger, ScopeGate{}) }

// Options are the seams of NewWith: Scope (nil: ScopeGate) and Authz (nil: authz.Local).
type Options struct {
	Scope RuleScope
	Authz core.Authorizer
}

// NewWith is New with opts.
func NewWith(db *store.Db, logger *slog.Logger, opts Options) *Service {
	s := opts.Scope
	if s == nil {
		s = ScopeGate{}
	}
	return NewWithScope(db, logger, s)
}

// NewWithScope is New with another RuleScope (the tests' seam).
func NewWithScope(db *store.Db, logger *slog.Logger, s RuleScope) *Service {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	// A loader of its own until serve shares the process's (SetRedaction); it registers no metric.
	pol, _ := redact.NewLoader(redact.LoaderOptions{Logger: logger})
	return &Service{db: db, scope: s, now: time.Now, newUID: boards.NewUID, logger: logger, pol: pol}
}

// SetRedaction makes the list redact its titles with the process's policy loader (one per
// process, #604).
func (s *Service) SetRedaction(l redact.Loader) {
	if l != nil {
		s.pol = l
	}
}

// listStatementTimeout bounds each statement of the rule list (#576 §4.1).
const listStatementTimeout = 5 * time.Second

// toRule converts a head and its link rows into the API's rule: the spec decoded at its schema
// version (ErrSchemaTooNew past this build's) and in canonical form.
func toRule(h store.RuleHead, links []core.RuleLinkStatus) (core.AlertRule, error) {
	r, err := rulespec.Decode(h.Spec, h.SchemaVersion)
	if err != nil {
		return core.AlertRule{}, err
	}
	canon, err := rulespec.Canonical(r)
	if err != nil {
		return core.AlertRule{}, err
	}
	if links == nil {
		links = []core.RuleLinkStatus{}
	}
	return core.AlertRule{
		RuleSummary: core.RuleSummary{UID: h.UID, Title: h.Title, Kind: h.Kind, Severity: r.Severity, Version: h.Version,
			UpdatedAt: h.UpdatedAt, UpdatedBy: h.Author, Links: h.Links, Paused: h.Paused},
		ID: h.ID, ETag: h.ETag, SchemaVersion: rulespec.SchemaVersion, Spec: canon, LinkStatus: links,
	}, nil
}

// readBack reads a live rule's head and its link rows.
func readBack(ctx context.Context, tx *store.OrgTx, uid string) (core.AlertRule, error) {
	h, err := tx.RuleHead(ctx, uid)
	if err != nil {
		return core.AlertRule{}, err
	}
	links, err := tx.RuleLinks(ctx, h.ID)
	if err != nil {
		return core.AlertRule{}, err
	}
	return toRule(h, links)
}

func (s *Service) event(rc *core.RequestCtx, action, uid string, diff []byte) (core.AuditEvent, error) {
	id, err := core.NewID()
	if err != nil {
		return core.AuditEvent{}, fmt.Errorf("rules: new audit id: %w", err)
	}
	return core.AuditEvent{ID: id, At: s.now(), Actor: rc.Actor, Action: action, ResourceKind: "alert_rule",
		ResourceID: uid, RequestID: rc.RequestID, Diff: diff}, nil
}

// prepared is a spec after step 0 of a save (plan #524 §4): parsed, canonical, hashed.
type prepared struct {
	rule  rulespec.Rule
	canon []byte
	hash  [32]byte
}

// prepare parses, canonicalises and hashes raw, then asks the scope gate whether rc may save the
// rule's queries; nothing is opened before both pass.
func (s *Service) prepare(ctx context.Context, rc *core.RequestCtx, raw []byte) (prepared, error) {
	r, err := rulespec.Parse(raw)
	if err != nil {
		return prepared{}, err
	}
	canon, err := rulespec.Canonical(r)
	if err != nil {
		return prepared{}, err
	}
	tenant := ""
	if r.Tenant != nil {
		tenant = *r.Tenant
	}
	if err := s.scope.Cover(ctx, rc, tenant, r.Queries); err != nil {
		return prepared{}, err
	}
	return prepared{rule: r, canon: canon, hash: rulespec.ContentHash(canon)}, nil
}

// checkTenant refuses a tenant that names no binding of the organisation (step 1b).
func checkTenant(ctx context.Context, tx *store.OrgTx, r rulespec.Rule) error {
	if r.Tenant == nil {
		return nil
	}
	ok, err := tx.TenantBindingExists(ctx, *r.Tenant)
	if err != nil {
		return err
	}
	if !ok {
		return &rulespec.ValidationError{Fields: []rulespec.FieldError{{Pointer: "/tenant", MessageKey: "rule.tenant.unknown"}}}
	}
	return nil
}

// linkRows are the rule's link rows (step 2): each with the rule-side hash of its refs and the
// source hash it was made with.
func linkRows(r rulespec.Rule) ([]store.RuleLinkRow, error) {
	qs := make([]alertlinks.Query, 0, len(r.Queries))
	for _, q := range r.Queries {
		qs = append(qs, alertlinks.Query{Ref: q.Ref, Lang: q.Lang, Text: q.Text})
	}
	rows := make([]store.RuleLinkRow, 0, len(r.Links))
	for _, l := range r.Links {
		ruleHash, err := alertlinks.QueryHash(qs, l.Refs)
		if err != nil {
			return nil, fmt.Errorf("rules: link %s/%s: %w", l.Board, l.Panel, err)
		}
		rh, err := hex.DecodeString(strings.TrimPrefix(ruleHash, "sha256:"))
		if err != nil {
			return nil, fmt.Errorf("rules: rule hash: %w", err)
		}
		sh, err := hex.DecodeString(strings.TrimPrefix(l.Source.QueryHash, "sha256:"))
		if err != nil {
			return nil, fmt.Errorf("rules: source hash: %w", err)
		}
		rows = append(rows, store.RuleLinkRow{BoardUID: l.Board, PanelID: l.Panel, Refs: l.Refs, Origin: l.Origin,
			SourceBoardVersion: l.Source.BoardVersion, SourceHash: sh, RuleHash: rh})
	}
	return rows, nil
}

// ListRules returns a page of the organisation's live rules matching f, the cursor of the next
// page (nil on the last), and the link facets over the rules matching f.Q and f.Board. The rules
// carry their instance counts, so a restricted data scope is refused first (T16-023). The page,
// its facets and the redaction policy are read in one READ ONLY snapshot with a 5 s statement
// timeout, and each title is redacted for display; an unusable policy fails closed (503
// redaction_policy_failed, #576 review r1 #2).
func (s *Service) ListRules(ctx context.Context, rc *core.RequestCtx, f core.RuleFilter) ([]core.RuleListItem, *core.RuleCursor, core.RuleFacets, error) {
	full, _, err := rc.Scope.AnnotationScope()
	if err != nil || !full {
		return nil, nil, core.RuleFacets{}, core.ErrScopeDenied
	}
	var items []core.RuleListItem
	var more bool
	var facets core.RuleFacets
	err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, listStatementTimeout); err != nil {
			return err
		}
		pol, err := s.pol.PolicyFor(ctx, rc.Org, tx)
		switch {
		case errors.Is(err, redact.ErrPolicy):
			return &core.HistoryUnavailable{Reason: core.ReasonRedactionFailed, Err: err}
		case err != nil:
			return err
		}
		if items, more, facets, err = tx.ListRules(ctx, f); err != nil {
			return err
		}
		for i := range items {
			title, err := pol.Apply("", items[i].Title)
			if err != nil {
				return &core.HistoryUnavailable{Reason: core.ReasonRedactionFailed, Err: redact.ErrPolicy}
			}
			items[i].Title = title
		}
		return nil
	})
	if err != nil {
		return nil, nil, core.RuleFacets{}, err
	}
	var next *core.RuleCursor
	if more && len(items) > 0 {
		last := items[len(items)-1]
		next = &core.RuleCursor{At: last.UpdatedAt, UID: last.UID}
	}
	return items, next, facets, nil
}

// GetRule returns a live rule with its link rows, or core.ErrNotFound.
func (s *Service) GetRule(ctx context.Context, rc *core.RequestCtx, uid string) (core.AlertRule, error) {
	var out core.AlertRule
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = readBack(ctx, tx, uid)
		return err
	})
	return out, err
}

// CreateRule validates spec and writes the rule at version 1 in the organisation's root folder,
// owned by the caller, with its link rows, an alert_rule.create audit event whose diff adds the
// whole spec, and a notification at commit.
func (s *Service) CreateRule(ctx context.Context, rc *core.RequestCtx, raw []byte) (core.AlertRule, error) {
	res, err := s.CreateRuleKeyed(ctx, rc, raw, "", nil)
	return res.Rule, err
}

// CreateRuleKeyed is CreateRule with its 201 body (render's; nil renders none) and an
// Idempotency-Key (#629; "" is none, else render is required). After the checks of a create (the
// spec, the data scope), the create's transaction deletes up to 100 of the organisation's expired
// keys and claims key for the new rule before inserting it; the answer (uid, ETag, body) is
// stored with the key before COMMIT. When a live key (under 24 h old) holds it, nothing else is
// written: the same canonical spec answers the stored answer verbatim (Replayed), whatever the
// rule has become since, and another spec is core.ErrIdempotencyKeyReused. A concurrent create
// with the same key waits for the first to commit, then replays it.
func (s *Service) CreateRuleKeyed(ctx context.Context, rc *core.RequestCtx, raw []byte, key core.IdempotencyKey, render core.RuleRender) (core.RuleCreateResult, error) {
	if key != "" && !key.Valid() {
		return core.RuleCreateResult{}, errInvalidKey
	}
	if key != "" && render == nil {
		return core.RuleCreateResult{}, errNoRender
	}
	p, err := s.prepare(ctx, rc, raw)
	if err != nil {
		return core.RuleCreateResult{}, err
	}
	diff, err := spec.Diff(nil, p.canon)
	if err != nil {
		return core.RuleCreateResult{}, err
	}
	var out core.AlertRule
	var res core.RuleCreateResult
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("rules: new rule id: %w", err)
		}
		if key != "" {
			holder, claimed, err := claimKey(ctx, tx, key, p.hash, id)
			if err != nil || !claimed {
				if err == nil {
					res = core.RuleCreateResult{UID: holder.UID, ETag: holder.ETag, Body: holder.Response, Replayed: true}
				}
				return err
			}
		}
		folder, err := tx.EnsureRootFolder(ctx)
		if err != nil {
			return err
		}
		shard := int16(xxh3.Hash(id[:]) % shards) //nolint:gosec // < 256
		uid := ""
		for range uidAttempts {
			candidate, err := s.newUID()
			if err != nil {
				return err
			}
			ok, err := tx.InsertRule(ctx, id, candidate, folder, rc.Actor.ID, p.rule.Title, p.rule.Kind, shard)
			if err != nil {
				return err
			}
			if ok {
				uid = candidate
				break
			}
		}
		if uid == "" {
			return errNoFreeUID
		}
		if err := checkTenant(ctx, tx, p.rule); err != nil {
			return err
		}
		rows, err := linkRows(p.rule)
		if err != nil {
			return err
		}
		if err := tx.InsertRuleVersion(ctx, store.NewRuleVersion{RuleID: id, Version: 1, SchemaVersion: rulespec.SchemaVersion,
			Spec: p.canon, ContentHash: p.hash[:], Author: rc.Actor}); err != nil {
			return err
		}
		if err := tx.ReplaceRuleLinks(ctx, id, rows); err != nil {
			return err
		}
		ev, err := s.event(rc, "alert_rule.create", uid, diff)
		if err != nil {
			return err
		}
		if _, err := tx.AppendAudit(ctx, ev); err != nil {
			return err
		}
		if err := tx.NotifyRules(ctx, id); err != nil {
			return err
		}
		if out, err = readBack(ctx, tx, uid); err != nil {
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
			"links", len(out.LinkStatus), "keyed", key != "", "request_id", rc.RequestID)
	}
	return res, nil
}

// claimKey prunes the organisation's expired keys and claims key for the rule id with the spec's
// hash. When a live key holds it, claimed is false and holder is its row with the stored answer;
// a holder sent with another spec is core.ErrIdempotencyKeyReused.
func claimKey(ctx context.Context, tx *store.OrgTx, key core.IdempotencyKey, hash [32]byte, id uuid.UUID) (store.RuleKeyHolder, bool, error) {
	var none store.RuleKeyHolder
	if _, err := tx.PruneRuleIdempotencyKeys(ctx); err != nil {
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

// SaveRule saves spec as the next version when ifMatch equals the rule's ETag (T11-005). An
// unchanged spec is a no-op (Changed false: nothing written or notified); a stale ifMatch is a
// *core.RuleConflictError with the current head; a head stored by a newer server is
// rulespec.ErrSchemaTooNew and nothing is written.
func (s *Service) SaveRule(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, raw []byte) (core.RuleSaveResult, error) {
	p, err := s.prepare(ctx, rc, raw)
	if err != nil {
		return core.RuleSaveResult{}, err
	}
	var res core.RuleSaveResult
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		id, etag, err := tx.LockRule(ctx, uid)
		if err != nil {
			return err
		}
		head, err := tx.RuleHead(ctx, uid)
		if err != nil {
			return err
		}
		if etag != ifMatch {
			cur, err := readBack(ctx, tx, uid)
			if err != nil {
				return err
			}
			return &core.RuleConflictError{Current: cur}
		}
		old, err := rulespec.Decode(head.Spec, head.SchemaVersion)
		if err != nil {
			return err
		}
		if bytes.Equal(p.hash[:], head.ContentHash) {
			res.Rule, err = readBack(ctx, tx, uid)
			return err
		}
		if err := checkTenant(ctx, tx, p.rule); err != nil {
			return err
		}
		rows, err := linkRows(p.rule)
		if err != nil {
			return err
		}
		oldCanon, err := rulespec.Canonical(old)
		if err != nil {
			return err
		}
		diff, err := spec.Diff(oldCanon, p.canon)
		if err != nil {
			return err
		}
		next := head.Version + 1
		if err := tx.InsertRuleVersion(ctx, store.NewRuleVersion{RuleID: id, Version: next, SchemaVersion: rulespec.SchemaVersion,
			Spec: p.canon, ContentHash: p.hash[:], Author: rc.Actor}); err != nil {
			return err
		}
		if err := tx.MoveRuleHead(ctx, id, next, p.rule.Title, p.rule.Kind); err != nil {
			return err
		}
		if err := tx.ReplaceRuleLinks(ctx, id, rows); err != nil {
			return err
		}
		ev, err := s.event(rc, "alert_rule.update", uid, diff)
		if err != nil {
			return err
		}
		if _, err := tx.AppendAudit(ctx, ev); err != nil {
			return err
		}
		if err := tx.NotifyRules(ctx, id); err != nil {
			return err
		}
		res.Rule, err = readBack(ctx, tx, uid)
		res.Changed = true
		return err
	})
	if err != nil {
		return core.RuleSaveResult{}, err
	}
	if res.Changed {
		s.logger.InfoContext(ctx, "alert rule saved", "op", "update", "rule", uid, "version", res.Rule.Version,
			"links", len(res.Rule.LinkStatus), "request_id", rc.RequestID)
	}
	return res, nil
}

// DeleteRule soft-deletes a rule when ifMatch equals its ETag: its link rows are deleted, its
// versions kept, with an alert_rule.delete audit event and a notification at commit. Boards are
// not touched (ALR-088).
func (s *Service) DeleteRule(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64) error {
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		id, etag, err := tx.LockRule(ctx, uid)
		if err != nil {
			return err
		}
		if etag != ifMatch {
			cur, err := readBack(ctx, tx, uid)
			if err != nil {
				return err
			}
			return &core.RuleConflictError{Current: cur}
		}
		if err := tx.SoftDeleteRule(ctx, id); err != nil {
			return err
		}
		// A paused rule's spans end at its deletion (#616): earlier deadlines stay held, later ones
		// resolve the rule's alerts at deleted_at.
		if err := tx.EndPauseSpans(ctx, id); err != nil {
			return err
		}
		if err := tx.ReplaceRuleLinks(ctx, id, nil); err != nil {
			return err
		}
		ev, err := s.event(rc, "alert_rule.delete", uid, nil)
		if err != nil {
			return err
		}
		if _, err := tx.AppendAudit(ctx, ev); err != nil {
			return err
		}
		return tx.NotifyRules(ctx, id)
	})
	if err != nil {
		return err
	}
	s.logger.InfoContext(ctx, "alert rule deleted", "op", "delete", "rule", uid, "request_id", rc.RequestID)
	return nil
}

// ListVersions returns at most limit versions of a live rule older than before (0: from the
// head), newest first, or core.ErrNotFound.
func (s *Service) ListVersions(ctx context.Context, rc *core.RequestCtx, uid string, before int64, limit int) ([]core.RuleVersionInfo, error) {
	var out []core.RuleVersionInfo
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		id, err := tx.RuleID(ctx, uid)
		if err != nil {
			return err
		}
		out, err = tx.RuleVersions(ctx, id, before, limit)
		return err
	})
	return out, err
}

// GetVersion returns version n of a live rule with its spec in canonical form, or
// core.ErrNotFound.
func (s *Service) GetVersion(ctx context.Context, rc *core.RequestCtx, uid string, n int64) (core.RuleVersion, error) {
	var out core.RuleVersion
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		id, err := tx.RuleID(ctx, uid)
		if err != nil {
			return err
		}
		out, err = tx.RuleVersion(ctx, id, n)
		return err
	})
	if err != nil {
		return core.RuleVersion{}, err
	}
	r, err := rulespec.Decode(out.Spec, out.SchemaVersion)
	if err != nil {
		return core.RuleVersion{}, err
	}
	if out.Spec, err = rulespec.Canonical(r); err != nil {
		return core.RuleVersion{}, err
	}
	out.SchemaVersion = rulespec.SchemaVersion
	return out, nil
}

// SetPaused pauses (core.PauseOn) or resumes (core.PauseOff) a rule when ifMatch equals its ETag
// (#616, T11-005). No version is written: the head's paused flag changes, the ETag moves, an
// alert_rule.pause or alert_rule.resume audit event records the replace of /paused, and the
// alerting leader is notified at commit, so the evaluator's next tick is Paused (no query) or
// evaluates again from Normal. A rule already in that state is unchanged (Changed false, nothing
// written or notified); a stale ifMatch is a *core.RuleConflictError with the current head.
func (s *Service) SetPaused(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, p core.Pause) (core.RuleSaveResult, error) {
	paused := p == core.PauseOn
	action := "alert_rule.resume"
	if paused {
		action = "alert_rule.pause"
	}
	var res core.RuleSaveResult
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		id, etag, err := tx.LockRule(ctx, uid)
		if err != nil {
			return err
		}
		if etag != ifMatch {
			cur, err := readBack(ctx, tx, uid)
			if err != nil {
				return err
			}
			return &core.RuleConflictError{Current: cur}
		}
		head, err := tx.RuleHead(ctx, uid)
		if err != nil {
			return err
		}
		if head.Paused == paused {
			res.Rule, err = readBack(ctx, tx, uid)
			return err
		}
		diff, err := spec.Diff([]byte(fmt.Sprintf(`{"paused":%t}`, head.Paused)), []byte(fmt.Sprintf(`{"paused":%t}`, paused)))
		if err != nil {
			return err
		}
		if err := tx.SetRulePaused(ctx, id, paused); err != nil {
			return err
		}
		// The rule's pause span, under this transaction's FOR UPDATE on the rule (#616): a pause
		// opens it, a resume records resumed_at (the evaluator settles it) and makes the rule's
		// held notification jobs due now, so they are sent within their lifetime.
		if paused {
			if err := tx.OpenPauseSpan(ctx, id); err != nil {
				return err
			}
		} else {
			if err := tx.ClosePauseSpan(ctx, id); err != nil {
				return err
			}
			if _, err := tx.WakeHeldJobs(ctx, id, core.DeliveryHeldRulePaused); err != nil {
				return err
			}
		}
		ev, err := s.event(rc, action, uid, diff)
		if err != nil {
			return err
		}
		if _, err := tx.AppendAudit(ctx, ev); err != nil {
			return err
		}
		if err := tx.NotifyRules(ctx, id); err != nil {
			return err
		}
		res.Rule, err = readBack(ctx, tx, uid)
		res.Changed = true
		return err
	})
	if err != nil {
		return core.RuleSaveResult{}, err
	}
	if res.Changed {
		s.logger.InfoContext(ctx, "alert rule paused", "op", action, "rule", uid, "paused", paused, "request_id", rc.RequestID)
	}
	return res, nil
}

// RuleAuthzRef implements core.AlertRules.
func (s *Service) RuleAuthzRef(context.Context, *core.RequestCtx, string) (core.RuleAuthzRef, error) {
	return core.RuleAuthzRef{}, core.ErrNotFound
}

// DetachLink implements core.AlertRules.
func (s *Service) DetachLink(context.Context, *core.RequestCtx, string, string, string, int64) (core.DetachResult, error) {
	return core.DetachResult{}, core.ErrNotFound
}
