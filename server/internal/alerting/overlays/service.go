// Package overlays is the board overlay read (#526 part A, T16-035): one READ ONLY snapshot per
// request returns every linked rule of a board the caller may read, once, with its panels, live
// state and counts, and its proven lane history in the window: spans, steps, marks and problem
// keys (§4.2). SQL stays in internal/store (T11-023).
package overlays

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Service implements core.AlertOverlays over the store and the redaction loader.
type Service struct {
	db     *store.Db
	pol    redact.Loader
	filter core.RuleReadFilter
	now    func() time.Time
}

var _ core.AlertOverlays = (*Service)(nil)

// New returns the service over db (the pulsus_app pool), the process's policy loader and the rule
// read filter (nil: core.AllRulesReadable).
func New(db *store.Db, pol redact.Loader, filter core.RuleReadFilter) *Service {
	if filter == nil {
		filter = core.AllRulesReadable
	}
	return &Service{db: db, pol: pol, filter: filter, now: time.Now}
}

// statementTimeout bounds every statement of a read (503 query_timeout past it).
const statementTimeout = 5 * time.Second

// linkBatch is the links one statement of the link scan reads.
const linkBatch = 200

// errRedaction is a policy that failed on a value (503 redaction_policy_failed): fail closed.
var errRedaction = &core.HistoryUnavailable{Reason: core.ReasonRedactionFailed, Err: redact.ErrPolicy}

// classify maps a read's error to the API's: the domain errors pass, a statement timeout is
// query_timeout, anything else store_unavailable. A cancelled request stays context.Canceled.
func classify(ctx context.Context, err error) error {
	var hu *core.HistoryUnavailable
	switch {
	case err == nil:
		return nil
	case errors.Is(err, core.ErrNotFound), errors.Is(err, core.ErrScopeDenied):
		return err
	case errors.As(err, &hu):
		return hu
	case errors.Is(err, context.Canceled) && ctx.Err() != nil:
		return err
	case store.SQLState(err) == "57014" || errors.Is(err, context.DeadlineExceeded):
		return &core.HistoryUnavailable{Reason: core.ReasonQueryTimeout, Err: err}
	}
	return &core.HistoryUnavailable{Reason: core.ReasonStoreUnavailable, Err: err}
}

// linked is one readable rule of the board with its links in panel order.
type linked struct {
	head  store.OverlayLink
	links []store.OverlayLink
}

// BoardOverlays implements core.AlertOverlays (§4.2): in one READ ONLY snapshot with a 5 s
// statement timeout, the live board, then (for a full scope) the board's links in batches, each
// batch's rules through the read filter before any other read of them; per readable rule its live
// counts and its history in [from, to); the titles redacted; the body encoded once.
func (s *Service) BoardOverlays(ctx context.Context, rc *core.RequestCtx, boardUID string, from, to time.Time) ([]byte, error) {
	full, _, err := rc.Scope.AnnotationScope()
	if err != nil {
		return nil, err
	}
	var body []byte
	err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, statementTimeout); err != nil {
			return err
		}
		if _, err := tx.SharedBoardID(ctx, boardUID); err != nil {
			return err
		}
		out := boardJSON{Board: boardUID, From: from.UnixMilli(), To: to.UnixMilli(), Rules: []ruleJSON{}}
		if !full {
			// A restricted scope sees no rule (T16-023, until T10).
			b, err := json.Marshal(out)
			body = b
			return err
		}
		pol, err := s.policy(ctx, rc, tx)
		if err != nil {
			return err
		}
		rules, err := s.readable(ctx, rc, tx, boardUID)
		if err != nil {
			return err
		}
		if out.Rules, err = s.build(ctx, tx, pol, rules, from, to); err != nil {
			return err
		}
		b, err := json.Marshal(out)
		body = b
		return err
	})
	if err := classify(ctx, err); err != nil {
		return nil, err
	}
	return body, nil
}

// policy is the organisation's redaction policy in the read's snapshot; a policy that fails is
// errRedaction (fail closed).
func (s *Service) policy(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx) (redact.Policy, error) {
	pol, err := s.pol.PolicyFor(ctx, rc.Org, tx)
	switch {
	case errors.Is(err, redact.ErrPolicy):
		return nil, errRedaction
	case err != nil:
		return nil, err
	}
	return pol, nil
}

// build is the image of readable rules, in their order: per rule its live counts and its history
// in [from, to), its title redacted by pol, its links (#526 §4.2, shared by the Explore read #647).
func (s *Service) build(ctx context.Context, tx *store.OrgTx, pol redact.Policy, rules []*linked, from, to time.Time) ([]ruleJSON, error) {
	out := make([]ruleJSON, 0, len(rules))
	if len(rules) == 0 {
		return out, nil
	}
	ids := make([]uuid.UUID, len(rules))
	for i, r := range rules {
		ids[i] = r.head.Rule
	}
	counts := make(map[uuid.UUID]*Counts, len(rules))
	for _, id := range ids {
		counts[id] = &Counts{}
	}
	stopped := map[uuid.UUID]*stoppedJSON{}
	groups, err := tx.RuleInstanceCounts(ctx, ids)
	if err != nil {
		return nil, err
	}
	for _, r := range groups {
		if c, ok := counts[r.Rule]; ok {
			AddCounts(c, CountRow{State: r.State, Flags: r.Flags, N: r.N})
		}
		if r.Stopped != nil {
			stopped[r.Rule] = stopped[r.Rule].add(*r.Stopped)
		}
	}
	floor, err := tx.HistoryFloor(ctx)
	if err != nil {
		return nil, err
	}
	ev, err := readEvidence(ctx, tx, ids, from, to)
	if err != nil {
		return nil, err
	}
	now := s.now().UTC()
	for _, r := range rules {
		id := r.head.Rule
		in := Input{From: from, To: to, Now: now, Floor: floor, Window: rows(ev.window[id]), Boundary: rows(ev.boundary[id]),
			Live: liveRows(ev.live[id])}
		title, err := pol.Apply("", r.head.Title)
		if err != nil {
			return nil, errRedaction
		}
		out = append(out, encodeRule(r, title, *counts[id], stopped[id], Build(in)))
	}
	return out, nil
}

// readable scans the board's links in batches and keeps the rules the filter lets the caller
// read, each with every one of its links, in uid order.
func (s *Service) readable(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, board string) ([]*linked, error) {
	allowed := map[uuid.UUID]bool{}
	byRule := map[uuid.UUID]*linked{}
	var order []*linked
	afterRule, afterPanel := uuid.Nil, ""
	for {
		batch, err := tx.BoardLinkBatch(ctx, board, afterRule, afterPanel, linkBatch)
		if err != nil {
			return nil, err
		}
		// Each undecided rule as this snapshot sees it (its head's owner team, #530).
		var undecided []core.RuleAuthzRef
		for _, l := range batch {
			if _, ok := allowed[l.Rule]; !ok && !slices.ContainsFunc(undecided, func(r core.RuleAuthzRef) bool { return r.ID == l.Rule }) {
				undecided = append(undecided, core.RuleAuthzRef{ID: l.Rule, UID: l.UID, OwnerTeam: l.OwnerTeam})
			}
		}
		if len(undecided) > 0 {
			ok, err := s.filter(ctx, rc, undecided)
			if err != nil {
				return nil, err
			}
			for _, r := range undecided {
				allowed[r.ID] = slices.Contains(ok, r.ID)
			}
		}
		for _, l := range batch {
			if !allowed[l.Rule] {
				continue
			}
			r := byRule[l.Rule]
			if r == nil {
				r = &linked{head: l}
				byRule[l.Rule] = r
				order = append(order, r)
			}
			r.links = append(r.links, l)
		}
		if len(batch) < linkBatch {
			break
		}
		last := batch[len(batch)-1]
		afterRule, afterPanel = last.Rule, last.Panel
	}
	slices.SortFunc(order, func(a, b *linked) int { return strings.Compare(a.head.UID, b.head.UID) })
	return order, nil
}

// evidence is the rules' window rows (newest first, one over the cap per rule), boundary rows
// (oldest first, one over the cap per rule) and live instances, by rule.
type evidence struct {
	window, boundary map[uuid.UUID][]store.HistoryRow
	live             map[uuid.UUID][]store.LiveInstance
}

// readEvidence reads the evidence of every rule in three statements.
func readEvidence(ctx context.Context, tx *store.OrgTx, ids []uuid.UUID, from, to time.Time) (evidence, error) {
	var ev evidence
	var err error
	if ev.window, err = tx.RuleWindowRows(ctx, ids, from, to, WindowCap+1); err != nil {
		return evidence{}, err
	}
	if ev.boundary, err = tx.RuleBoundaryRows(ctx, ids, to, BoundaryCap+1); err != nil {
		return evidence{}, err
	}
	if ev.live, err = tx.RuleLiveInstances(ctx, ids); err != nil {
		return evidence{}, err
	}
	return ev, nil
}

func liveRows(ls []store.LiveInstance) []Live {
	out := make([]Live, len(ls))
	for i, l := range ls {
		out[i] = Live{Key: l.LabelsHash, State: l.State, Flags: l.Flags, HistorySince: l.HistorySince, Placeholder: l.Placeholder}
	}
	return out
}

func rows(rs []store.HistoryRow) []Row {
	out := make([]Row, len(rs))
	for i, r := range rs {
		out[i] = Row{At: r.At, Key: r.LabelsHash, From: r.From, To: r.To, FlagsBefore: r.FlagsBefore, FlagsAfter: r.FlagsAfter}
	}
	return out
}
