package history

import (
	"bytes"
	"context"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The state of the alert instances at a past time (#666, ALR-021, T16 §4.15, T11 §5.3). The state
// at t is read from the opening row of each instance's interval: the newest evaluator transition
// or carry at or before t, written by the tick that opened it, so a later tick's values never leak
// in. The leader keeps every live interval's opening row and its latest ack evidence within
// [t − 48 h, t] (carries, T16 §4.3), the only window scanned; where the leader or a requested rule
// did not evaluate long enough to guarantee that, the read refuses with a reason.

// StateAtMaxRows is the window scan's row cap: a read whose authorised rules have more rows in the
// window is refused (core.ErrStateAtTooBroad).
const StateAtMaxRows = 1_000_000

// stateAtStatementTimeout bounds every statement of a state-at read (503 query_timeout past it).
const stateAtStatementTimeout = 10 * time.Second

// stateAtPageRows is the records per opening-row read and per encoded page.
const stateAtPageRows = 1000

// ackEvidence is the newest ack evidence of an episode in the window: a human row (an ack or an
// unack) or a carry's copy of the instance's effective ack.
type ackEvidence struct {
	at      time.Time
	human   bool
	acked   bool
	by      *uuid.UUID
	ackedAt *time.Time
}

// later reports whether e is newer than o (a human row wins a tie).
func (e ackEvidence) later(o ackEvidence) bool {
	return e.at.After(o.at) || (e.at.Equal(o.at) && e.human && !o.human)
}

// keyState is one instance's window: its opening row so far and the ack evidence by episode start
// (unix µs of state_since).
type keyState struct {
	open *store.WindowRow
	acks map[int64]ackEvidence
}

func (k *keyState) ack(since time.Time, e ackEvidence) {
	if k.acks == nil {
		k.acks = map[int64]ackEvidence{}
	}
	s := since.UnixMicro()
	if cur, ok := k.acks[s]; !ok || e.later(cur) {
		k.acks[s] = e
	}
}

// opens reports whether r is a later opening row than o: by (at, source, id), a carry after a
// transition of the same time.
func opens(r, o *store.WindowRow) bool {
	switch {
	case !r.At.Equal(o.At):
		return r.At.After(o.At)
	case r.Src != o.Src:
		return r.Src > o.Src
	}
	return bytes.Compare(r.ID[:], o.ID[:]) > 0
}

// StateAt implements core.AlertHistory (#666 §4.2): one READ ONLY snapshot with a 10 s statement
// timeout, the policy and the instance key read in it; the pages are prepared in it and encoded
// after its commit.
func (s *Service) StateAt(ctx context.Context, rc *core.RequestCtx, q core.StateAtQuery) (core.StateAtResult, error) {
	if err := fullScope(rc); err != nil {
		return core.StateAtResult{}, err
	}
	start := time.Now()
	var out core.StateAtResult
	var st stateAtStats
	err := s.inTx(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		return tx.SetStatementTimeout(ctx, stateAtStatementTimeout)
	}, func(ctx context.Context, rd *reader) error {
		pages, err := s.stateAt(ctx, rc, rd, q, &st)
		out.Pages = pages
		return err
	})
	if s.logger != nil {
		outcome := "ok"
		if err != nil {
			outcome = err.Error()
		}
		s.logger.InfoContext(ctx, "alert state-at", "t", q.T.UnixMilli(), "rules", st.rules, "window_rows", st.window, "records", st.records,
			"outcome", outcome, "duration_ms", time.Since(start).Milliseconds(), "request_id", rc.RequestID)
	}
	if err != nil {
		return core.StateAtResult{}, err
	}
	return out, nil
}

// stateAtStats are a read's figures, for its log line.
type stateAtStats struct{ rules, window, records int }

func (s *Service) stateAt(ctx context.Context, rc *core.RequestCtx, rd *reader, q core.StateAtQuery, st *stateAtStats) ([]core.StateAtPage, error) {
	t := q.T.UTC()
	lo := t.Add(-core.StateAtLookback)
	// Step 1: the window must lie within the retained history (the rows and the evaluated hours).
	floor, err := rd.tx.StateAtFloor(ctx)
	if err != nil {
		return nil, err
	}
	if floor != nil && lo.Before(*floor) {
		return nil, &core.StateAtRange{Oldest: floor.Add(core.StateAtLookback)}
	}
	// Step 2: the rules visible at t, each authorised as its head was then (T16-036).
	ids, uid, severity, unresolved, err := s.rulesAt(ctx, rc, rd, q, t)
	st.rules = len(ids)
	if err != nil || len(ids) == 0 {
		return nil, err
	}
	// Step 3: completeness, in order; a readable rule whose deletions at t are unknown (a restore
	// the previous release made after t) is a ruleGap too.
	if err := s.complete(ctx, rd, ids, lo, t); err != nil {
		return nil, err
	}
	if unresolved {
		return nil, &core.StateAtIncomplete{Reason: core.StateAtRuleGap}
	}
	// Step 4: the window scan: per instance its opening row and its ack evidence.
	keys, err := s.windowScan(ctx, rd, ids, lo, t, st)
	if err != nil {
		return nil, err
	}
	// Steps 5 and 6: the live instances, whose opening row this release wrote.
	var live []core.InstanceKey
	for key, k := range keys {
		if k.open == nil || k.open.State == core.StateNormal {
			continue
		}
		if k.open.StateSince == nil {
			return nil, &core.StateAtIncomplete{Reason: core.StateAtOlderRelease}
		}
		live = append(live, key)
	}
	slices.SortFunc(live, func(a, b core.InstanceKey) int {
		if c := bytes.Compare(a.Rule[:], b.Rule[:]); c != 0 {
			return c
		}
		return bytes.Compare(a.LabelsHash[:], b.LabelsHash[:])
	})
	// Steps 7 to 9: the records, prepared a page at a time.
	v := &View{Tx: rd.tx, rd: rd}
	defer func() { v.blocks = nil }()
	var pages []core.StateAtPage
	for from := 0; from < len(live); from += stateAtPageRows {
		batch := live[from:min(from+stateAtPageRows, len(live))]
		refs := make([]store.OpeningRef, len(batch))
		var batchRules []uuid.UUID
		for i, key := range batch {
			o := keys[key].open
			refs[i] = store.OpeningRef{Src: o.Src, Key: key, At: o.At, ID: o.ID}
			if !slices.Contains(batchRules, key.Rule) {
				batchRules = append(batchRules, key.Rule)
			}
		}
		s.hook("StateAtOpening", batchRules)
		rows, err := rd.tx.StateAtOpening(ctx, refs)
		if err != nil {
			return nil, err
		}
		recs := make([]store.InstanceRecord, 0, len(rows))
		for _, row := range rows {
			if row.StateSince == nil {
				return nil, &core.StateAtIncomplete{Reason: core.StateAtOlderRelease}
			}
			recs = append(recs, stateAtRecord(row, uid[row.Key.Rule], keys[row.Key]))
		}
		st.records += len(recs)
		pages = append(pages, v.Prepare(recs, severity))
	}
	return pages, nil
}

// rulesAt is step 2: the rules visible at t (of q.Rules, or all) that q.ReadCheck lets the caller
// read, asked about each as its head was at t; in id order, with their uids and head severities,
// and whether one of them has unknown deletions at t. No check reads nothing.
func (s *Service) rulesAt(ctx context.Context, rc *core.RequestCtx, rd *reader, q core.StateAtQuery, t time.Time) (
	[]uuid.UUID, map[uuid.UUID]string, map[uuid.UUID]string, bool, error) {
	if q.ReadCheck == nil {
		return nil, nil, nil, false, nil
	}
	rules, err := rd.tx.RulesAt(ctx, t, q.Rules)
	if err != nil || len(rules) == 0 {
		return nil, nil, nil, false, err
	}
	refs := make([]core.RuleAuthzRef, len(rules))
	for i, r := range rules {
		refs[i] = core.RuleAuthzRef{ID: r.ID, UID: r.UID, OwnerTeam: r.OwnerTeam}
	}
	ok, err := q.ReadCheck(ctx, rc, refs)
	if err != nil {
		return nil, nil, nil, false, err
	}
	var ids []uuid.UUID
	unresolved := false
	uid, severity := map[uuid.UUID]string{}, map[uuid.UUID]string{}
	for _, r := range rules {
		if slices.Contains(ok, r.ID) {
			ids = append(ids, r.ID)
			uid[r.ID], severity[r.ID] = r.UID, r.Severity
			unresolved = unresolved || r.Unresolved
		}
	}
	return ids, uid, severity, unresolved, nil
}

// complete is step 3: the organisation's coverage starts at or before lo, no run of the window
// over core.StateAtMaxGap lacks a replay hour, and no rule of ids has such a run without an
// evaluated hour.
func (s *Service) complete(ctx context.Context, rd *reader, ids []uuid.UUID, lo, t time.Time) error {
	since, longest, err := rd.tx.ReplayCoverage(ctx, lo, t)
	if err != nil {
		return err
	}
	switch {
	case since == nil || since.After(lo):
		return &core.StateAtIncomplete{Reason: core.StateAtBeforeCoverage}
	case longest > core.StateAtMaxGap:
		return &core.StateAtIncomplete{Reason: core.StateAtEvaluatorGap}
	}
	s.hook("RuleEvalGaps", ids)
	gap, err := rd.tx.RuleEvalGaps(ctx, ids, lo, t, core.StateAtMaxGap)
	if err != nil {
		return err
	}
	if gap {
		return &core.StateAtIncomplete{Reason: core.StateAtRuleGap}
	}
	return nil
}

// windowScan is step 4: the window's rows of ids, per instance its opening row (the newest evaluator
// transition or carry) and its ack evidence by episode (human rows by from_since, carries by
// state_since); more rows than the cap is core.ErrStateAtTooBroad.
func (s *Service) windowScan(ctx context.Context, rd *reader, ids []uuid.UUID, lo, t time.Time, st *stateAtStats) (map[core.InstanceKey]*keyState, error) {
	s.hook("window", ids)
	limit := s.stateAtCap
	if limit <= 0 {
		limit = StateAtMaxRows
	}
	keys := map[core.InstanceKey]*keyState{}
	err := rd.tx.StateAtWindow(ctx, ids, lo, t, func(r store.WindowRow) error {
		if st.window++; st.window > limit {
			return core.ErrStateAtTooBroad
		}
		k := keys[r.Key]
		if k == nil {
			k = &keyState{}
			keys[r.Key] = k
		}
		switch {
		case r.Human:
			if r.FromSince != nil {
				at := r.At
				k.ack(*r.FromSince, ackEvidence{at: r.At, human: true, acked: r.Flags&1 != 0, by: r.ActorID, ackedAt: &at})
			}
			return nil
		case r.Src == store.SrcCarry && r.StateSince != nil:
			k.ack(*r.StateSince, ackEvidence{at: r.At, acked: r.AckedBy != nil, by: r.AckedBy, ackedAt: r.AckedAt})
		}
		if k.open == nil || opens(&r, k.open) {
			row := r
			k.open = &row
		}
		return nil
	})
	return keys, err
}

// stateAtRecord is an instance as of t (§4.2 step 8): the opening row's state, timers, flags, data
// status, labels and entity, and its episode's newest ack evidence (step 7) as one episode, so that
// the effective ack rule applies; no last evaluation and no value.
func stateAtRecord(row store.OpeningRow, ruleUID string, k *keyState) store.InstanceRecord {
	rec := store.InstanceRecord{RuleUID: ruleUID, Rule: row.Key.Rule, LabelsHash: row.Key.LabelsHash, Labels: row.Labels,
		Placeholder: row.Key.LabelsHash == keyhash.Placeholder(row.Key.Rule), State: row.State, StateSince: *row.StateSince,
		ActiveAt: row.ActiveAt, FiredAt: row.FiredAt, ResolvedAt: row.ResolvedAt, Flags: row.Flags & 30, Data: row.DataStatus,
		EntityID: row.EntityID, Episode: 1}
	if e, ok := k.acks[row.StateSince.UnixMicro()]; ok && e.acked {
		one := int64(1)
		rec.Flags |= 1
		rec.AckedBy, rec.AckedAt, rec.AckedEpisode = e.by, e.ackedAt, &one
	}
	return rec
}

// hook tells the test hook a statement that reads rule rows and its rule ids.
func (s *Service) hook(stmt string, ids []uuid.UUID) {
	if s.stateAtHook != nil {
		s.stateAtHook(stmt, ids)
	}
}
