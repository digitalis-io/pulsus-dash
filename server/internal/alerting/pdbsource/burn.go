package pdbsource

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/zeebo/xxh3"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// The SLO burn source (#684 §3.3, §4.2; T16 §4.1): a rule's ratio series on its tick grid, held
// per rule in a scope-keyed ring buffer of its longest window, read cold once and then only the
// last Lb ticks each tick; the core windows the per-tick series (T16-041). Every read reserves its
// worst case from one process budget before a byte is read and takes a slot by that reservation.
const (
	maxBurnSamples   = 1_000_000    // samples held per rule (8 MB); series cap Se = min(S, ⌊1e6 ÷ L⌋)
	maxLabelBytes    = 4 << 10      // per series, names + values
	maxLabels        = 32           // per series
	burnSeriesBytes  = 4<<10 + 1536 // per series: labels 4 KiB + 32 label headers × 32 B + series, ring, map and decode headers
	burnSampleBytes  = 48           // per sample read: 16 decoded + 8 on the grid + 24 scratch
	burnWireSample   = 64           // body cap per sample pair: `[<ts>,"<value>"],` is at most 48 B
	burnWireSeries   = 25 << 10     // body cap per series header: 6 × 4 KiB (every label byte \u-escaped) + framing
	burnWireSlack    = 64 << 10     // body cap of the envelope
	burnDecodeBytes  = 1 << 20      // per read: limiting reader and JSON decoder buffers
	burnScoreTick    = 32           // scoring scratch per tick: window copy, scores, two prefix sums
	burnAnswerSeries = 64           // per answered series
	smallReserve     = 24 << 20     // a read reserving ≤ 24 MiB takes a small slot, else a large one
	burnLargeSlots   = 2            // large reads in flight per process
	burnSmallSlots   = 4            // small reads in flight per process
	burnLateness     = 5 * time.Minute
	burnReconcile    = 15 * time.Minute
	burnIdle         = time.Hour
	burnSweepEvery   = time.Minute

	// DefaultBurnBudgetBytes and DefaultBurnMaxSeries are the defaults of
	// alerting.evaluator.burn_buffer_bytes and burn_max_series.
	DefaultBurnBudgetBytes = 512 << 20
	DefaultBurnMaxSeries   = 1000
)

// The burn read refusals: rule-level query errors (§4.2).
var (
	// ErrBurnTooLarge (burn_too_large): the read passed the rule's series, label, sample or body
	// cap; decoding stopped and the rule's buffer is dropped.
	ErrBurnTooLarge = errors.New("pdbsource: the burn read is over its series, label or sample cap")
	// ErrBurnBudget (burn_budget): the read's reservation did not fit the process budget even
	// after evicting idle buffers; nothing was sent.
	ErrBurnBudget = errors.New("pdbsource: the burn buffer budget is exhausted")
)

var nan = math.NaN()

func finiteValue(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

// burnKey is what a buffer was read under: a change of any part is a cold read (T16-023).
type burnKey struct {
	binding uuid.UUID
	tenant  uint64 // keyhash of the binding row as read (r.Tenant)
	scope   string // core.DataScope.Fingerprint()
	version int64
	query   string
	stepMs  int64
}

// burnSeries is one series of a buffer: its labels and a ring of L values, slot tick/step mod L.
type burnSeries struct {
	labels []keyhash.Label
	ring   []float64
	last   int64 // the newest tick with a finite value
}

// burnBuf is one rule's buffer. key, bytes, reconciled and used are guarded by burnState.mu;
// series, start and end by rw (writers hold both, burnState.mu first).
type burnBuf struct {
	key        burnKey
	l          int64 // ring length: the longest window in ticks
	step       int64
	rw         sync.RWMutex
	start, end int64 // grid ms of the first and last tick held
	series     map[uint64]*burnSeries
	bytes      int64  // held: series × burnSeriesBytes + 8 × samples
	charged    int64  // what the budget counts for this buffer; it belongs to the buffer from its install
	epoch      uint64 // set at install; a buffer is revalidated by its key and epoch after the slot
	pins       int    // answers using it; a pinned buffer is never evicted and stays counted
	dropped    bool   // out of the map while pinned: its charge goes at the last unpin
	reconciled int64  // tick of the last full read
	used       time.Time
}

// burnMetrics are the buffer metrics (#684 §3.3).
type burnMetrics struct {
	bytes   prometheus.Gauge
	refused *prometheus.CounterVec
	evicted prometheus.Counter
}

// burnState is the source's buffers, budget and slots.
type burnState struct {
	mu        sync.Mutex
	bufs      map[uuid.UUID]*burnBuf
	used      int64 // reserved + held
	budget    int64
	maxSeries int64
	large     chan struct{}
	small     chan struct{}
	lastSweep time.Time
	m         burnMetrics

	// The last read's reservation and slot, draws past a reservation, the most bytes ever counted
	// and a hook called as each answer is scored (tests).
	peak        int64
	scoreHook   func(rule uuid.UUID, reserved int64)
	orphans     int    // dropped buffers still pinned
	epochs      uint64 // the last epoch given to a buffer
	lastReserve int64
	lastSlot    string
	overdrafts  atomic.Int64
}

// init sets the budget, the cap and the slots from o and registers the metrics on o.Registerer.
func (b *burnState) init(o Options, log *slog.Logger) {
	b.bufs, b.budget, b.maxSeries = map[uuid.UUID]*burnBuf{}, o.BurnBudgetBytes, int64(o.BurnMaxSeries)
	b.large, b.small = make(chan struct{}, burnLargeSlots), make(chan struct{}, burnSmallSlots)
	if b.budget <= 0 {
		b.budget = DefaultBurnBudgetBytes
	}
	if b.maxSeries <= 0 {
		b.maxSeries = DefaultBurnMaxSeries
	}
	b.m = burnMetrics{
		bytes: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_burn_buffer_bytes",
			Help: "Bytes the SLO burn buffers hold or their reads reserved, against alerting.evaluator.burn_buffer_bytes."}),
		refused: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_burn_refused_total",
			Help: "SLO burn reads refused: rule_cap (a series, label, sample or body cap) or budget (the buffer budget)."},
			[]string{"reason"}),
		evicted: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_burn_evicted_total",
			Help: "SLO burn buffers of other rules evicted, least recently used first, to fit a read in the budget."}),
	}
	for _, r := range []string{"rule_cap", "budget"} {
		b.m.refused.WithLabelValues(r)
	}
	if o.Registerer == nil {
		return
	}
	for _, c := range []prometheus.Collector{b.m.bytes, b.m.refused, b.m.evicted} {
		if err := o.Registerer.Register(c); err != nil {
			log.Warn("alerting_burn_metrics_unregistered", "error", err.Error())
		}
	}
}

// burnPhaseMs is a rule's reconcile phase in ms: xxh3(rule id) mod 15 min, so the full re-reads of
// many rules spread over the period.
func burnPhaseMs(id uuid.UUID) int64 {
	return int64(xxh3.Hash(id[:]) % uint64(burnReconcile.Milliseconds())) //nolint:gosec // below 15 min in ms
}

// reconcilePoint is rule id's latest reconcile point at or before t (ms).
func reconcilePoint(id uuid.UUID, t int64) int64 {
	p := burnReconcile.Milliseconds()
	d := (t - burnPhaseMs(id)) % p
	if d < 0 {
		d += p
	}
	return t - d
}

// bindingHash is the keyhash of the binding row the rule was read with.
func bindingHash(b core.TenantBinding) uint64 {
	return keyhash.Labels([]keyhash.Label{{Name: "cred", Value: b.CredentialsRef}, {Name: "db", Value: b.Database},
		{Name: "id", Value: b.ID.String()}, {Name: "kind", Value: b.Kind}, {Name: "org", Value: uuid.UUID(b.OrgID).String()},
		{Name: "scope_org", Value: b.ScopeOrgID}, {Name: "seq", Value: strconv.FormatInt(b.ScopeSeq, 10)},
		{Name: "slug", Value: b.Slug}, {Name: "url", Value: b.DatasourceURL}})
}

// longestTicks is L, the condition's longest window in ticks.
func longestTicks(c alertcore.Condition) int64 {
	var l int64
	for _, w := range c.Windows {
		l = max(l, w.LongTicks)
	}
	return l
}

// seriesCap is Se = min(S, ⌊1e6 ÷ L⌋).
func (b *burnState) seriesCap(l int64) int64 {
	return max(1, min(b.maxSeries, maxBurnSamples/max(l, 1)))
}

// burnReserve is the closed-form reservation of a read of k ticks (#684 §3.3): Se series of labels
// and decode, n = min(Se × k, 1e6) samples at 48 B, for an incremental read the rings of the
// Se − h series it may add, and the decode buffers.
func burnReserve(se, k, h, l int64, incremental bool) int64 {
	r := se*burnSeriesBytes + min(se*k, maxBurnSamples)*burnSampleBytes + burnDecodeBytes
	if incremental {
		r += max(se-h, 0) * (l*8 + burnSeriesBytes)
	}
	return r
}

// burnScoreReserve is the scratch of scoring n series over L ticks: per tick the window copy, the
// scores and the two prefix sums (32 B), and per series its answer (64 B).
func burnScoreReserve(l, n int64) int64 { return l*burnScoreTick + n*burnAnswerSeries }

// burnBody is the body cap of a read of n samples over Se series: it bounds decoding, not memory
// (the body streams).
func burnBody(n, se int64) int64 { return n*burnWireSample + se*burnWireSeries + burnWireSlack }

// reservation is the bytes a read reserved; its label, decode and ring allocations draw from it.
type reservation struct {
	total, drawn int64
	moved        int64 // of total, what installs moved into buffers' charges (under burnState.mu)
	b            *burnState
}

// draw takes n bytes; past the reservation it counts an overdraft and fails.
func (r *reservation) draw(n int64) bool {
	if r.drawn+n > r.total {
		r.b.overdrafts.Add(1)
		return false
	}
	r.drawn += n
	return true
}

// readMode is what a tick reads (§4.2).
type readMode uint8

const (
	readNone        readMode = iota // the tick's rerun: answer from the buffer
	readCold                        // the whole window, installed as a new buffer
	readIncremental                 // the last ticks, written into the rings
	readCatchUp                     // the whole window of an earlier tick, not installed
)

// evalBurn is one tick of an SLO burn rule (§4.2): the buffer's read for the tick, under a slot and
// a reservation, its install, and the score at `at` of every series with a finite value there.
func (s *Source) evalBurn(ctx context.Context, rc *core.RequestCtx, r *eval.Rule, p Planned, at time.Time) ([]eval.Series, error) {
	b := &s.burn
	c := r.Core.Cond
	step := r.Interval.Milliseconds()
	l := longestTicks(c)
	if step <= 0 || l < 2 {
		return nil, &PlanError{Ref: p.Ref, Key: "rule.condition.windows.required", Message: "the rule has no burn windows"}
	}
	lb := max(2, (burnLateness.Milliseconds()+step-1)/step)
	t := at.UnixMilli()
	key := burnKey{binding: r.Tenant.ID, tenant: bindingHash(r.Tenant), scope: rc.Scope.Fingerprint(), version: r.Version,
		query: p.Query, stepMs: step}
	if key.scope == "none" {
		// The scope grants nothing: nothing cached answers, and the tick fails as any rule's does.
		s.dropBurn(r.ID)
		return nil, pulsusdb.NewError(pulsusdb.KindScopeDenied)
	}
	now := time.Now()
	se := b.seriesCap(l)
	// A first look at the buffer sizes the reservation and picks the slot; nothing is held while
	// the slot is awaited. After the slot and the reservation the buffer is looked up again,
	// revalidated by its key and epoch, and pinned for the answer: a change since the first look
	// that needs more than was reserved, or a larger slot, starts over (twice at most).
	var (
		mode readMode
		from int64
		buf  *burnBuf
		res  *reservation
	)
	for attempt := 0; ; attempt++ {
		look := b.peek(r.ID, key, t, l, lb, step, now)
		reserve := look.need(se, l, step, t)
		slot, slotName := b.small, "small"
		if reserve > smallReserve {
			slot, slotName = b.large, "large"
		}
		select {
		case slot <- struct{}{}:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		got, err := b.reserve(r.ID, reserve, slotName)
		if err != nil {
			<-slot
			b.m.refused.WithLabelValues("budget").Inc()
			return nil, err
		}
		held := b.pin(r.ID, key, t, l, lb, step, now)
		need := held.need(se, l, step, t)
		if held.mode == look.mode && held.epoch == look.epoch && need <= got.total &&
			(need <= smallReserve || slotName == "large") {
			mode, from, buf, res = held.mode, held.from, held.buf, got
			defer func() { <-slot }()
			break
		}
		b.finish(got, held.buf)
		<-slot
		if attempt == 2 {
			b.m.refused.WithLabelValues("budget").Inc()
			return nil, ErrBurnBudget
		}
	}
	// buf is the buffer the answer reads, pinned until finish (a cold read pins the one it installs).
	defer func() { b.finish(res, buf) }()
	k := (t-from)/step + 1
	answer := func(held *burnBuf, read []rangeSeries, readFrom int64) []eval.Series {
		out := answerBurn(held, read, readFrom, t, l, step, c)
		b.scored(r.ID, res)
		return out
	}
	if mode == readNone {
		return answer(buf, nil, 0), nil
	}
	lim := burnLimits{series: se, samples: min(se*k, maxBurnSamples)}
	read, err := s.readBurn(ctx, rc, p, from, t, step, burnBody(lim.samples, se), lim, res)
	if err == nil && mode == readCold {
		var nb *burnBuf
		if nb, err = newBurnBuf(key, l, step, from, t, read); err == nil {
			if b.installCold(r.ID, nb, now, res) {
				buf = nb
			}
			return answer(nb, nil, 0), nil
		}
	}
	if err == nil && mode == readIncremental {
		var installed bool
		if installed, err = b.installIncremental(r.ID, buf, from, t, read, res, se); err == nil {
			if installed {
				return answer(buf, nil, 0), nil
			}
			// An older tick finishing after a newer one installed: it answers from what is left.
			return answer(buf, read, from), nil
		}
	}
	if err != nil {
		if errors.Is(err, ErrBurnTooLarge) {
			b.m.refused.WithLabelValues("rule_cap").Inc()
			s.dropBurn(r.ID)
		}
		return nil, err
	}
	// A catch-up tick: the whole window, read for this answer only.
	return answer(nil, read, from), nil
}

// burnLook is a tick's read (§4.2) as the buffer stood: its mode, its first tick, the buffer it
// reads (pinned when pin returned it) and the series it holds.
type burnLook struct {
	mode  readMode
	from  int64
	buf   *burnBuf
	h     int64
	epoch uint64 // the buffer's install epoch, 0 for none
}

// need is the reservation of a look: a read's decoding, rings and scoring, or a rerun's scoring.
func (lk burnLook) need(se, l, step, t int64) int64 {
	if lk.mode == readNone {
		return burnScoreReserve(l, lk.h)
	}
	k := (t-lk.from)/step + 1
	return burnReserve(se, k, lk.h, l, lk.mode == readIncremental) + burnScoreReserve(l, se)
}

// peek is the tick's read as the buffer stands, holding nothing.
func (b *burnState) peek(id uuid.UUID, key burnKey, t, l, lb, step int64, now time.Time) burnLook {
	b.mu.Lock()
	defer b.mu.Unlock()
	lk := b.lookLocked(id, key, t, l, lb, step, now)
	lk.buf = nil
	return lk
}

// pin is the tick's read with the buffer it reads pinned (unpinned by finish).
func (b *burnState) pin(id uuid.UUID, key burnKey, t, l, lb, step int64, now time.Time) burnLook {
	b.mu.Lock()
	defer b.mu.Unlock()
	lk := b.lookLocked(id, key, t, l, lb, step, now)
	if lk.mode == readNone || lk.mode == readIncremental {
		lk.buf.pins++
	} else {
		lk.buf = nil
	}
	return lk
}

// lookLocked is §4.2's table: a rerun reads nothing; a tick before the buffer's end reads its whole
// window, uninstalled; a buffer of another key is dropped and read cold, as is a reconcile point
// passed or a gap longer than the window; else the ticks from Lb before the end.
func (b *burnState) lookLocked(id uuid.UUID, key burnKey, t, l, lb, step int64, now time.Time) burnLook {
	b.sweep(now)
	cold := burnLook{mode: readCold, from: t - (l-1)*step}
	buf := b.bufs[id]
	if buf != nil && buf.key != key {
		b.dropLocked(id)
		buf = nil
	}
	if buf == nil {
		return cold
	}
	buf.used = now
	buf.rw.RLock()
	end, start, h := buf.end, buf.start, int64(len(buf.series))
	buf.rw.RUnlock()
	cold.h, cold.epoch = h, buf.epoch
	switch {
	case end == t:
		return burnLook{mode: readNone, from: t, buf: buf, h: h, epoch: buf.epoch}
	case t < end:
		cold.mode = readCatchUp
		return cold
	case reconcilePoint(id, t) > buf.reconciled, end < t-l*step, (t-end)%step != 0:
		return cold
	}
	return burnLook{mode: readIncremental, from: max(start, end-(lb-1)*step), buf: buf, h: h, epoch: buf.epoch}
}

// reserve takes n bytes of the budget for a read, first evicting other rules' buffers, least
// recently used first, when it does not fit; still short, it is ErrBurnBudget.
func (b *burnState) reserve(id uuid.UUID, n int64, slot string) (*reservation, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.used+n > b.budget {
		ids := make([]uuid.UUID, 0, len(b.bufs))
		for oid, ob := range b.bufs {
			if oid != id && ob.pins == 0 {
				ids = append(ids, oid)
			}
		}
		slices.SortFunc(ids, func(x, y uuid.UUID) int { return b.bufs[x].used.Compare(b.bufs[y].used) })
		for _, oid := range ids {
			if b.used+n <= b.budget {
				break
			}
			b.dropLocked(oid)
			b.m.evicted.Inc()
		}
	}
	if b.used+n > b.budget {
		return nil, ErrBurnBudget
	}
	b.used += n
	b.peak = max(b.peak, b.used)
	b.lastReserve, b.lastSlot = n, slot
	b.m.bytes.Set(float64(b.used))
	return &reservation{total: n, b: b}, nil
}

// scored is called once an answer is made, its reservation still counted (the test hook).
func (b *burnState) scored(id uuid.UUID, res *reservation) {
	b.mu.Lock()
	hook := b.scoreHook
	b.mu.Unlock()
	if hook != nil {
		hook(id, res.total)
	}
}

// finish ends a read's reservation once its answer is made and its decoded data is no longer
// used: what is left of it (the bytes an install moved to a buffer's charge are not) is released,
// and pinned is unpinned. A buffer dropped while pinned releases its charge at its last unpin.
func (b *burnState) finish(res *reservation, pinned *burnBuf) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.used -= res.total - res.moved
	if pinned != nil {
		pinned.pins--
		if pinned.pins == 0 && pinned.dropped {
			b.used -= pinned.charged
			pinned.charged = 0
			b.orphans--
		}
	}
	b.m.bytes.Set(float64(b.used))
}

// dropBurn drops rule id's buffer.
func (s *Source) dropBurn(id uuid.UUID) {
	s.burn.mu.Lock()
	s.burn.dropLocked(id)
	s.burn.mu.Unlock()
}

func (b *burnState) dropLocked(id uuid.UUID) {
	old, ok := b.bufs[id]
	if !ok {
		return
	}
	delete(b.bufs, id)
	if old.pins > 0 {
		// An answer still reads it: it stays counted until the last unpin (finish).
		old.dropped = true
		b.orphans++
		return
	}
	b.used -= old.charged
	old.charged = 0
	b.m.bytes.Set(float64(b.used))
}

// sweep drops the buffers unused for burnIdle, at most once a minute.
func (b *burnState) sweep(now time.Time) {
	if now.Sub(b.lastSweep) < burnSweepEvery {
		return
	}
	b.lastSweep = now
	for id, buf := range b.bufs {
		if buf.pins == 0 && now.Sub(buf.used) > burnIdle {
			b.dropLocked(id)
		}
	}
}

// heldBytes is the accounted size of a buffer of n series of L slots.
func heldBytes(n, l int64) int64 { return n * (burnSeriesBytes + 8*l) }

// slot is the ring index of tick t.
func (bb *burnBuf) slot(t int64) int64 {
	i := (t / bb.step) % bb.l
	if i < 0 {
		i += bb.l
	}
	return i
}

func newRing(l int64) []float64 {
	r := make([]float64, l)
	for i := range r {
		r[i] = nan
	}
	return r
}

// newBurnBuf builds a buffer from a cold read of [from, t]; its rings are the grid part of the
// read's reservation.
func newBurnBuf(key burnKey, l, step, from, t int64, read []rangeSeries) (*burnBuf, error) {
	nb := &burnBuf{key: key, l: l, step: step, start: from, end: t, series: make(map[uint64]*burnSeries, len(read)), reconciled: t}
	for _, rs := range read {
		if _, dup := nb.series[rs.key]; dup {
			return nil, ErrDuplicateSeries
		}
		bs := &burnSeries{labels: rs.labels, ring: newRing(l), last: -1}
		nb.write(bs, rs.values, from)
		nb.series[rs.key] = bs
	}
	nb.prune(t)
	nb.bytes = heldBytes(int64(len(nb.series)), l)
	return nb, nil
}

// write sets series bs's slots of the ticks from `from` to the read's values.
func (bb *burnBuf) write(bs *burnSeries, values []float64, from int64) {
	for i, v := range values {
		tk := from + int64(i)*bb.step
		bs.ring[bb.slot(tk)] = v
		if finiteValue(v) && tk > bs.last {
			bs.last = tk
		}
	}
}

// prune drops the series with no finite value left in the window ending at t.
func (bb *burnBuf) prune(t int64) {
	oldest := t - (bb.l-1)*bb.step
	for k, bs := range bb.series {
		if bs.last < oldest {
			delete(bb.series, k)
		}
	}
}

// installCold makes nb rule id's buffer unless one of another key, or a newer one, was installed
// meanwhile. Its held bytes move from the read's reservation to its own charge, and it is pinned
// for the read's answer (finish unpins it).
func (b *burnState) installCold(id uuid.UUID, nb *burnBuf, now time.Time, res *reservation) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if cur, ok := b.bufs[id]; ok {
		cur.rw.RLock()
		newer := cur.end >= nb.end
		cur.rw.RUnlock()
		if cur.key != nb.key || newer {
			return false
		}
		b.dropLocked(id)
	}
	nb.used = now
	b.epochs++
	nb.epoch = b.epochs
	nb.charged, nb.pins = nb.bytes, 1
	res.moved += nb.bytes
	b.bufs[id] = nb
	return true
}

// installIncremental writes a read of [from, t] into buf's rings when buf is still rule id's
// buffer and ends before t: the re-read ticks are overwritten (NaN where the read has no point),
// new series get rings drawn from the reservation, which still counts them (finish moves them to
// the buffer). Past Se series it is ErrBurnTooLarge.
func (b *burnState) installIncremental(id uuid.UUID, buf *burnBuf, from, t int64, read []rangeSeries, res *reservation,
	se int64) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.bufs[id] != buf {
		return false, nil
	}
	buf.rw.Lock()
	defer buf.rw.Unlock()
	if buf.end >= t {
		return false, nil
	}
	added := map[uint64]*burnSeries{}
	for _, rs := range read {
		if _, ok := buf.series[rs.key]; ok {
			continue
		}
		if _, dup := added[rs.key]; dup {
			return false, ErrDuplicateSeries
		}
		if !res.draw(buf.l*8 + burnSeriesBytes) {
			return false, ErrBurnTooLarge
		}
		added[rs.key] = &burnSeries{labels: rs.labels, ring: newRing(buf.l), last: -1}
	}
	if int64(len(buf.series)+len(added)) > se {
		return false, ErrBurnTooLarge
	}
	for _, bs := range buf.series {
		for tk := from; tk <= t; tk += buf.step {
			bs.ring[buf.slot(tk)] = nan
		}
	}
	for k, bs := range added {
		buf.series[k] = bs
	}
	for _, rs := range read {
		buf.write(buf.series[rs.key], rs.values, from)
	}
	buf.end, buf.start = t, max(buf.start, t-(buf.l-1)*buf.step)
	buf.prune(t)
	buf.bytes = heldBytes(int64(len(buf.series)), buf.l)
	// The new rings move from the reservation to the buffer's charge (a shrink moves back).
	res.moved += buf.bytes - buf.charged
	buf.charged = buf.bytes
	return true, nil
}

// answerBurn is the answer at t (T16 §4.1): each series with a finite value at t, scored over the
// L ticks ending at t. Ticks in [from, t] come from read when it is set, the others from buf's
// slots that still hold them (no data otherwise). Sorted by labels.
func answerBurn(buf *burnBuf, read []rangeSeries, from, t, l, step int64, c alertcore.Condition) []eval.Series {
	vs := make([]float64, l)
	out := make([]float64, l)
	first := t - (l-1)*step
	var ss []eval.Series
	if buf != nil {
		buf.rw.RLock()
		defer buf.rw.RUnlock()
	}
	held := func(bs *burnSeries, tk int64) float64 {
		if bs == nil || tk < buf.start || tk > buf.end || tk <= buf.end-l*step {
			return nan
		}
		return bs.ring[buf.slot(tk)]
	}
	score := func(labels []keyhash.Label, bs *burnSeries, values []float64) {
		for i := range vs {
			if tk := first + int64(i)*step; values != nil && tk >= from {
				vs[i] = values[(tk-from)/step]
			} else {
				vs[i] = held(bs, tk)
			}
		}
		if !finiteValue(vs[l-1]) {
			return
		}
		alertcore.BurnScores(vs, c, out)
		ss = append(ss, eval.Series{Labels: labels, Value: out[l-1]})
	}
	switch {
	case read != nil:
		for _, rs := range read {
			var bs *burnSeries
			if buf != nil {
				bs = buf.series[rs.key]
			}
			score(rs.labels, bs, rs.values)
		}
	case buf != nil:
		for _, bs := range buf.series {
			score(bs.labels, bs, nil)
		}
	}
	slices.SortFunc(ss, func(a, b eval.Series) int { return compareLabels(a.Labels, b.Labels) })
	return ss
}
