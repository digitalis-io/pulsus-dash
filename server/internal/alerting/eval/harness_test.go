package eval_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
)

// The unit tests run the evaluator over an in-memory fake of its reader and writer, inside
// testing/synctest bubbles: time is virtual, and the evaluator's clock is time.Now.

var (
	testOrg     = core.OrgID(uuid.MustParse("00000000-0000-0000-0000-0000000000a1"))
	testBinding = uuid.MustParse("00000000-0000-0000-0000-0000000000b1")
)

type verKey struct {
	rule    uuid.UUID
	version int64
}

// fakeDB is the rule store and the evaluator's tables in memory. Write applies a batch with the
// semantics of store.OrgTx.WriteEvalBatch: marks first, then the rows of the rules whose mark
// moved; an acked instance is never deleted.
type fakeDB struct {
	mu       sync.Mutex
	fence    core.Fence
	refs     map[uuid.UUID]core.EvalRuleRef
	versions map[verKey]core.RuleVersion
	bindings map[core.OrgID][]core.TenantBinding
	marks    map[uuid.UUID]time.Time
	insts    map[core.InstanceKey]core.InstanceRow
	acked    map[core.InstanceKey]bool
	trans    map[uuid.UUID]core.TransitionRow
	events   map[[32]byte]core.EventRow
	stats    []core.EvalStat
	carries  []core.CarryRow  // every carry applied, in order (#666)
	hours    []time.Time      // every replay hour recorded, in order (#666)
	batches  []core.EvalBatch // every applied batch
	stamped  []int64          // the event ids each commit stamped visible
	writes   []core.EvalBatch // every Write's batch, applied or not

	nWrites      int
	nLoads       int // RulesForEval calls
	nMarks       int // RuleEvalMarks calls
	nInstances   int
	writeHook    func(n int) (apply bool, err error)
	instanceHook func(ctx context.Context, ids []uuid.UUID) error
	back         map[uuid.UUID]time.Time  // the rules just brought back, and when
	resumed      map[uuid.UUID]time.Time  // just after the rules' newest resume
	pauseErr     error                    // RuleTickState fails with it when set
	frontiers    map[core.OrgID]time.Time // the grouper's persisted frontiers (#694)

	// The heartbeat (#645): the organisations with a heartbeat contact point, the error of their
	// read, and every heartbeat event inserted (by idem key), with the Write that inserted it.
	hbOrgs    []core.OrgID
	hbOrgsErr error
	hbEvents  map[[32]byte]hbEvent
	hbWrites  []hbEvent // every InsertHeartbeatEvent call, applied or not

	// progress is every MarkProgress call (ADR-0084), with the fence token at the call; batchErr
	// fails every WriteEvalBatch (the heartbeat inserts still commit).
	progress []progressMark
	batchErr error
	// hbDelay makes every heartbeat insert take this long (#737 code review r1 #1).
	hbDelay time.Duration
	// hbDelayOrg overrides hbDelay per organisation; hbFail fails an organisation's inserts.
	hbDelayOrg map[core.OrgID]time.Duration
	hbFail     map[core.OrgID]bool
}

// progressMark is one MarkProgress call.
type progressMark struct {
	at    time.Time
	token int64
}

// MarkProgress records a progress mark (eval.Writer).
func (f *fakeDB) MarkProgress() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.progress = append(f.progress, progressMark{at: time.Now(), token: f.fence.Token})
}

// marksIn returns the progress marks at or after from and before to.
func (f *fakeDB) marksIn(from, to time.Time) []progressMark {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []progressMark
	for _, m := range f.progress {
		if !m.at.Before(from) && m.at.Before(to) {
			out = append(out, m)
		}
	}
	return out
}

// nProgress is the number of progress marks so far.
func (f *fakeDB) nProgress() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.progress)
}

// hbEvent is one heartbeat event insert: its tick, fencing and the Write it ran in (from 1).
type hbEvent struct {
	org     core.OrgID
	tick    time.Time
	fencing int64
	write   int
	at      time.Time
}

func newFakeDB() *fakeDB {
	return &fakeDB{
		fence:    core.Fence{JobKey: core.JobAlertingLeader, Holder: uuid.New(), Token: 1},
		refs:     map[uuid.UUID]core.EvalRuleRef{},
		versions: map[verKey]core.RuleVersion{},
		bindings: map[core.OrgID][]core.TenantBinding{testOrg: {{OrgID: testOrg, ID: testBinding, Slug: "default"}}},
		marks:    map[uuid.UUID]time.Time{},
		insts:    map[core.InstanceKey]core.InstanceRow{},
		acked:    map[core.InstanceKey]bool{},
		trans:    map[uuid.UUID]core.TransitionRow{},
		events:   map[[32]byte]core.EventRow{},
		hbEvents: map[[32]byte]hbEvent{},
	}
}

func (f *fakeDB) HeartbeatOrgIDs(context.Context) ([]core.OrgID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.hbOrgs), f.hbOrgsErr
}

// InsertHeartbeatEvent records the insert; an applied one inserts the event unless its key is
// taken (a replay inserts nothing).
func (x *fakeTx) InsertHeartbeatEvent(_ context.Context, ev core.HeartbeatEvent) (int64, bool, error) {
	f := x.f
	f.mu.Lock()
	delay, fail := f.hbDelay, f.hbFail[x.org]
	if d, ok := f.hbDelayOrg[x.org]; ok {
		delay = d
	}
	f.mu.Unlock()
	if delay > 0 {
		time.Sleep(delay) // a slow heartbeat transaction, whatever its context (a synctest timer)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	e := hbEvent{org: x.org, tick: ev.Tick, fencing: ev.Fencing, write: x.n, at: time.Now()}
	f.hbWrites = append(f.hbWrites, e)
	if fail {
		return 0, false, errors.New("heartbeat insert failed")
	}
	if !x.apply {
		return 0, false, nil
	}
	k := core.HeartbeatEventKey(x.org, ev.Tick)
	if _, ok := f.hbEvents[k]; ok {
		return 0, false, nil
	}
	f.hbEvents[k] = e
	return int64(1000 + len(f.hbEvents)), true, nil
}

// heartbeats returns the committed heartbeat events, by tick.
func (f *fakeDB) heartbeats() []hbEvent {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]hbEvent, 0, len(f.hbEvents))
	for _, e := range f.hbEvents {
		out = append(out, e)
	}
	slices.SortFunc(out, func(a, b hbEvent) int { return a.tick.Compare(b.tick) })
	return out
}

// addRule stores spec as the next version of rule id (a new rule when id is zero) and returns id.
func (f *fakeDB) addRule(t *testing.T, id uuid.UUID, spec rulespec.Rule) uuid.UUID {
	t.Helper()
	canon, err := rulespec.Canonical(spec)
	if err != nil {
		t.Fatal(err)
	}
	return f.addRaw(id, canon, rulespec.SchemaVersion)
}

func (f *fakeDB) addRaw(id uuid.UUID, canon []byte, schema int64) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	if id == (uuid.UUID{}) {
		id = uuid.New()
	}
	if _, ok := f.refs[id]; !ok {
		f.refs[id] = core.EvalRuleRef{Org: testOrg, ID: id, UID: "r-" + id.String()[:8], OwnerSA: uuid.New()}
	}
	ref := f.refs[id]
	ref.Version++
	f.refs[id] = ref
	f.versions[verKey{id, ref.Version}] = core.RuleVersion{RuleID: id, RuleVersionInfo: core.RuleVersionInfo{Version: ref.Version},
		SchemaVersion: schema, Spec: canon}
	return id
}

// removeRule deletes rule id: its ref is no longer live.
func (f *fakeDB) removeRule(id uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.refs, id)
}

func (f *fakeDB) setRef(id uuid.UUID, mod func(r *core.EvalRuleRef)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := f.refs[id]
	mod(&r)
	f.refs[id] = r
}

func (f *fakeDB) setMark(id uuid.UUID, at time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.marks[id] = at
}

func (f *fakeDB) RulesForEval(ctx context.Context) ([]core.EvalRuleRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nLoads++
	out := make([]core.EvalRuleRef, 0, len(f.refs))
	for id, r := range f.refs {
		r.LastEval = f.marks[id]
		out = append(out, r)
	}
	slices.SortFunc(out, func(a, b core.EvalRuleRef) int { return bytes.Compare(a.ID[:], b.ID[:]) })
	return out, nil
}

func (f *fakeDB) ReadOrg(ctx context.Context, org core.OrgID, fn func(ctx context.Context, r eval.OrgReader) error) error {
	return fn(ctx, fakeOrg{f: f, org: org})
}

func (f *fakeDB) ListenRules(ctx context.Context, wake, ready chan<- struct{}) error {
	<-ctx.Done()
	return nil
}

type fakeOrg struct {
	f   *fakeDB
	org core.OrgID
}

func (o fakeOrg) TenantBindings(ctx context.Context) ([]core.TenantBinding, error) {
	o.f.mu.Lock()
	defer o.f.mu.Unlock()
	return slices.Clone(o.f.bindings[o.org]), nil
}

func (o fakeOrg) RuleSpecsAt(ctx context.Context, refs []core.EvalRuleRef) ([]core.RuleVersion, error) {
	o.f.mu.Lock()
	defer o.f.mu.Unlock()
	var out []core.RuleVersion
	for _, r := range refs {
		if v, ok := o.f.versions[verKey{r.ID, r.Version}]; ok {
			out = append(out, v)
		}
	}
	return out, nil
}

func (o fakeOrg) RuleTickState(ctx context.Context, id uuid.UUID) (core.RuleTick, error) {
	o.f.mu.Lock()
	defer o.f.mu.Unlock()
	if o.f.pauseErr != nil {
		return core.RuleTick{}, o.f.pauseErr
	}
	// The fakes keep no epoch: -1 skips the check.
	back, fresh := o.f.back[id]
	if !fresh {
		back = o.f.resumed[id]
	}
	return core.RuleTick{Paused: o.f.refs[id].Paused, Epoch: -1, Fresh: fresh, Back: back}, nil
}

func (o fakeOrg) GrouperFrontier(context.Context) (*time.Time, error) {
	o.f.mu.Lock()
	defer o.f.mu.Unlock()
	if f, ok := o.f.frontiers[o.org]; ok {
		return &f, nil
	}
	return nil, nil
}

func (o fakeOrg) RuleEvalMarks(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]time.Time, error) {
	o.f.mu.Lock()
	o.f.nMarks++
	defer o.f.mu.Unlock()
	out := map[uuid.UUID]time.Time{}
	for _, id := range ids {
		if m, ok := o.f.marks[id]; ok {
			out[id] = m
		}
	}
	return out, nil
}

func (o fakeOrg) Instances(ctx context.Context, ids []uuid.UUID, fn func(core.InstanceRow) error) error {
	o.f.mu.Lock()
	o.f.nInstances++
	hook := o.f.instanceHook
	o.f.mu.Unlock()
	if hook != nil {
		if err := hook(ctx, ids); err != nil {
			return err
		}
	}
	o.f.mu.Lock()
	var rows []core.InstanceRow
	for _, r := range o.f.insts {
		if ids == nil || slices.Contains(ids, r.Rule) {
			rows = append(rows, r)
		}
	}
	o.f.mu.Unlock()
	for _, r := range rows {
		if err := fn(r); err != nil {
			return err
		}
	}
	return nil
}

func (f *fakeDB) Fence() core.Fence {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.fence
}

func (f *fakeDB) setFence(token int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fence.Token = token
}

func (f *fakeDB) Write(ctx context.Context, org core.OrgID, fn func(ctx context.Context, tx eval.Tx) error) error {
	f.mu.Lock()
	f.nWrites++
	n := f.nWrites
	hook := f.writeHook
	f.mu.Unlock()
	apply, herr := true, error(nil)
	if hook != nil {
		apply, herr = hook(n)
	}
	tx := &fakeTx{f: f, apply: apply, org: org, n: n}
	if err := fn(ctx, tx); err != nil {
		return err
	}
	return herr
}

type fakeTx struct {
	f     *fakeDB
	apply bool
	org   core.OrgID
	n     int // the Write's number
}

func (x *fakeTx) WriteEvalBatch(ctx context.Context, b core.EvalBatch) ([]core.InstanceKey, []int64, []uuid.UUID, error) {
	f := x.f
	f.mu.Lock()
	defer f.mu.Unlock()
	f.writes = append(f.writes, b)
	if f.batchErr != nil {
		return nil, nil, nil, f.batchErr
	}
	if !x.apply {
		return nil, nil, nil, nil
	}
	moved := map[uuid.UUID]bool{}
	var stale []uuid.UUID
	for _, m := range b.Marks {
		if cur, ok := f.marks[m.Rule]; !ok || cur.Before(m.At) {
			f.marks[m.Rule] = m.At
			moved[m.Rule] = true
		} else {
			stale = append(stale, m.Rule)
		}
	}
	applied := core.EvalBatch{Fencing: b.Fencing}
	for _, m := range b.Marks {
		if moved[m.Rule] {
			applied.Marks = append(applied.Marks, m)
		}
	}
	for _, u := range b.Upserts {
		if moved[u.Rule] {
			k := core.InstanceKey{Rule: u.Rule, LabelsHash: u.LabelsHash}
			f.insts[k] = u
			applied.Upserts = append(applied.Upserts, u)
		}
	}
	var deleted []core.InstanceKey
	for _, k := range b.Deletes {
		if !moved[k.Rule] || f.acked[k] {
			continue
		}
		if _, ok := f.insts[k]; ok {
			delete(f.insts, k)
			deleted = append(deleted, k)
		}
	}
	applied.Deletes = deleted
	for _, tr := range b.Transitions {
		if moved[tr.Rule] {
			if _, ok := f.trans[tr.ID]; !ok {
				f.trans[tr.ID] = tr
				applied.Transitions = append(applied.Transitions, tr)
			}
		}
	}
	var ids []int64
	for _, ev := range b.Events {
		if moved[ev.Rule] {
			if _, ok := f.events[ev.IdemKey]; !ok {
				f.events[ev.IdemKey] = ev
				applied.Events = append(applied.Events, ev)
				ids = append(ids, int64(len(f.events)))
			}
		}
	}
	for _, s := range b.Stats {
		if moved[s.Rule] {
			f.stats = append(f.stats, s)
			applied.Stats = append(applied.Stats, s)
		}
	}
	for _, c := range b.Carries {
		if moved[c.Rule] {
			f.carries = append(f.carries, c)
			applied.Carries = append(applied.Carries, c)
		}
	}
	// The store records the hours of the marks that moved (RecordReplayHours).
	for _, h := range b.ReplayHours {
		for _, m := range b.Marks {
			if moved[m.Rule] && m.At.UTC().Truncate(time.Hour).Equal(h) {
				f.hours = append(f.hours, h)
				applied.ReplayHours = append(applied.ReplayHours, h)
				break
			}
		}
	}
	f.batches = append(f.batches, applied)
	return deleted, ids, stale, nil
}

// StampEventsVisible records the ids the commit stamped (the tick transaction's last statement).
func (x *fakeTx) StampEventsVisible(_ context.Context, ids []int64) error {
	x.f.mu.Lock()
	defer x.f.mu.Unlock()
	x.f.stamped = append(x.f.stamped, ids...)
	return nil
}

// instance returns the stored row of a rule's series (placeholder: the rule's placeholder).
func (f *fakeDB) instance(rule uuid.UUID, labels []keyhash.Label, placeholder bool) (core.InstanceRow, alertcore.InstanceState, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var k core.InstanceKey
	k.Rule = rule
	if placeholder {
		k.LabelsHash = eval.PlaceholderHash(rule)
	} else {
		k.LabelsHash = hash8(keyhash.Labels(labels))
	}
	r, ok := f.insts[k]
	var st alertcore.InstanceState
	if ok {
		_ = json.Unmarshal(r.EvalState, &st)
	}
	return r, st, ok
}

func hash8(h uint64) [8]byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], h)
	return b
}

// statsOf returns the stat rows of a rule, in commit order.
func (f *fakeDB) statsOf(rule uuid.UUID) []core.EvalStat {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []core.EvalStat
	for _, s := range f.stats {
		if s.Rule == rule {
			out = append(out, s)
		}
	}
	return out
}

// marksOf returns the committed marks of a rule, in commit order.
func (f *fakeDB) marksOf(rule uuid.UUID) []core.EvalMark {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []core.EvalMark
	for _, b := range f.batches {
		for _, m := range b.Marks {
			if m.Rule == rule {
				out = append(out, m)
			}
		}
	}
	return out
}

func (f *fakeDB) mark(rule uuid.UUID) time.Time {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.marks[rule]
}

// defaultSpec is the default rule: threshold above 0, for 0, interval 30 s, policies alert.
func defaultSpec() rulespec.Rule {
	op, v, ref := "above", 0.0, "A"
	return rulespec.Rule{Title: "rule", OwnerTeam: "team", Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: "up"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: &ref, Op: &op, Value: &v},
		Interval:  "30s", For: "0", Severity: "SEV2"}
}

func ptr[T any](v T) *T { return &v }

var jobA = []keyhash.Label{{Name: "job", Value: "a"}}

func series(labels []keyhash.Label, v float64) eval.Series {
	return eval.Series{Labels: labels, Value: v}
}

// logRec records log messages with their attributes.
type logRec struct {
	mu   sync.Mutex
	recs []logEntry
	// blockMsg, when set, makes Handle block on block for that message (a stalled log handler).
	blockMsg string
	block    chan struct{}
}

type logEntry struct {
	msg   string
	attrs map[string]any
}

func (h *logRec) Enabled(context.Context, slog.Level) bool { return true }
func (h *logRec) Handle(_ context.Context, r slog.Record) error {
	e := logEntry{msg: r.Message, attrs: map[string]any{}}
	r.Attrs(func(a slog.Attr) bool { e.attrs[a.Key] = a.Value.Any(); return true })
	h.mu.Lock()
	blockMsg, block := h.blockMsg, h.block
	h.mu.Unlock()
	if block != nil && r.Message == blockMsg {
		<-block
	}
	h.mu.Lock()
	h.recs = append(h.recs, e)
	h.mu.Unlock()
	return nil
}
func (h *logRec) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *logRec) WithGroup(string) slog.Handler      { return h }

func (h *logRec) count(msg string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, r := range h.recs {
		if r.msg == msg {
			n++
		}
	}
	return n
}

func (h *logRec) find(msg string) []logEntry {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []logEntry
	for _, r := range h.recs {
		if r.msg == msg {
			out = append(out, r)
		}
	}
	return out
}

// harness runs one evaluator over a fakeDB inside a synctest bubble.
type harness struct {
	t      *testing.T
	db     *fakeDB
	src    *evaltest.FakeSource
	ev     *eval.Evaluator
	log    *logRec
	ctx    context.Context
	cancel context.CancelFunc

	mu      sync.Mutex
	commits []eval.CommitInfo
	passErr []error
	passDur []time.Duration
}

// newHarness builds an evaluator over db and src with o (DB, Source unless src is nil, Clock,
// Logger and OnCommit are set here). The cache is refreshed once; no pass has run.
func newHarness(t *testing.T, db *fakeDB, src *evaltest.FakeSource, o eval.Options) *harness {
	t.Helper()
	h := &harness{t: t, db: db, src: src, log: &logRec{}}
	if src != nil {
		o.Source = src
	}
	o.Clock = time.Now
	o.Logger = slog.New(h.log)
	o.OnCommit = func(c eval.CommitInfo) {
		h.mu.Lock()
		h.commits = append(h.commits, c)
		h.mu.Unlock()
	}
	h.ev = eval.NewWith(o, db)
	h.ctx, h.cancel = context.WithCancel(context.Background())
	t.Cleanup(h.stop)
	if err := h.ev.Refresh(h.ctx); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	return h
}

// stop ends the term's goroutines and releases every hung call; it outwaits the slow heartbeat
// writes (hbDelay ignores the context), so the bubble ends with no goroutine left.
func (h *harness) stop() {
	h.cancel()
	h.ev.EndLifetime()
	if h.src != nil {
		h.src.Release()
	}
	h.db.mu.Lock()
	d := h.db.hbDelay
	for _, x := range h.db.hbDelayOrg {
		d = max(d, x)
	}
	h.db.mu.Unlock()
	if d > 0 {
		time.Sleep(d + time.Second)
	}
}

// pass runs one pass and records its error and duration.
func (h *harness) pass() error {
	start := time.Now()
	err := h.ev.Pass(h.ctx, h.db)
	h.mu.Lock()
	h.passErr = append(h.passErr, err)
	h.passDur = append(h.passDur, time.Since(start))
	h.mu.Unlock()
	return err
}

// run runs passes every 500 ms for d.
func (h *harness) run(d time.Duration) {
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		_ = h.pass()
		time.Sleep(500 * time.Millisecond)
	}
}

// until runs passes every 500 ms until cond holds; it fails the test after within.
func (h *harness) until(within time.Duration, what string, cond func() bool) {
	h.t.Helper()
	end := time.Now().Add(within)
	for !cond() {
		if time.Now().After(end) {
			h.t.Fatalf("%s: not within %v", what, within)
		}
		_ = h.pass()
		time.Sleep(500 * time.Millisecond)
	}
}

// committed reports whether rule's tick at was committed.
func (h *harness) committed(rule uuid.UUID, at time.Time) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, c := range h.commits {
		if c.Rule == rule && c.Tick.Equal(at) {
			return true
		}
	}
	return false
}

// infosOf returns the commits of a rule.
func (h *harness) infosOf(rule uuid.UUID) []eval.CommitInfo {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []eval.CommitInfo
	for _, c := range h.commits {
		if c.Rule == rule {
			out = append(out, c)
		}
	}
	return out
}

// commitsOf returns the committed ticks of a rule.
func (h *harness) commitsOf(rule uuid.UUID) []time.Time {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []time.Time
	for _, c := range h.commits {
		if c.Rule == rule {
			out = append(out, c.Tick)
		}
	}
	return out
}

// grid returns the first tick of rule id at or after t.
func grid(id uuid.UUID, interval time.Duration, t time.Time) time.Time {
	off := eval.OffsetOf(id, interval)
	ms, iv := t.Add(-off).UnixMilli(), interval.Milliseconds()
	q := ms / iv
	if ms%iv != 0 {
		q++
	}
	return time.UnixMilli(q * iv).Add(off).UTC()
}

// before returns the last tick of rule id strictly before t.
func before(id uuid.UUID, interval time.Duration, t time.Time) time.Time {
	return grid(id, interval, t).Add(-interval)
}

// idWithOffset returns a new rule id whose offset in interval is below limit.
func idWithOffset(interval, limit time.Duration) uuid.UUID {
	for {
		if id := uuid.New(); eval.OffsetOf(id, interval) < limit {
			return id
		}
	}
}
