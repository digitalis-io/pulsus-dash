// Package history is the read side of the alert state and history API (#576 part A, T16 §5.1):
// the current alert instances, a rule's transition history and its summary, what was sent per
// alert, and a notification job's attempts. Every read runs in one organisation-bound READ ONLY
// snapshot (policy, rows and summary together), redacts what a user controls (T16-019), and builds
// instance ids and cursors under the organisation's instance key, read for each request and zeroed
// before it ends (T18-030). SQL stays in internal/store (T11-023).
package history

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// InstanceKeyField is the organisation secret that keys instance ids and cursors (owner "orgs").
const InstanceKeyField = "alerting.instance-key"

// statementTimeout bounds every statement of a read (503 query_timeout past it).
const statementTimeout = 5 * time.Second

// scanFactor is how many rows a filtered page (labels on the instances, kind on the history)
// scans per row it may return.
const scanFactor = 10

// scanBatch is the rows one statement of a scan reads: keys and labels of instances, or
// transitions, never the display fields of rows that may not match (#576 review r1 #4, #5).
const scanBatch = 200

// defaultWindow is the history window when the request gives none (the gateway resolves it).
const defaultWindow = 24 * time.Hour

// Service implements core.AlertHistory over the store, the redaction loader and the secret store.
type Service struct {
	db  *store.Db
	pol redact.Loader
	sec *secrets.Store
	now func() time.Time
	// keys caches, per organisation, the ref of its instance key's secret row: never its value.
	keys sync.Map
	// afterPolicy is a test hook run between the policy read and the page statements.
	afterPolicy func()
}

var _ core.AlertHistory = (*Service)(nil)

// New returns the service over db (the pulsus_app pool), the process's policy loader and the
// secret store.
func New(db *store.Db, pol redact.Loader, sec *secrets.Store) *Service {
	return &Service{db: db, pol: pol, sec: sec, now: time.Now}
}

// errBadKey is a stored instance key that does not decode to 32 bytes.
var errBadKey = errors.New("history: the organisation's instance key is not usable")

// reader is one request's view inside its snapshot and inside the key's Use.
type reader struct {
	tx  *store.OrgTx
	pol redact.Policy
	k   []byte
}

func keyOwner(org core.OrgID) secrets.Owner {
	return secrets.Owner{Table: "orgs", ID: uuid.UUID(org), Field: InstanceKeyField}
}

// fullScope refuses a restricted data scope (T16-023, until T10).
func fullScope(rc *core.RequestCtx) error {
	full, _, err := rc.Scope.AnnotationScope()
	if err != nil {
		return err
	}
	if !full {
		return core.ErrScopeDenied
	}
	return nil
}

// keyRef is the organisation's instance key's ref, provisioned on first use (EnsureOrgKey, in its
// own write transaction).
func (s *Service) keyRef(ctx context.Context, org core.OrgID) (uuid.UUID, error) {
	if v, ok := s.keys.Load(org); ok {
		ref, _ := v.(uuid.UUID)
		return ref, nil
	}
	ref, err := notify.EnsureOrgKey(ctx, s.db, s.sec, org, InstanceKeyField)
	if err != nil {
		return uuid.Nil, err
	}
	s.keys.Store(org, ref)
	return ref, nil
}

// secretError marks an error of the instance key's read.
type secretError struct{ err error }

func (e *secretError) Error() string { return "history: instance key: " + e.err.Error() }
func (e *secretError) Unwrap() error { return e.err }

func isSecretFailure(err error) bool {
	return errors.Is(err, secrets.ErrDisabled) || errors.Is(err, secrets.ErrNotFound) || errors.Is(err, secrets.ErrBinding) ||
		errors.Is(err, secrets.ErrKEKUnavailable) || errors.Is(err, secrets.ErrUsed) || errors.Is(err, errBadKey)
}

// classify maps a read's error to the API's: the domain errors pass, a key or policy failure and a
// statement timeout become their HistoryUnavailable reasons, anything else store_unavailable. A
// cancelled request stays context.Canceled.
func classify(ctx context.Context, err error) error {
	var hu *core.HistoryUnavailable
	var se *secretError
	switch {
	case err == nil:
		return nil
	case errors.Is(err, core.ErrNotFound), errors.Is(err, core.ErrScopeDenied), errors.Is(err, core.ErrCursorInvalid):
		return err
	case errors.As(err, &hu):
		return hu
	case errors.As(err, &se) || isSecretFailure(err):
		return &core.HistoryUnavailable{Reason: core.ReasonSecretStore, Err: err}
	case errors.Is(err, context.Canceled) && ctx.Err() != nil:
		return err
	case store.SQLState(err) == "57014" || errors.Is(err, context.DeadlineExceeded):
		return &core.HistoryUnavailable{Reason: core.ReasonQueryTimeout, Err: err}
	}
	return &core.HistoryUnavailable{Reason: core.ReasonStoreUnavailable, Err: err}
}

// read runs fn in the request's snapshot (§4.1): the scope check, the key's provisioning, then
// one READ ONLY transaction with a 5 s statement timeout that reads the policy and the key and
// runs fn inside the key's Use. K and every key derived from it are zeroed before Use returns;
// nothing of it is cached.
func (s *Service) read(ctx context.Context, rc *core.RequestCtx, fn func(ctx context.Context, rd *reader) error) error {
	if err := fullScope(rc); err != nil {
		return err
	}
	ref, err := s.keyRef(ctx, rc.Org)
	if err != nil {
		return classify(ctx, err)
	}
	err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, statementTimeout); err != nil {
			return err
		}
		pol, err := s.pol.PolicyFor(ctx, rc.Org, tx)
		switch {
		case errors.Is(err, redact.ErrPolicy):
			return errRedaction
		case err != nil:
			return err
		}
		if s.afterPolicy != nil {
			s.afterPolicy()
		}
		plain, err := s.sec.GetForUse(ctx, tx, ref, keyOwner(rc.Org))
		if err != nil {
			if errors.Is(err, secrets.ErrNotFound) {
				s.keys.Delete(rc.Org) // provisioned again on the next request
			}
			if isSecretFailure(err) {
				return &secretError{err}
			}
			return err
		}
		var inner error
		uerr := plain.Use(func(b []byte) error {
			k := make([]byte, 32)
			defer clear(k)
			if n, err := hex.Decode(k, b); err != nil || n != len(k) || len(b) != 2*len(k) {
				inner = &secretError{errBadKey}
				return nil
			}
			inner = fn(ctx, &reader{tx: tx, pol: pol, k: k})
			return nil
		})
		if inner != nil {
			return inner
		}
		if uerr != nil {
			return &secretError{uerr}
		}
		return nil
	})
	return classify(ctx, err)
}

// filterHash binds a cursor to its route's filter: the parts, each length-prefixed.
func filterHash(parts ...string) [32]byte {
	h := sha256.New()
	for _, p := range parts {
		var n [4]byte
		binary.BigEndian.PutUint32(n[:], uint32(len(p))) //nolint:gosec // a filter part is short
		h.Write(n[:])
		h.Write([]byte(p))
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

func micro(t time.Time) []byte { return binary.BigEndian.AppendUint64(nil, uint64(t.UnixMicro())) } //nolint:gosec // the bit pattern

func fromMicro(b []byte) time.Time {
	return time.UnixMicro(int64(binary.BigEndian.Uint64(b))).UTC() //nolint:gosec // written by micro
}

// next seals the cursor of a page that has more rows and returns the page's paging.
func next(k []byte, more bool, c cursor) (core.Page, error) {
	if !more {
		return core.Page{CursorTag: "end"}, nil
	}
	s, err := sealCursor(k, c)
	if err != nil {
		return core.Page{}, err
	}
	return core.Page{NextCursor: s, CursorTag: c.tag()}, nil
}

// flagNames are the set bits of alert_instances.flags (bits 0–4).
func flagNames(f int16) []string {
	out := []string{}
	for i, n := range core.InstanceFlags {
		if f&(1<<i) != 0 {
			out = append(out, n)
		}
	}
	return out
}

// dataStatus maps eval_state's data ("" = ok).
func dataStatus(d string) string {
	if d == "" {
		return "ok"
	}
	return d
}

// instance builds the API's instance from a row, its redacted labels and its rule's head fields
// (severity and redacted annotations, read once per rule): the id under K.
func (rd *reader) instance(r store.InstanceRecord, labels map[string]string, severity string, ann map[string]string) core.AlertInstance {
	return core.AlertInstance{Rule: r.RuleUID, Instance: instanceID(rd.k, r.Rule, r.LabelsHash), IsPlaceholder: r.Placeholder,
		State: r.State, Since: r.StateSince, ActiveAt: r.ActiveAt, FiredAt: r.FiredAt, ResolvedAt: r.ResolvedAt, LastEvalAt: r.LastEvalAt,
		Value: r.LastValue, Flags: flagNames(r.Flags), DataStatus: dataStatus(r.Data), Severity: severity, EntityID: r.EntityID,
		AckedBy: r.AckedBy, AckedAt: r.AckedAt, Labels: labels, Annotations: ann}
}

// scanned is one row of a filtered scan that matched, with its redacted labels.
type scanned struct {
	key    core.InstanceKey
	labels map[string]string
}

// scanInstances runs the instance list's bounded scan (§4.1 step 4, review r1 #4): batches of at
// most scanBatch keys and labels, strictly after f's position, until limit rows match or scanCap
// rows were scanned. It returns the matching keys with their redacted labels, the position of the
// last row scanned and whether rows remain after it.
func (rd *reader) scanInstances(ctx context.Context, f store.InstanceFilter, ms []core.LabelMatcher, limit, scanCap int) ([]scanned, []byte, bool, error) {
	var out []scanned
	var pos []byte
	done := 0
	for {
		want := min(scanBatch, scanCap-done)
		f.Limit = want + 1
		rows, err := rd.tx.InstanceKeys(ctx, f)
		if err != nil {
			return nil, nil, false, err
		}
		for i, r := range rows[:min(len(rows), want)] {
			done++
			pos = append(append(pos[:0], r.Rule[:]...), r.LabelsHash[:]...)
			labels, err := redactMap(rd.pol, r.Labels)
			if err != nil {
				return nil, nil, false, err
			}
			if !matches(labels, ms) {
				continue
			}
			out = append(out, scanned{key: core.InstanceKey{Rule: r.Rule, LabelsHash: r.LabelsHash}, labels: labels})
			if len(out) == limit {
				return out, pos, i+1 < len(rows), nil
			}
		}
		if len(rows) <= want {
			return out, pos, false, nil // the scan reached the end
		}
		if done >= scanCap {
			return out, pos, true, nil
		}
		f.AfterRule, f.AfterHash = uuid.UUID(pos[:16]), append([]byte{}, pos[16:]...)
	}
}

// Instances implements core.AlertHistory: a page of the live rules' instances (§3.2), label
// matchers on the redacted labels, at most scanFactor × limit rows scanned when filtered (a short
// page carries the cursor at the last row scanned).
func (s *Service) Instances(ctx context.Context, rc *core.RequestCtx, q core.InstanceQuery) (core.InstancePage, error) {
	rules := slices.Clone(q.Rules)
	slices.Sort(rules)
	states := "default"
	if q.States != nil {
		st := slices.Clone(q.States)
		slices.Sort(st)
		states = strings.Join(st, ",")
	}
	parts := []string{"instances", strings.Join(rules, ","), states}
	for _, m := range q.Labels {
		op := "="
		if m.Negate {
			op = "!="
		}
		parts = append(parts, m.Name+op+m.Value)
	}
	filter := filterHash(parts...)
	limit := max(q.Limit, 1)
	scanCap := limit
	if len(q.Labels) > 0 {
		scanCap = scanFactor * limit
	}
	var out core.InstancePage
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		f := store.InstanceFilter{RuleUIDs: q.Rules, States: q.States}
		if q.Cursor != "" {
			c, err := openCursor(rd.k, q.Cursor, routeInstances, filter, nil, nil)
			if err != nil || len(c.pos) != 24 {
				return core.ErrCursorInvalid
			}
			f.AfterRule, f.AfterHash = uuid.UUID(c.pos[:16]), c.pos[16:]
		}
		hits, pos, more, err := rd.scanInstances(ctx, f, q.Labels, limit, scanCap)
		if err != nil {
			return err
		}
		var page budget
		if len(hits) > 0 {
			keys := make([]core.InstanceKey, len(hits))
			for i, h := range hits {
				keys[i] = h.key
			}
			recs, err := rd.tx.InstancesByKeys(ctx, keys)
			if err != nil {
				return err
			}
			// Rule heads are read and redacted as the page reaches them, once each (review r3
			// R3-1): a page the budget cuts reads none past its last item.
			type head struct {
				severity string
				ann      map[string]string
			}
			heads := map[uuid.UUID]head{}
			headOf := func(rule uuid.UUID) (head, error) {
				if h, ok := heads[rule]; ok {
					return h, nil
				}
				rows, err := rd.tx.RuleDisplays(ctx, []uuid.UUID{rule})
				if err != nil {
					return head{}, err
				}
				d := rows[rule]
				ann, err := redactMap(rd.pol, d.Annotations)
				if err != nil {
					return head{}, err
				}
				h := head{severity: d.Severity, ann: ann}
				heads[rule] = h
				return h, nil
			}
			var last []byte
			for _, h := range hits {
				r, ok := recs[h.key]
				if !ok {
					continue // one snapshot: a row the scan saw is there
				}
				hd, err := headOf(h.key.Rule)
				if err != nil {
					return err
				}
				b, err := EncodeInstance(rd.instance(r, h.labels, hd.severity, hd.ann))
				if err != nil {
					return err
				}
				if !page.add(b) {
					// The byte budget: the page ends at the last item it holds (review r2 R2-2).
					more, pos = true, last
					break
				}
				last = append(append([]byte{}, h.key.Rule[:]...), h.key.LabelsHash[:]...)
			}
		}
		var c cursor
		if more {
			c = cursor{route: routeInstances, filter: filter, pos: pos}
		}
		pg, err := next(rd.k, more, c)
		if err != nil {
			return err
		}
		out = core.InstancePage{Items: page.items, Page: pg}
		return nil
	})
	return out, err
}

// Instance implements core.AlertHistory: one instance of a live rule with its last notification.
func (s *Service) Instance(ctx context.Context, rc *core.RequestCtx, ruleUID, instance string) (core.AlertInstance, error) {
	var out core.AlertInstance
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		rule, err := rd.tx.RuleID(ctx, ruleUID)
		if err != nil {
			return err
		}
		lh, err := parseInstanceID(rd.k, rule, instance)
		if err != nil {
			return core.ErrNotFound
		}
		r, err := rd.tx.Instance(ctx, rule, lh)
		if err != nil {
			return err
		}
		labels, err := redactMap(rd.pol, r.Labels)
		if err != nil {
			return err
		}
		ann, err := redactMap(rd.pol, r.Annotations)
		if err != nil {
			return err
		}
		out = rd.instance(r, labels, r.Severity, ann)
		n, ok, err := rd.tx.LastNotification(ctx, rule, lh)
		if err != nil || !ok {
			return err
		}
		last, err := rd.notification(rule, n)
		if err != nil {
			return err
		}
		out.LastNotification = &last
		return nil
	})
	return out, err
}

// ruleRef is the page's rule with its title redacted.
func (rd *reader) ruleRef(r store.HistoryRule) (core.RuleRef, error) {
	title, err := redactText(rd.pol, r.Title)
	if err != nil {
		return core.RuleRef{}, err
	}
	return core.RuleRef{UID: r.UID, Title: title, Paused: r.Paused, Deleted: r.Deleted}, nil
}

// window resolves a history request's window: the cursor's on a continuation (a given from or to
// must equal it), else the request's (the gateway's defaults), else the last 24 h.
func (s *Service) window(k []byte, q core.HistoryQuery, r route, filter [32]byte) (from, to time.Time, c *cursor, err error) {
	if q.Cursor != "" {
		cc, err := openCursor(k, q.Cursor, r, filter, q.From, q.To)
		if err != nil {
			return time.Time{}, time.Time{}, nil, err
		}
		return cc.from, cc.to, &cc, nil
	}
	to = s.now().UTC()
	if q.To != nil {
		to = *q.To
	}
	from = to.Add(-defaultWindow)
	if q.From != nil {
		from = *q.From
	}
	return from, to, nil, nil
}

// instanceFilter opens the request's instance id under the rule's key (404 when it does not open).
func instanceFilter(k []byte, rule uuid.UUID, instance string) (*[8]byte, error) {
	if instance == "" {
		return nil, nil
	}
	lh, err := parseInstanceID(k, rule, instance)
	if err != nil {
		return nil, core.ErrNotFound
	}
	return &lh, nil
}

// Transitions implements core.AlertHistory: a page of a rule's transitions newest first, with the
// window's summary on the first page; a deleted rule is served with rule.deleted.
func (s *Service) Transitions(ctx context.Context, rc *core.RequestCtx, q core.HistoryQuery) (core.TransitionPage, error) {
	kind := q.Kind
	if kind == "" {
		kind = core.HistoryAll
	}
	filter := filterHash("history", q.RuleUID, q.Instance, string(kind))
	limit := max(q.Limit, 1)
	var out core.TransitionPage
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		rule, err := rd.tx.RuleAnyByUID(ctx, q.RuleUID)
		if err != nil {
			return err
		}
		lh, err := instanceFilter(rd.k, rule.ID, q.Instance)
		if err != nil {
			return err
		}
		from, to, cur, err := s.window(rd.k, q, routeTransitions, filter)
		if err != nil {
			return err
		}
		f := store.TransitionFilter{Rule: rule.ID, LabelsHash: lh, From: from, To: to, BeforeAt: to}
		if cur != nil {
			if len(cur.pos) != 24 {
				return core.ErrCursorInvalid
			}
			f.BeforeAt, f.BeforeID = fromMicro(cur.pos[:8]), uuid.UUID(cur.pos[8:])
		}
		scanCap := limit
		if kind != core.HistoryAll {
			scanCap = scanFactor * limit
		}
		rows, last, more, err := rd.scanTransitions(ctx, f, string(kind), limit, scanCap)
		if err != nil {
			return err
		}
		if out.Rule, err = rd.ruleRef(rule); err != nil {
			return err
		}
		if cur == nil {
			fired, flaps, err := rd.tx.HistorySummary(ctx, rule.ID, lh, from, to)
			if err != nil {
				return err
			}
			out.Summary = &core.HistorySummary{Fired: fired, Flaps: flaps, LastEvalAt: rule.LastEvalAt, LastEvalStatus: rule.LastEvalStatus}
		}
		var page budget
		for i, r := range rows {
			labels, err := redactMap(rd.pol, r.Labels)
			if err != nil {
				return err
			}
			it := core.AlertTransition{At: r.At, Kind: r.Kind, From: r.From, To: r.To, FlagsBefore: flagNames(r.FlagsBefore),
				FlagsAfter: flagNames(r.FlagsAfter), Instance: instanceID(rd.k, rule.ID, r.LabelsHash), RuleVersion: r.RuleVersion,
				Severity: r.Severity, DataStatus: r.DataStatus, Value: r.Value, Threshold: r.Threshold, EntityID: r.EntityID, Labels: labels}
			if r.ActorKind != nil && r.ActorID != nil {
				it.Actor = &core.TransitionActor{Kind: *r.ActorKind, ID: *r.ActorID}
			}
			b, err := encodeTransition(it)
			if err != nil {
				return err
			}
			if !page.add(b) {
				more, last = true, rows[i-1]
				break
			}
		}
		out.Items = page.items
		var c cursor
		if more {
			c = cursor{route: routeTransitions, filter: filter, from: from, to: to, pos: append(micro(last.At), last.ID[:]...)}
		}
		out.Page, err = next(rd.k, more, c)
		return err
	})
	return out, err
}

// scanTransitions reads a history page (review r1 #5): batches of at most scanBatch rows newest
// first, kept when kind is all or theirs, until limit rows are kept or scanCap rows were scanned.
// It returns the kept rows, the last row scanned and whether rows remain after it, so a sparse
// kind is a short page with a cursor, never a scan of the whole window.
func (rd *reader) scanTransitions(ctx context.Context, f store.TransitionFilter, kind string, limit, scanCap int) ([]store.TransitionRecord, store.TransitionRecord, bool, error) {
	var out []store.TransitionRecord
	var last store.TransitionRecord
	done := 0
	for {
		want := min(scanBatch, scanCap-done)
		f.Limit = want + 1
		rows, err := rd.tx.Transitions(ctx, f)
		if err != nil {
			return nil, last, false, err
		}
		for i, r := range rows[:min(len(rows), want)] {
			done++
			last = r
			if kind != string(core.HistoryAll) && r.Kind != kind {
				continue
			}
			out = append(out, r)
			if len(out) == limit {
				return out, last, i+1 < len(rows), nil
			}
		}
		if len(rows) <= want {
			return out, last, false, nil
		}
		if done >= scanCap {
			return out, last, true, nil
		}
		f.BeforeAt, f.BeforeID = last.At, last.ID
	}
}

// notification builds the API's notification of rule's member row.
func (rd *reader) notification(rule uuid.UUID, n store.NotificationRecord) (core.AlertNotification, error) {
	name, err := redactText(rd.pol, n.CPName)
	if err != nil {
		return core.AlertNotification{}, err
	}
	var lh [8]byte
	copy(lh[:], n.LabelsHash)
	return core.AlertNotification{Job: n.Job, At: n.At, Instance: instanceID(rd.k, rule, lh), SentAs: n.SentAs,
		AlertState: n.AlertState, Reason: n.Reason, ContactPoint: core.ContactPointRef{UID: n.CPUID, Name: name, Deleted: n.CPDeleted},
		IntegrationUID: n.IntegrationUID, IntegrationKind: n.IntegrationKind, RouteID: n.RouteID, Outcome: n.Outcome,
		Attempts: n.Attempts, FinishedAt: n.FinishedAt, Truncated: n.Truncated}, nil
}

// Notifications implements core.AlertHistory: a page of a rule's alert notifications newest first.
func (s *Service) Notifications(ctx context.Context, rc *core.RequestCtx, q core.HistoryQuery) (core.NotificationPage, error) {
	filter := filterHash("notifications", q.RuleUID, q.Instance)
	limit := max(q.Limit, 1)
	var out core.NotificationPage
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		rule, err := rd.tx.RuleAnyByUID(ctx, q.RuleUID)
		if err != nil {
			return err
		}
		lh, err := instanceFilter(rd.k, rule.ID, q.Instance)
		if err != nil {
			return err
		}
		from, to, cur, err := s.window(rd.k, q, routeNotifications, filter)
		if err != nil {
			return err
		}
		f := store.NotificationFilter{Rule: rule.ID, LabelsHash: lh, From: from, To: to,
			Before: store.NotificationPos{At: to, LabelsHash: []byte{}, StartsAt: to}, Limit: limit + 1}
		if cur != nil {
			if len(cur.pos) != 40 {
				return core.ErrCursorInvalid
			}
			f.Before = store.NotificationPos{At: fromMicro(cur.pos[:8]), Job: uuid.UUID(cur.pos[8:24]), LabelsHash: cur.pos[24:32],
				StartsAt: fromMicro(cur.pos[32:40])}
		}
		rows, err := rd.tx.Notifications(ctx, f)
		if err != nil {
			return err
		}
		if out.Rule, err = rd.ruleRef(rule); err != nil {
			return err
		}
		more := len(rows) > limit
		rows = rows[:min(len(rows), limit)]
		var page budget
		for i, r := range rows {
			it, err := rd.notification(rule.ID, r)
			if err != nil {
				return err
			}
			b, err := encodeNotification(it)
			if err != nil {
				return err
			}
			if !page.add(b) {
				more, rows = true, rows[:i]
				break
			}
		}
		out.Items = page.items
		var c cursor
		if more {
			last := rows[len(rows)-1]
			pos := append(micro(last.At), last.Job[:]...)
			pos = append(append(pos, last.LabelsHash...), micro(last.StartsAt)...)
			c = cursor{route: routeNotifications, filter: filter, from: from, to: to, pos: pos}
		}
		out.Page, err = next(rd.k, more, c)
		return err
	})
	return out, err
}

// Attempts implements core.AlertHistory: a page of a frozen notification job's sends, oldest
// first; a job without a log row (a test send, a job never frozen, an unknown one) is not found.
func (s *Service) Attempts(ctx context.Context, rc *core.RequestCtx, job uuid.UUID, cursorText string, limit int) (core.AttemptPage, error) {
	filter := filterHash("attempts", job.String())
	limit = max(limit, 1)
	var out core.AttemptPage
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		jobAt, ok, err := rd.tx.JobLogAt(ctx, job)
		if err != nil {
			return err
		}
		if !ok {
			return core.ErrNotFound
		}
		afterAt, afterID := jobAt, uuid.Nil
		if cursorText != "" {
			c, err := openCursor(rd.k, cursorText, routeAttempts, filter, nil, nil)
			if err != nil || len(c.pos) != 24 {
				return core.ErrCursorInvalid
			}
			afterAt, afterID = fromMicro(c.pos[:8]), uuid.UUID(c.pos[8:])
		}
		rows, err := rd.tx.JobAttempts(ctx, job, jobAt, afterAt, afterID, limit+1)
		if err != nil {
			return err
		}
		more := len(rows) > limit
		rows = rows[:min(len(rows), limit)]
		var page budget
		for i, r := range rows {
			reason, err := redactText(rd.pol, r.Reason)
			if err != nil {
				return err
			}
			b, err := encodeAttempt(core.Attempt{Attempt: r.Attempt, At: r.At, Status: r.Status, ResponseCode: r.ResponseCode,
				LatencyMs: r.LatencyMs, ErrorClass: r.ErrorClass, Reason: reason})
			if err != nil {
				return err
			}
			if !page.add(b) {
				more, rows = true, rows[:i]
				break
			}
		}
		out.Items = page.items
		var c cursor
		if more {
			last := rows[len(rows)-1]
			c = cursor{route: routeAttempts, filter: filter, pos: append(micro(last.At), last.ID[:]...)}
		}
		out.Page, err = next(rd.k, more, c)
		return err
	})
	return out, err
}
