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
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// InstanceKeyField is the organisation secret that keys instance ids and cursors (owner "orgs").
const InstanceKeyField = secrets.InstanceKeyField

// statementTimeout bounds every statement of a read (503 query_timeout past it).
const statementTimeout = 5 * time.Second

// scanFactor is how many rows a filtered page (labels on the instances, kind on the history)
// scans per row it may return.
const scanFactor = 10

// scanBatch is the rows one statement of a scan reads: keys and labels of instances, or
// transitions, never the display fields of rows that may not match (#576 review r1 #4, #5). The
// page consumes each batch as it comes (review r4 R4-1): a row that does not match is dropped,
// a match is encoded and charged to the byte budget at once, so no more than one batch of label
// data is held at a time.
const scanBatch = 50

// defaultWindow is the history window when the request gives none (the gateway resolves it).
const defaultWindow = 24 * time.Hour

// Service implements core.AlertHistory over the store, the redaction loader and the secret store.
type Service struct {
	db  *store.Db
	pol redact.Loader
	sec *secrets.Store
	now func() time.Time
	// logger records each ack written; nil logs nothing.
	logger *slog.Logger
	// keys caches, per organisation, the ref of its instance key's secret row: never its value.
	keys sync.Map
	// afterPolicy is a test hook run between the policy read and the page statements.
	afterPolicy func()
	// afterAckWrite is a test hook run after an ack's SetAck statement (§4.1 step 5), the instance
	// row locked.
	afterAckWrite func()
	// stateAtCap is the state-at window scan's row cap (0: StateAtMaxRows); stateAtHook a test
	// hook told each state-at statement that reads rule rows and its rule ids.
	stateAtCap  int
	stateAtHook func(stmt string, rules []uuid.UUID)
	// incidentPage is the incident snapshot's page size (0: incidentPageSize; #695).
	incidentPage int
}

var _ core.AlertHistory = (*Service)(nil)

// New returns the service over db (the pulsus_app pool), the process's policy loader and the
// secret store.
func New(db *store.Db, pol redact.Loader, sec *secrets.Store) *Service {
	return &Service{db: db, pol: pol, sec: sec, now: time.Now}
}

// WithLogger sets the logger of the ack writes and returns s.
func (s *Service) WithLogger(l *slog.Logger) *Service {
	s.logger = l
	return s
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

// FullScope is fullScope for the silence API, whose answers are as the instances' (ADR-0098).
func FullScope(rc *core.RequestCtx) error { return fullScope(rc) }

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

// classify maps a read's or an ack's error to the API's: the domain errors pass, a key or policy
// failure and a statement or lock timeout (an ack's wait for a tick past 1 s) become their
// HistoryUnavailable reasons, anything else store_unavailable. A cancelled request stays
// context.Canceled.
func classify(ctx context.Context, err error) error {
	var hu *core.HistoryUnavailable
	var se *secretError
	var sr *core.StateAtRange
	var si *core.StateAtIncomplete
	var oor *core.EventOutOfRetention
	switch {
	case err == nil:
		return nil
	case errors.Is(err, core.ErrNotFound), errors.Is(err, core.ErrScopeDenied), errors.Is(err, core.ErrCursorInvalid),
		errors.Is(err, core.ErrAckNotActive), errors.Is(err, core.ErrAckMoved), errors.As(err, &oor), errors.Is(err, core.ErrStateAtTooBroad), errors.As(err, &sr), errors.As(err, &si),
		errors.Is(err, core.ErrIncidentNotOpen), errors.Is(err, core.ErrIncidentPartialRead), errors.Is(err, core.ErrIncidentMerged):
		return err
	case errors.As(err, &hu):
		return hu
	case errors.As(err, &se) || isSecretFailure(err):
		return &core.HistoryUnavailable{Reason: core.ReasonSecretStore, Err: err}
	case errors.Is(err, context.Canceled) && ctx.Err() != nil:
		return err
	case store.SQLState(err) == "57014" || store.SQLState(err) == "55P03" || errors.Is(err, context.DeadlineExceeded):
		return &core.HistoryUnavailable{Reason: core.ReasonQueryTimeout, Err: err}
	}
	return &core.HistoryUnavailable{Reason: core.ReasonStoreUnavailable, Err: err}
}

// read runs fn in the request's snapshot (§4.1): the scope check, the key's provisioning, then
// one READ ONLY transaction with a 5 s statement timeout and no JIT that reads the policy and the key and
// runs fn inside the key's Use. K and every key derived from it are zeroed before Use returns;
// nothing of it is cached.
func (s *Service) read(ctx context.Context, rc *core.RequestCtx, fn func(ctx context.Context, rd *reader) error) error {
	if err := fullScope(rc); err != nil {
		return err
	}
	return s.inTx(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		// The estimates of these statements grow with the history; past PostgreSQL's limits each read
		// would compile them first, which costs more than they take (#792, as #772's claim).
		if err := tx.DisableJIT(ctx); err != nil {
			return err
		}
		return tx.SetStatementTimeout(ctx, statementTimeout)
	}, fn)
}

// inTx provisions the organisation's instance key, then runs fn in one transaction of org with
// opts: setup first (its timeouts), then the policy read, then fn inside the key's Use. Every
// error is classified (classify).
func (s *Service) inTx(ctx context.Context, org core.OrgID, opts store.TxOptions, setup func(ctx context.Context, tx *store.OrgTx) error,
	fn func(ctx context.Context, rd *reader) error) error {
	ref, err := s.keyRef(ctx, org)
	if err != nil {
		return classify(ctx, err)
	}
	err = s.db.TxWith(ctx, org, opts, func(ctx context.Context, tx *store.OrgTx) error {
		if err := setup(ctx, tx); err != nil {
			return err
		}
		pol, err := s.pol.PolicyFor(ctx, org, tx)
		switch {
		case errors.Is(err, redact.ErrPolicy):
			return errRedaction
		case err != nil:
			return err
		}
		if s.afterPolicy != nil {
			s.afterPolicy()
		}
		plain, err := s.sec.GetForUse(ctx, tx, ref, keyOwner(org))
		if err != nil {
			if errors.Is(err, secrets.ErrNotFound) {
				s.keys.Delete(org) // provisioned again on the next request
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

// instance builds the API's instance from a row, its redacted labels and its rule's head
// (read once per rule): the id under K, and the ack only when
// it is effective (#640 §4.2: set, of the current episode, while firing, nodata or error).
func (rd *reader) instance(r store.InstanceRecord, labels map[string]string, h instanceHead) core.AlertInstance {
	out := buildInstance(r, instanceID(rd.k, r.Rule, r.LabelsHash), labels, h.severity, h.ann)
	out.RuleTitle = h.title
	return out
}

// buildInstance is instance with the id already made (pure: no key, #670).
func buildInstance(r store.InstanceRecord, id string, labels map[string]string, severity string, ann map[string]string) core.AlertInstance {
	out := core.AlertInstance{Rule: r.RuleUID, Instance: id, IsPlaceholder: r.Placeholder,
		State: r.State, Since: r.StateSince, ActiveAt: r.ActiveAt, FiredAt: r.FiredAt, ResolvedAt: r.ResolvedAt, LastEvalAt: r.LastEvalAt,
		Value: r.LastValue, Flags: flagNames(r.Flags &^ 1), DataStatus: dataStatus(r.Data), Severity: severity, EntityID: r.EntityID,
		Labels: labels, Annotations: ann}
	if alertcore.EffectiveAck(r.State, r.Flags, r.AckedEpisode, r.Episode) {
		out.Flags = flagNames(r.Flags)
		out.AckedBy, out.AckedByName, out.AckedAt = r.AckedBy, r.AckedByName, r.AckedAt
	}
	if r.IncidentNumber != nil {
		out.Incident = core.IncidentID(*r.IncidentNumber)
	}
	return out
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
		// Only the rules the caller may read are scanned (T11-024, #530): the gateway sets
		// q.Readable, and its zero value lists nothing.
		f := store.InstanceFilter{RuleUIDs: q.Rules, States: q.States, Readable: q.Readable}
		if q.Cursor != "" {
			c, err := openCursor(rd.k, q.Cursor, routeInstances, filter, nil, nil)
			if err != nil || len(c.pos) != 24 {
				return core.ErrCursorInvalid
			}
			f.AfterRule, f.AfterHash = uuid.UUID(c.pos[:16]), c.pos[16:]
		}
		page, pos, more, err := rd.streamInstances(ctx, rc, q.ReadCheck, f, q.Labels, limit, scanCap)
		if err != nil {
			return err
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

// instanceHead is a rule head as an instance shows it: severity, and title and annotations redacted.
type instanceHead struct {
	severity, title string
	ann             map[string]string
}

// head redacts a rule's head for its instances.
func (rd *reader) head(severity, title string, annotations []byte) (instanceHead, error) {
	ann, err := redactMap(rd.pol, annotations)
	if err != nil {
		return instanceHead{}, err
	}
	title, err = redactText(rd.pol, title)
	return instanceHead{severity: severity, title: title, ann: ann}, err
}

// streamInstances builds an instance page as it scans (§4.1 step 4, review r1 #4, r3 R3-1, r4
// R4-1): batches of at most scanBatch keys and labels strictly after f's position; a row whose
// redacted labels do not match is dropped at once; the batch's matches get their display fields
// (InstancesByKeys) and, the first time the page reaches a rule, its head (read and redacted once);
// each is encoded and charged to the byte budget in order. The page ends when limit items are
// in it (the cursor at the last item), when the next item would take it over the budget (the
// cursor at the last item it holds: that next item, and its rule's head when new, were read to
// find this out, and the continuation reads them again), or after scanCap rows (the cursor at the
// last row scanned).
func (rd *reader) streamInstances(ctx context.Context, rc *core.RequestCtx, check core.RuleReadFilter, f store.InstanceFilter,
	ms []core.LabelMatcher, limit, scanCap int) (budget, []byte, bool, error) {
	var page budget
	// allowed is each scanned rule's re-check (#530): check asked about the rule as this snapshot
	// sees it (its head's owner team), so a rule that left the caller's teams after f.Readable was
	// computed is skipped like a row the matchers drop. A nil check allows every rule.
	allowed := map[uuid.UUID]bool{}
	decide := func(rows []store.InstanceScanRow) error {
		var undecided []uuid.UUID
		for _, r := range rows {
			if _, ok := allowed[r.Rule]; !ok && !slices.Contains(undecided, r.Rule) {
				undecided = append(undecided, r.Rule)
			}
		}
		if len(undecided) == 0 {
			return nil
		}
		if check == nil {
			for _, id := range undecided {
				allowed[id] = true
			}
			return nil
		}
		displays, err := rd.tx.RuleDisplays(ctx, undecided)
		if err != nil {
			return err
		}
		refs := make([]core.RuleAuthzRef, 0, len(undecided))
		for _, id := range undecided {
			if d, ok := displays[id]; ok {
				refs = append(refs, d.Authz)
			}
		}
		ok, err := check(ctx, rc, refs)
		if err != nil {
			return err
		}
		for _, id := range undecided {
			allowed[id] = slices.Contains(ok, id)
		}
		return nil
	}
	heads := map[uuid.UUID]instanceHead{}
	headOf := func(rule uuid.UUID) (instanceHead, error) {
		if h, ok := heads[rule]; ok {
			return h, nil
		}
		rows, err := rd.tx.RuleDisplays(ctx, []uuid.UUID{rule})
		if err != nil {
			return instanceHead{}, err
		}
		d := rows[rule]
		h, err := rd.head(d.Severity, d.Title, d.Annotations)
		if err != nil {
			return instanceHead{}, err
		}
		heads[rule] = h
		return h, nil
	}
	keyOf := func(k core.InstanceKey) []byte { return append(append([]byte{}, k.Rule[:]...), k.LabelsHash[:]...) }
	type match struct {
		key    core.InstanceKey
		labels map[string]string
		last   bool // the batch's last row
	}
	var lastEmitted, lastScanned []byte
	done, emitted := 0, 0
	for {
		want := min(scanBatch, scanCap-done)
		f.Limit = want + 1
		rows, err := rd.tx.InstanceKeys(ctx, f)
		if err != nil {
			return budget{}, nil, false, err
		}
		end := len(rows) <= want // no row after this batch
		rows = rows[:min(len(rows), want)]
		if err := decide(rows); err != nil {
			return budget{}, nil, false, err
		}
		var hits []match
		for i := range rows {
			r := &rows[i]
			done++
			if !allowed[r.Rule] {
				r.Labels = nil
				continue
			}
			labels, err := redactMap(rd.pol, r.Labels)
			r.Labels = nil // the raw labels are dropped as the scan goes
			if err != nil {
				return budget{}, nil, false, err
			}
			if matches(labels, ms) {
				hits = append(hits, match{key: core.InstanceKey{Rule: r.Rule, LabelsHash: r.LabelsHash}, labels: labels, last: i == len(rows)-1})
			}
		}
		if len(rows) > 0 {
			lastScanned = keyOf(core.InstanceKey{Rule: rows[len(rows)-1].Rule, LabelsHash: rows[len(rows)-1].LabelsHash})
		}
		if len(hits) > 0 {
			keys := make([]core.InstanceKey, len(hits))
			for i, m := range hits {
				keys[i] = m.key
			}
			recs, err := rd.tx.InstancesByKeys(ctx, keys)
			if err != nil {
				return budget{}, nil, false, err
			}
			for _, m := range hits {
				r, ok := recs[m.key]
				if !ok {
					continue // one snapshot: a row the scan saw is there
				}
				hd, err := headOf(m.key.Rule)
				if err != nil {
					return budget{}, nil, false, err
				}
				b, err := EncodeInstance(rd.instance(r, m.labels, hd))
				if err != nil {
					return budget{}, nil, false, err
				}
				if !page.add(b) {
					return page, lastEmitted, true, nil // the byte budget (review r2 R2-2)
				}
				lastEmitted = keyOf(m.key)
				if emitted++; emitted == limit {
					return page, lastEmitted, !m.last || !end, nil
				}
			}
		}
		if end {
			return page, lastScanned, false, nil
		}
		if done >= scanCap {
			return page, lastScanned, true, nil
		}
		f.AfterRule, f.AfterHash = uuid.UUID(lastScanned[:16]), lastScanned[16:]
	}
}

// Instance implements core.AlertHistory: one instance of a live rule with its last notification.
func (s *Service) Instance(ctx context.Context, rc *core.RequestCtx, ruleUID, instance string) (core.AlertInstance, error) {
	var out core.AlertInstance
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		rule, err := rd.tx.RuleID(ctx, ruleUID)
		if err != nil {
			return err
		}
		// The rule as the authoriser sees it, in this read's snapshot (#530 review r1 #1).
		ref, err := rd.tx.RuleAuthzRef(ctx, ruleUID)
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
		hd, err := rd.head(r.Severity, r.RuleTitle, r.Annotations)
		if err != nil {
			return err
		}
		out = rd.instance(r, labels, hd)
		out.Authz = ref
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
		if out.Rule, err = rd.ruleRef(rule); err != nil {
			return err
		}
		// The rule as the authoriser sees it, in this page's snapshot (#530 review r1 #1).
		if out.Authz, err = rd.tx.RuleAuthzRef(ctx, q.RuleUID); err != nil {
			return err
		}
		if cur == nil {
			sum, err := rd.tx.HistorySummary(ctx, rule.ID, lh, from, to)
			if err != nil {
				return err
			}
			out.Summary = &core.HistorySummary{Fired: sum.Fired, Flaps: sum.Flaps, LastEvalAt: rule.LastEvalAt, LastEvalStatus: rule.LastEvalStatus,
				Acked: sum.Acked}
			if sum.Acked > 0 {
				mtta := sum.MttaMs
				out.Summary.MttaMs = &mtta
			}
		}
		page, last, more, err := rd.streamTransitions(ctx, f, rule.ID, string(kind), limit, scanCap)
		if err != nil {
			return err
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

// streamTransitions builds a history page as it scans (review r1 #5, r4 R4-1): batches of at
// most scanBatch rows newest first; a row of another kind is dropped at once; a kept row is
// redacted, encoded and charged to the byte budget at once. The page ends with limit items (the
// cursor at the last), when the next item would take it over the budget (the cursor at the last
// item it holds), or after scanCap rows (the cursor at the last row scanned), so a sparse kind is
// a short page with a cursor, never a scan of the whole window.
func (rd *reader) streamTransitions(ctx context.Context, f store.TransitionFilter, rule uuid.UUID, kind string, limit, scanCap int) (budget, store.TransitionRecord, bool, error) {
	var page budget
	var lastEmitted, lastScanned store.TransitionRecord
	done, emitted := 0, 0
	for {
		want := min(scanBatch, scanCap-done)
		f.Limit = want + 1
		rows, err := rd.tx.Transitions(ctx, f)
		if err != nil {
			return budget{}, lastScanned, false, err
		}
		end := len(rows) <= want
		rows = rows[:min(len(rows), want)]
		for i := range rows {
			r := rows[i]
			rows[i].Labels = nil // the raw labels are dropped as the scan goes
			done++
			lastScanned = r
			lastScanned.Labels = nil
			if kind != string(core.HistoryAll) && r.Kind != kind {
				continue
			}
			labels, err := redactMap(rd.pol, r.Labels)
			if err != nil {
				return budget{}, lastScanned, false, err
			}
			b, err := encodeTransition(rd.transition(rule, r, labels))
			if err != nil {
				return budget{}, lastScanned, false, err
			}
			if !page.add(b) {
				return page, lastEmitted, true, nil // the byte budget (review r2 R2-2)
			}
			lastEmitted = lastScanned
			if emitted++; emitted == limit {
				return page, lastEmitted, i < len(rows)-1 || !end, nil
			}
		}
		if end {
			return page, lastScanned, false, nil
		}
		if done >= scanCap {
			return page, lastScanned, true, nil
		}
		f.BeforeAt, f.BeforeID = lastScanned.At, lastScanned.ID
	}
}

// transition is the API's image of a row of rule with its redacted labels.
func (rd *reader) transition(rule uuid.UUID, r store.TransitionRecord, labels map[string]string) core.AlertTransition {
	it := core.AlertTransition{At: r.At, Kind: r.Kind, From: r.From, To: r.To, FlagsBefore: flagNames(r.FlagsBefore),
		FlagsAfter: flagNames(r.FlagsAfter), Instance: instanceID(rd.k, rule, r.LabelsHash), RuleVersion: r.RuleVersion,
		Severity: r.Severity, DataStatus: r.DataStatus, Value: r.Value, Threshold: r.Threshold, EntityID: r.EntityID, Labels: labels}
	if r.ActorKind != nil && r.ActorID != nil {
		it.Actor = &core.TransitionActor{Kind: *r.ActorKind, ID: *r.ActorID, Name: r.ActorName}
	}
	return it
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
		Attempts: n.Attempts, FinishedAt: n.FinishedAt, Truncated: n.Truncated, StartsAt: n.StartsAt}, nil
}

// Notifications implements core.AlertHistory: a page of a rule's alert notifications newest first.
func (s *Service) Notifications(ctx context.Context, rc *core.RequestCtx, q core.HistoryQuery) (core.NotificationPage, error) {
	if q.Event != nil {
		return s.eventNotifications(ctx, rc, q)
	}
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
			f.Before = notificationPos(cur.pos)
		}
		rows, err := rd.tx.Notifications(ctx, f)
		if err != nil {
			return err
		}
		if out.Rule, err = rd.ruleRef(rule); err != nil {
			return err
		}
		// The rule as the authoriser sees it, in this page's snapshot (#530 review r1 #1).
		if out.Authz, err = rd.tx.RuleAuthzRef(ctx, q.RuleUID); err != nil {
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
			c = cursor{route: routeNotifications, filter: filter, from: from, to: to, pos: notificationPlace(rows[len(rows)-1].NotificationPos)}
		}
		out.Page, err = next(rd.k, more, c)
		return err
	})
	return out, err
}

// notificationPlace is a message's place in a cursor, notificationPos what it says.
func notificationPlace(p store.NotificationPos) []byte {
	pos := append(micro(p.At), p.Job[:]...)
	return append(append(pos, p.LabelsHash...), micro(p.StartsAt)...)
}

func notificationPos(b []byte) store.NotificationPos {
	return store.NotificationPos{At: fromMicro(b[:8]), Job: uuid.UUID(b[8:24]), LabelsHash: b[24:32], StartsAt: fromMicro(b[32:40])}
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
			reason, err := redactText(rd.pol, string(core.DeliveryRefusal(r.Reason).Shown()))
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
