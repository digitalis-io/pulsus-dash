package gateway

import (
	"cmp"
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// The reads of the PromQL page (T07-036 to T07-038): GET prom/start, POST prom/{lists,label-heads,values,facets,joins,previews}.
// Every one of them goes one way (promAsk.once): the permission and the scope, an answer that is kept, the run of identical reads, a place of
// the quarter that these routes have of the tenant's, the database. So a page may ask as often as it likes: people who
// look at the same thing cost one read, and all of them together never more than that quarter.

const (
	promListAge     = 5 * time.Minute
	promStartFresh  = 10 * time.Minute // then it is read anew, and the old answer is given meanwhile
	promStartOldest = time.Hour        // then who asks waits
	promPartialAge  = 15 * time.Second // of what the source gave only a part of, or a start that something is missing from
	promRetry       = time.Minute      // from one renewal to the next, when it failed

	// Of the kept answers, in bytes and in number.
	keptOfTenant = 16 << 20
	keptOfAll    = 64 << 20
	keptMost     = 4096 // of a tenant
	keptOverhead = 200  // of each, beside its key and value
	keptPerText  = 16   // of a string beside its bytes

	// Of the small charts, which are many and short-lived, so that they push out nothing else.
	previewsOfTenant = 4 << 20
	previewsOfAll    = 16 << 20
	previewsMost     = 2048

	lookTime = 2 * time.Second // of a processor, to try the patterns of a request on the values that are in memory
)

type promReads struct {
	a        *analysisRoutes
	kept     keptReads
	tables   keptReads // of the series of metrics (T07-037)
	previews keptReads // T07-038

	look   time.Duration
	looked atomic.Int64 // bytes of kept lists that searches went through
	tried  atomic.Int64 // values of tables that matchers were tried on

	mu      sync.Mutex
	renewed map[string]time.Time // when a renewal was last begun

	lists listRules
}

func newPromReads(a *analysisRoutes) *promReads {
	return &promReads{a: a, renewed: map[string]time.Time{}, look: lookTime, lists: newListRules(a.q.now),
		kept:     keptReads{now: a.q.now, one: keptOfTenant, all: keptOfAll, most: keptMost},
		tables:   keptReads{now: a.q.now, one: keptOfTenant, all: keptOfAll, most: keptMost},
		previews: keptReads{now: a.q.now, one: previewsOfTenant, all: previewsOfAll, most: previewsMost}}
}

// promSelect is what the bodies share: which series, and when.
type promSelect struct {
	Matchers []promplan.Matcher   `json:"matchers"`
	Filters  []labelfilter.Filter `json:"filters"`
	From     *int64               `json:"from"`
	To       *int64               `json:"to"`
}

// grid is the step of onGrid.
func (s stretch) grid() time.Duration {
	step := 5 * time.Minute
	switch d := time.Duration(s.to-s.from) * time.Millisecond; {
	case d > 24*time.Hour:
		step = time.Hour
	case d > 6*time.Hour:
		step = 30 * time.Minute
	}
	return step
}

// onGrid puts both ends on a grid, so that people who come seconds apart ask for the same.
func (s stretch) onGrid() stretch {
	ms := s.grid().Milliseconds()
	return stretch{s.from / ms * ms, (s.to + ms - 1) / ms * ms}
}

// promAsk is one request, checked. Its reads take at most half of the quarter at once.
type promAsk struct {
	p   *promReads
	rc  *core.RequestCtx
	t   *turns
	m   *promplan.Matchers
	s   stretch
	pre string // of all its keys
	// A request of the lists reads by further rules (listkeep.go). retry: a person asked to try again.
	paced, retry bool
}

func (p *promReads) asking(rc *core.RequestCtx, m *promplan.Matchers, s stretch) *promAsk {
	return &promAsk{p: p, rc: rc, t: p.a.turns(rc), m: m, s: s, pre: key(rc, "prom", s.key())}
}

// read is what the POST routes do first: the body, its checks (check has the route's own), and the tenant. False: the
// refusal is written, and nothing was read.
func (p *promReads) read(w http.ResponseWriter, r *http.Request, dst any, sel *promSelect, check func() *reqError) (*promAsk, bool) {
	refuse := func(e *reqError) { writeReqError(w, e) }
	tenant, e := tenantParam(r)
	if e == nil {
		e = readBody(w, r, dst)
	}
	if e == nil {
		e = firstError(required("from", sel.From != nil), required("to", sel.To != nil))
	}
	if e == nil {
		e = firstError(rangeIf(*sel.From < 0, "/from", "from must be at least 0"), toBeyond(*sel.To), rangeIf(*sel.From >= *sel.To, "/to", "to must be after from"))
	}
	var m *promplan.Matchers
	if e == nil {
		var pe *promplan.PlanError
		if m, pe = promplan.ReadMatchers(sel.Matchers, sel.Filters); pe != nil {
			e = planError(pe)
		} else if e = check(); e == nil {
			e = p.reserved(r, "matchers", m.Selector(nameLabel))
		}
	}
	if e != nil {
		refuse(e)
		return nil, false
	}
	rc, ok := p.a.prepared(w, r, tenant, refuse)
	if !ok {
		return nil, false
	}
	return p.asking(rc, m, stretch{*sel.From, *sel.To}.onGrid()), true
}

func (p *promReads) reserved(r *http.Request, field, text string) *reqError {
	if v := pulsusdb.CheckReserved(field, text); v != nil {
		return p.a.q.failure(r.Context(), v)
	}
	return nil
}

// within is the time that a request has.
func (p *promReads) within(r *http.Request) (context.Context, context.CancelFunc) {
	return context.WithTimeout(r.Context(), p.a.within)
}

// timed is a value and when it was read.
type timed struct {
	v  any
	at time.Time
}

// found is what a read gives. brief: the source said that it isn't whole, so it is kept for a moment only.
type found struct {
	v     any
	size  int // bytes
	brief bool
}

// partlyRead reports whether an answer of n entries lacks others for another reason than that limit were asked for: that
// one comes with a word of its own.
func partlyRead(c pulsusdb.Completeness, n, limit int) bool {
	if c.Truncated && n >= limit {
		return len(c.Warnings) > 1
	}
	return c.Truncated || len(c.Warnings) > 0
}

// once answers what is kept under key, if it isn't older than age, or reads it once for all who ask for it now, and
// keeps it. inPlace is false for what isn't the database's work.
func (q *promAsk) once(ctx context.Context, key string, age time.Duration, inPlace bool, f func(context.Context) (found, error)) (any, time.Time, error) {
	return q.onceIn(ctx, &q.p.kept, key, age, inPlace, f)
}

// onceIn is once with the answers of k.
func (q *promAsk) onceIn(ctx context.Context, k *keptReads, key string, age time.Duration, inPlace bool, f func(context.Context) (found, error)) (any, time.Time, error) {
	if q.paced {
		return q.listRead(ctx, k, key, age, listWay{outside: !inPlace, spare: k == &q.p.kept}, f)
	}
	if v, at, ok := k.get(key, age); ok {
		return v, at, nil
	}
	r, err := q.p.a.run(ctx, key, func(ctx context.Context) (any, error) {
		if v, at, ok := k.get(key, age); ok { // by a run that ended just now
			return timed{v, at}, nil
		}
		out, x := timed{}, found{}
		read := func() (err error) {
			out.at = k.now()
			x, err = f(ctx)
			return err
		}
		var err error
		if inPlace {
			err = q.t.read(ctx, read)
		} else {
			err = read()
		}
		if err != nil {
			return nil, tooLateOr(ctx, err)
		}
		out.v = x.v
		k.put(q.rc.Tenant.Binding.ID, key, x)
		return out, nil
	})
	if err != nil {
		return nil, time.Time{}, tooLateOr(ctx, err)
	}
	return r.(timed).v, r.(timed).at, nil
}

// each runs f for 0 to n-1, in that order, as many at once as a request may read, until one says to stop.
func (q *promAsk) each(ctx context.Context, n int, f func(ctx context.Context, i int) (stop bool)) {
	var mu sync.Mutex
	next := 0
	take := func() int {
		mu.Lock()
		defer mu.Unlock()
		next++
		return next - 1
	}
	var g errgroup.Group
	for range min(n, cap(q.t.ch)) {
		g.Go(func() error {
			return q.p.a.caught(ctx, func() error {
				for i := take(); i < n && ctx.Err() == nil; i = take() {
					if f(ctx, i) {
						mu.Lock()
						next = n
						mu.Unlock()
					}
				}
				return nil
			})
		})
	}
	_ = g.Wait() // what a panic left undone counts as not read
}

// ends reports whether after err the next read would fail too, or shouldn't be tried: a source that is busy or away.
// Otherwise it was about this one read, such as one that is too broad.
func ends(err error) bool {
	switch kindOf(err) {
	case pulsusdb.KindTimeout, pulsusdb.KindTooBroad, pulsusdb.KindQueryInvalid, pulsusdb.KindProtocol, pulsusdb.KindVirtual:
		return false
	}
	return true
}

// oldest is the time of an answer: that of the part read first.
type oldest struct{ at time.Time }

func (o *oldest) add(at time.Time) {
	if o.at.IsZero() || !at.IsZero() && at.Before(o.at) {
		o.at = at
	}
}

func (o *oldest) ms(now time.Time) int64 { return cmp.Or(o.at, now).UnixMilli() }

func partly(truncated bool, warnings ...string) api.Completeness {
	return api.Completeness{Truncated: truncated || len(warnings) > 0, Warnings: append([]string{}, warnings...), Infos: []string{}}
}

// keptReads are the answers kept: names, values and numbers of metrics. They are bounded in number and bytes, for each
// tenant binding by itself, whose own oldest goes; and when all have too many, the oldest of the one with most.
type keptReads struct {
	now            func() time.Time
	one, all, most int
	oldest         time.Duration // then it goes; 0: an hour
	mu             sync.Mutex
	m              map[string]*keptRead
	of             map[uuid.UUID]*keptOf
	bytes          int
}

type keptRead struct {
	timed
	key   string
	size  int
	brief bool
	came  time.Time
	lasts time.Duration // it is as good as new for so long, where that is longer than whoever asks for it thinks
}

// keptOf are those of a binding, the oldest first.
type keptOf struct {
	reads []*keptRead
	bytes int
}

func (k *keptReads) get(key string, age time.Duration) (any, time.Time, bool) {
	k.mu.Lock()
	defer k.mu.Unlock()
	r := k.m[key]
	if r == nil || k.now().Sub(r.at) >= max(age, r.lasts) || r.brief && k.now().Sub(r.came) >= promPartialAge {
		return nil, time.Time{}, false
	}
	return r.v, r.at, true
}

func (k *keptReads) has(key string, age time.Duration) bool {
	_, _, ok := k.get(key, age)
	return ok
}

// isBrief reports whether what is under key is only a part.
func (k *keptReads) isBrief(key string) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.m[key] != nil && k.m[key].brief
}

func (k *keptReads) put(binding uuid.UUID, key string, x found) { k.putAt(binding, key, x, k.now(), 0) }

// putAt keeps what was read at a time before now, and says for how long it is as good as new.
func (k *keptReads) putAt(binding uuid.UUID, key string, x found, at time.Time, lasts time.Duration) {
	size := x.size + 2*len(key) + keptOverhead
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.m == nil {
		k.m, k.of = map[string]*keptRead{}, map[uuid.UUID]*keptOf{}
	}
	if old := k.m[key]; old != nil { // of the same binding, which is in the key
		k.drop(binding, slices.Index(k.of[binding].reads, old))
	}
	if size > k.one {
		return
	}
	o := k.of[binding]
	if o == nil {
		o = &keptOf{}
		k.of[binding] = o
	}
	r := &keptRead{timed{x.v, at}, strings.Clone(key), size, x.brief, k.now(), lasts}
	k.m[r.key] = r
	o.reads = append(o.reads, r)
	o.bytes += size
	k.bytes += size
	for o.bytes > k.one || len(o.reads) > k.most || k.now().Sub(o.reads[0].at) >= cmp.Or(k.oldest, promStartOldest) {
		k.drop(binding, 0)
	}
	for k.bytes > k.all {
		most := binding
		for id, x := range k.of {
			if x.bytes > k.of[most].bytes {
				most = id
			}
		}
		k.drop(most, 0)
	}
}

func (k *keptReads) drop(binding uuid.UUID, i int) {
	o := k.of[binding]
	r := o.reads[i]
	delete(k.m, r.key)
	o.bytes -= r.size
	k.bytes -= r.size
	if o.reads = slices.Delete(o.reads, i, i+1); len(o.reads) == 0 {
		delete(k.of, binding)
	}
}

func (k *keptReads) bytesOf(binding uuid.UUID) int {
	k.mu.Lock()
	defer k.mu.Unlock()
	if o := k.of[binding]; o != nil {
		return o.bytes
	}
	return 0
}
