package rules

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// errBatchCount is a batch outside 1 to rulespec.MaxBatch specs; the gateway refuses one with a
// 400 before the service is called.
var errBatchCount = errors.New("rules: a batch holds 1 to 8 specs")

// maxBatchFields bounds a batch's spec refusals, as one spec's are bounded.
const maxBatchFields = 50

// batchPointer is the body pointer of spec i of a batch (#527 §3.1).
func batchPointer(i int) string { return "/rules/" + strconv.Itoa(i) }

// CreateRules creates 1 to 8 rules at version 1 in one transaction, all or none (#527 §3.2,
// ALR-090). Every spec is prepared first (the spec passes and the data scope), its refusals at
// /rules/<i>/spec pointers in one error; then each create's permissions are asked, a refusal at
// its /rules/<i> pointer. In one transaction of the organisation, a non-empty key takes the key's
// advisory lock, refuses a key a single create holds live (core.ErrIdempotencyKeyReused), prunes
// both key tables and claims the key with BatchHash of the canonical specs: a live holder with the
// same hash answers its stored body verbatim (Replayed) when the caller can read every rule it
// made (else core.ErrIdempotencyReplayForbidden), and one with another hash is
// core.ErrIdempotencyKeyReused. Otherwise each spec is inserted as a create inserts it (its own
// audit event and notification), render makes the 201 body of the rules in request order, and a
// key stores the rules' uids and that body before COMMIT. A key needs render.
func (s *Service) CreateRules(ctx context.Context, rc *core.RequestCtx, specs []json.RawMessage, key core.IdempotencyKey, render core.RuleBatchRender) (core.RuleBatchResult, error) {
	if len(specs) < 1 || len(specs) > rulespec.MaxBatch {
		return core.RuleBatchResult{}, errBatchCount
	}
	if key != "" && !key.Valid() {
		return core.RuleBatchResult{}, errInvalidKey
	}
	if key != "" && render == nil {
		return core.RuleBatchResult{}, errNoRender
	}
	ps, err := s.prepareAll(ctx, rc, specs)
	if err != nil {
		return core.RuleBatchResult{}, err
	}
	for i, p := range ps {
		if err := s.checkCreate(ctx, rc, p.rule); err != nil {
			return core.RuleBatchResult{}, withPrefix(err, batchPointer(i))
		}
	}
	canon := make([][]byte, len(ps))
	for i, p := range ps {
		canon[i] = p.canon
	}
	hash := rulespec.BatchHash(canon)
	var res core.RuleBatchResult
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if key != "" {
			holder, claimed, err := s.claimBatchKey(ctx, tx, key, hash)
			if err != nil {
				return err
			}
			if !claimed {
				for _, uid := range holder.UIDs {
					if err := s.checkReplay(ctx, rc, tx, uid); err != nil {
						return err
					}
				}
				res = core.RuleBatchResult{Body: holder.Response, Replayed: true}
				return nil
			}
		}
		// The link locks of every spec's boards, once for the batch, before any board read (#579 §4).
		var links [][]rulespec.Link
		for _, p := range ps {
			links = append(links, p.rule.Links)
		}
		locks, err := s.lockLinks(ctx, tx, links...)
		if err != nil {
			return err
		}
		rules := make([]core.AlertRule, 0, len(ps))
		for i, p := range ps {
			id, err := core.NewID()
			if err != nil {
				return fmt.Errorf("rules: new rule id: %w", err)
			}
			r, err := s.insertRule(ctx, rc, tx, id, p, batchPointer(i)+"/spec", locks, insertOpts{})
			if err != nil {
				return err
			}
			rules = append(rules, r)
		}
		res.Rules = rules
		if render != nil {
			if res.Body, err = render(rules); err != nil {
				return fmt.Errorf("rules: render the batch's answer: %w", err)
			}
		}
		if key != "" {
			uids := make([]string, len(rules))
			for i, r := range rules {
				uids[i] = r.UID
			}
			if err := tx.SetBatchIdempotencyResponse(ctx, key, uids, res.Body); err != nil {
				return err
			}
		}
		if s.beforeCommit != nil {
			s.beforeCommit(ctx)
		}
		return nil
	})
	if err != nil {
		return core.RuleBatchResult{}, err
	}
	if res.Replayed {
		s.logger.InfoContext(ctx, "alert rule batch replayed", "op", "batch", "count", len(specs), "request_id", rc.RequestID)
	} else {
		s.logger.InfoContext(ctx, "alert rules created", "op", "batch", "count", len(res.Rules), "keyed", key != "",
			"request_id", rc.RequestID)
	}
	return res, nil
}

// prepareAll prepares every spec of a batch (step 1): the spec refusals of all of them, each at its
// /rules/<i>/spec pointer, in one *rulespec.ValidationError of at most 50 fields; any other
// refusal (the data scope) at once.
func (s *Service) prepareAll(ctx context.Context, rc *core.RequestCtx, specs []json.RawMessage) ([]prepared, error) {
	out := make([]prepared, len(specs))
	var fields []rulespec.FieldError
	for i, raw := range specs {
		p, err := s.prepare(ctx, rc, raw)
		var ve *rulespec.ValidationError
		switch {
		case errors.As(err, &ve):
			if errors.As(withPrefix(err, batchPointer(i)+"/spec"), &ve) {
				fields = append(fields, ve.Fields...)
			}
		case err != nil:
			return nil, err
		default:
			out[i] = p
		}
	}
	if len(fields) > 0 {
		if len(fields) > maxBatchFields {
			fields = fields[:maxBatchFields]
		}
		return nil, &rulespec.ValidationError{Fields: fields}
	}
	return out, nil
}

// claimBatchKey locks and checks key (lockKey), then claims it for the batch with hash. When a
// live key holds it, claimed is false and holder is its row; a holder sent with other specs is
// core.ErrIdempotencyKeyReused.
func (s *Service) claimBatchKey(ctx context.Context, tx *store.OrgTx, key core.IdempotencyKey, hash [32]byte) (store.BatchKeyHolder, bool, error) {
	var none store.BatchKeyHolder
	if err := lockKey(ctx, tx, key, true); err != nil {
		return none, false, err
	}
	ok, err := tx.ClaimBatchIdempotencyKey(ctx, key, hash[:])
	if err != nil || ok {
		return none, ok, err
	}
	h, err := tx.BatchIdempotencyKey(ctx, key)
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
