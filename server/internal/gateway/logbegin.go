package gateway

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"math"
	"net/http"
	"slices"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
)

// The begin route (T07-042): POST /api/dash/v1/query/logql/begin, a query for the lines of everything. LogQL wants a label with a value, so this
// looks for the label whose streams have the most data, by sizes that PulsusDB knows without reading a line. Where the source refuses so many streams
// at once, the values that are to blame are found by halving (placeSearch) and left out. What the query leaves out is measured after it was answered.

const (
	beginWithin     = 10 * time.Second // for a query, and again for what it leaves out
	beginReadWithin = 4 * time.Second
	beginReads      = 25 // for both
	beginMeasured   = 5  // labels
	beginNamed      = 50 // labels whose sizes one read tells
	beginParts      = 10 // in which the size of what is left out is read
	beginLeftOut    = 5  // values

	beginAge      = 6 * time.Hour
	beginFresh    = time.Hour        // then it is looked at again, beside the answer
	beginLive     = 5 * time.Minute  // a time range that ended no longer ago is one of now
	beginAgain    = 10 * time.Minute // after a look that couldn't see all
	beginPause    = time.Minute      // after one that found nothing, or for a person who wants a new one
	begunOfTenant = 4 << 20
	begunOfAll    = 16 << 20
)

type beginRequest struct {
	From      *int64               `json:"from"`
	To        *int64               `json:"to"`
	Filters   []labelfilter.Filter `json:"filters"`
	TimeoutMs *int64               `json:"timeout_ms"`
	Retry     bool                 `json:"retry"`
}

// rawQuery is what readBody checks for UTF-8 first; there is no query here.
func (*beginRequest) rawQuery() *string { return nil }

// beginLabel is a label that a query of everything could ask for.
type beginLabel struct {
	name         string
	values, uses int64
}

// measured are the bytes of the streams that have a label, and of those of them that have each other label too.
type measured struct {
	beginLabel
	of map[string]int64
}

func (m measured) total() int64 { return m.of[m.name] }

// begun is what was chosen for a time. Neither it nor a begunRest is changed once kept.
type begun struct {
	label   string // "": none, for a reason
	big     []string
	reason  api.LogqlBeginResponseReason
	further bool // the search for what is too large goes on with the next request
	reads   int
	at      time.Time
	labels  []beginLabel
	by      []measured // what it was compared with, over the time of
	of      stretch
}

// begunRest is what was chosen leaves out, in the time that it was chosen for.
type begunRest struct {
	without []api.LogLeftOut
	at      time.Time
}

// beginAsk is one request. Its reads go the way of the lists (listRead), so what is late or refused rests.
type beginAsk struct {
	*promAsk
	a     *analysisRoutes
	fs    []labelfilter.Filter
	known string  // the key of what is known of the time that is asked about
	rules string  // the key of what the redactor takes out
	of    stretch // that is measured
	reads *atomic.Int64
}

// lastPart is the time that is measured for s: its last day, or the last 6 hours or hour when it is shorter, on a grid.
func (s stretch) lastPart(now int64) stretch {
	to := s.to
	if s.from < now {
		to = min(to, now)
	}
	long := 24 * time.Hour
	for _, d := range []time.Duration{6 * time.Hour, time.Hour} {
		if s.to-s.from <= d.Milliseconds() {
			long = d
		}
	}
	return stretch{max(0, to-long.Milliseconds()), to}.onGrid()
}

// when is the time that s is about, for which one answer serves everybody: for a range that ends now all others of today that do, and are about as long;
// for one of the past only the same. What was found for one time says nothing of another.
func (s stretch) when(now int64) string {
	of := s.lastPart(now)
	if now-s.to >= beginLive.Milliseconds() || s.from >= now {
		return of.key()
	}
	return "now " + strconv.FormatInt((of.to-1)/dayMs, 10) + " " + strconv.FormatInt((of.to-of.from)/(5*time.Hour).Milliseconds(), 10)
}

func (a *analysisRoutes) serveBegin(w http.ResponseWriter, r *http.Request) {
	var req beginRequest
	tenant, e := tenantParam(r)
	if e == nil {
		e = readBody(w, r, &req)
	}
	if e == nil {
		e = firstError(required("from", req.From != nil), required("to", req.To != nil))
	}
	var s stretch
	if e == nil {
		s = stretch{*req.From, *req.To}
		e = s.check("from", "to", math.MaxInt64)
	}
	wait := a.beginIn
	if e == nil && req.TimeoutMs != nil {
		var d time.Duration
		d, e = timeoutOf(req.TimeoutMs)
		wait = min(wait, d)
	}
	if e == nil {
		if pe := logplan.CheckFilters(req.Filters); pe != nil {
			e = logPlanError(pe)
		} else if v := pulsusdb.CheckReserved("filters", logplan.Streams(req.Filters)); v != nil {
			e = a.q.failure(r.Context(), v)
		}
	}
	if e != nil {
		writeReqError(w, e)
		return
	}
	rc, ok := a.prepared(w, r, tenant, func(e *reqError) { writeReqError(w, e) })
	if !ok {
		return
	}
	rules, err := a.q.d.PulsusDB.RedactionKey(r.Context(), rc) // the values that are left out are kept as it leaves them
	if err != nil {
		a.refuse(w, r, err)
		return
	}
	filters, _ := json.Marshal(append([]labelfilter.Filter{}, req.Filters...)) // strings only
	now := a.q.now().UnixMilli()
	b := &beginAsk{a: a, fs: req.Filters, rules: rules, known: key(rc, "begin", rules, string(filters), s.when(now)), of: s.lastPart(now), reads: &atomic.Int64{}}
	b.promAsk = a.prom.asking(rc, nil, b.of)
	b.paced, b.retry = true, req.Retry
	// The run ends by itself when the time is up, a moment before who waits for it does.
	ctx, cancel := context.WithTimeout(r.Context(), wait+a.beginIn/10)
	defer cancel()
	alone := context.WithoutCancel(r.Context())
	c, fresh := b.chosen()
	kept := c != nil && (fresh || !b.retry)
	if kept && !fresh && a.prom.mayRenew(b.known, a.q.now()) {
		go func() { _, _ = a.runWithin(alone, a.beginIn, b.known, b.choose) }()
	}
	if !kept {
		v, err := a.runWithin(ctx, a.beginIn, b.known, b.choose)
		switch {
		case err == nil:
			c = v.(*begun)
		case r.Context().Err() == nil && c != nil && c.label != "": // a retry in vain
		case r.Context().Err() == nil && ctx.Err() != nil: // who asked didn't want to wait for it
			c = &begun{reason: api.BeginSlow, further: true, at: a.q.now()}
		default:
			a.refuse(w, r, err)
			return
		}
	}
	out := b.answer(alone, c)
	a.done(r, "logql_begin", rc, "found", out.Text != nil, "without", len(out.Without), "covers", string(out.Covers), "pending", out.Pending, "kept", kept, "reads", b.reads.Load())
	answerJSON(w, out)
}

// answer is the wire form of a choice, with what it leaves out. What isn't known of that is read beside the answer.
func (b *beginAsk) answer(ctx context.Context, c *begun) api.LogqlBeginResponse {
	d, whole := b.restOf(c)
	if !whole {
		of := *b
		of.of, of.reads = c.of, &atomic.Int64{}
		go func() {
			_, _ = b.a.runWithin(ctx, b.a.beginIn, b.restKey(c), func(ctx context.Context) (any, error) { return nil, of.measureRest(ctx, c) })
		}()
	}
	out := api.LogqlBeginResponse{Without: d.without, Covers: coversOf(c.label, c.by), Pending: c.further && c.label == "" || !whole, AsOf: d.at.UnixMilli()}
	out.Measured.From, out.Measured.To = c.of.from, c.of.to
	if c.label == "" {
		out.Reason = &c.reason
		return out
	}
	text := b.text(c, nil)
	out.Text, out.Label = &text, &c.label
	return out
}

func (b *beginAsk) text(c *begun, fs []labelfilter.Filter) string {
	return logplan.Streams(fs, logplan.Has(c.label), logplan.NotIn(c.label, c.big...))
}

func (b *beginAsk) restKey(c *begun) string {
	return b.known + "\x00rest\x00" + strconv.FormatInt(c.at.UnixNano(), 10)
}

// restOf is what is known of what a choice leaves out; false: its shares weren't looked for yet.
func (b *beginAsk) restOf(c *begun) (*begunRest, bool) {
	d := &begunRest{without: make([]api.LogLeftOut, len(c.big)), at: c.at}
	if len(c.big) == 0 {
		return d, true
	}
	if v, _, ok := b.a.begun.get(b.restKey(c), 0); ok {
		return v.(*begunRest), true
	}
	for i, v := range c.big {
		d.without[i].Value = v
	}
	return d, false
}

func (b *beginAsk) keep(key string, v any, size int, lasts time.Duration) {
	b.a.begun.putAt(b.rc.Tenant.Binding.ID, key, found{v: v, size: size}, b.a.q.now(), lasts)
}

// chosen is the choice that is kept; nil: none. Not fresh: it is to be made anew, as it is old, or as a person wants that, once a minute for everybody.
func (b *beginAsk) chosen() (c *begun, fresh bool) {
	v, at, ok := b.a.begun.get(b.known, 0)
	if !ok {
		return nil, false
	}
	age := b.a.q.now().Sub(at)
	return v.(*begun), age < beginFresh && (!b.retry || age < beginPause)
}

// stays reports whether the kept choice is better than one of a look that found nothing, or didn't see all: unless the source refuses it by now.
func (b *beginAsk) stays(ctx context.Context, c *begun, refused []beginLabel) bool {
	if c == nil || c.label == "" {
		return false
	}
	if !slices.ContainsFunc(refused, func(x beginLabel) bool { return x.name == c.label }) {
		return true
	}
	if len(c.big) == 0 {
		return false
	}
	_, err := b.sizes(ctx, c.label, logplan.Has(c.label), logplan.NotIn(c.label, c.big...))
	return !tooManyStreams(err)
}

var errBeginReads = errors.New("enough was read")

// once makes one read, or gives what it gave in the last five minutes.
func (b *beginAsk) once(ctx context.Context, key string, f func(context.Context) (found, error)) (any, error) {
	age := promListAge
	if b.retry {
		age = beginPause
	}
	v, _, err := b.listRead(ctx, &b.p.kept, key, age, listWay{}, func(ctx context.Context) (found, error) {
		if b.reads.Add(1) > beginReads {
			return found{}, errBeginReads
		}
		rctx, cancel := context.WithTimeout(ctx, b.a.beginRead)
		defer cancel()
		x, err := f(rctx)
		return x, tooLateOr(ctx, err)
	})
	return v, err
}

// sizes are the bytes of the streams of a selector, by the values of a label, or for "" by the labels that it names.
func (b *beginAsk) sizes(ctx context.Context, by string, ws ...logplan.Where) (*pulsusdb.LogSizes, error) {
	sel := logplan.Streams(b.fs, ws...)
	v, err := b.once(ctx, key(b.rc, "log sizes", b.rules, b.of.key(), by, sel), func(ctx context.Context) (found, error) {
		x, err := b.a.q.d.PulsusDB.LogSizes(ctx, b.rc, pulsusdb.LogSizesQuery{Selector: sel, By: by, StartMs: b.of.from, EndMs: b.of.to})
		if err != nil {
			return found{}, err
		}
		size := 0
		for v := range x.Of {
			size += len(v) + 3*keptPerText
		}
		return found{v: x, size: size}, nil
	})
	if err != nil {
		return nil, err
	}
	return v.(*pulsusdb.LogSizes), nil
}

func (b *beginAsk) match() pulsusdb.LogMatchQuery {
	q := pulsusdb.LogMatchQuery{StartNs: b.of.from * 1e6, EndNs: b.of.to * 1e6, Limit: maxPlaces}
	if len(b.fs) > 0 {
		q.Query = logplan.Streams(b.fs)
	}
	return q
}

// values are those of a label that can be asked for by name.
func (b *beginAsk) values(ctx context.Context, label string) (names []string, all bool, err error) {
	q := b.match()
	v, err := b.once(ctx, key(b.rc, "log values", b.rules, b.of.key(), label, q.Query), func(ctx context.Context) (found, error) {
		x, err := b.a.q.d.PulsusDB.LogLabelValues(ctx, b.rc, label, q)
		if err != nil {
			return found{}, err
		}
		size := 0
		for _, v := range x.Values {
			size += len(v) + keptPerText
		}
		return found{v: x, size: size}, nil
	})
	if err != nil {
		return nil, false, err
	}
	x := v.(*pulsusdb.ValuesResult)
	names = slices.DeleteFunc(slices.Clone(x.Values), func(n string) bool { return n == "" || !countable(label, n) })
	slices.Sort(names)
	return slices.Compact(names), !x.Completeness.Truncated && len(names) == len(x.Values), nil
}

// labels are those that a query could ask for, in the order in which they are tried: first what shared boards ask for, then the fewest values. Nothing of
// the boards is in an answer but this order.
func (b *beginAsk) labels(ctx context.Context) ([]beginLabel, error) {
	q := b.match()
	v, err := b.once(ctx, key(b.rc, "log label numbers", b.rules, b.of.key(), q.Query), func(ctx context.Context) (found, error) {
		x, err := b.a.q.d.PulsusDB.LogLabelNumbers(ctx, b.rc, q)
		return found{v: x, size: 64 * len(x)}, err
	})
	if err != nil {
		return nil, err
	}
	uses := b.boardLabels(ctx)
	var out, large []beginLabel
	for _, l := range v.([]pulsusdb.LogLabelNumber) {
		x := beginLabel{l.Label, l.Values, uses[l.Label]}
		switch {
		case !logplan.ValidLabel(l.Label) || l.Values < 1:
		case l.Values > maxPlaces:
			large = append(large, x)
		default:
			out = append(out, x)
		}
	}
	first := func(x, y beginLabel) int {
		return cmp.Or(cmp.Compare(y.uses, x.uses), cmp.Compare(x.values, y.values), cmp.Compare(x.name, y.name))
	}
	if out == nil { // better than no query
		out = large
	}
	if slices.SortFunc(out, first); len(out) > beginNamed { // a label with one value can go best
		slices.SortStableFunc(out, func(x, y beginLabel) int {
			return cmp.Or(cmp.Compare(y.uses, x.uses), cmp.Compare(min(y.values, 2), min(x.values, 2)))
		})
		out = out[:beginNamed]
		slices.SortFunc(out, first)
	}
	return out, nil
}

// boardLabels are the labels in the LogQL queries of shared boards, with how many have them.
func (b *beginAsk) boardLabels(ctx context.Context) map[string]int64 {
	read := b.a.q.d.BoardLogQueries
	if read == nil {
		return nil
	}
	v, _, err := b.listRead(ctx, &b.p.kept, key(b.rc, "log uses"), promListAge, listWay{outside: true, spare: true}, func(ctx context.Context) (found, error) {
		qs, err := read(ctx, b.rc.Tenant.Org)
		out := map[string]int64{}
		for _, q := range qs {
			for _, n := range logplan.LabelsUsed(q.Text) {
				out[n] += q.Uses
			}
		}
		return found{v: out, size: 4 * keptPerText * len(out)}, err
	})
	if err != nil {
		return nil
	}
	return v.(map[string]int64)
}

// beginLook is how the labels were measured: those whose sizes are known, those with too many streams, and the error that ended it.
type beginLook struct {
	sizes   []measured
	refused []beginLabel
	err     error
}

// measure reads the sizes of a few labels, one after the other. Each read tells how much of the data that has one label has each of the others,
// too: so after the first it goes on in turn with the label that has least of what was seen, which shows other data, and with the one that has most of it.
func (b *beginAsk) measure(ctx context.Context, labels []beginLabel) (out beginLook) {
	left, seen, late := slices.Clone(labels), map[string]int64{}, 0
	for n := 0; n < beginMeasured && len(left) > 0; n++ {
		next := left[0]
		if len(out.sizes) > 0 {
			next = slices.MinFunc(left, func(x, y beginLabel) int {
				if len(out.sizes)%2 == 1 {
					return cmp.Compare(seen[x.name], seen[y.name]) // of equals the first
				}
				return cmp.Or(cmp.Compare(seen[y.name], seen[x.name]), cmp.Compare(y.uses, x.uses), cmp.Compare(y.values, x.values))
			})
		}
		left = slices.DeleteFunc(left, func(x beginLabel) bool { return x == next })
		ws := []logplan.Where{logplan.Has(next.name)}
		for _, l := range labels {
			if l != next {
				ws = append(ws, logplan.Named(l.name))
			}
		}
		x, err := b.sizes(ctx, "", ws...)
		switch k := kindOf(err); {
		case err == nil:
			out.sizes = append(out.sizes, measured{next, x.Of})
			for name, bytes := range x.Of {
				seen[name] += bytes
			}
		case tooManyStreams(err):
			out.refused = append(out.refused, next)
		case k == pulsusdb.KindTooBroad:
		default:
			out.err = err
			if late++; len(out.sizes) > 0 || late == 2 || k != pulsusdb.KindTimeout { // a slow source gets few reads
				return out
			}
		}
	}
	return out
}

// choose finds the label with the most data, and what of it is too large. It gives what it has when the time is up.
func (b *beginAsk) choose(ctx context.Context) (any, error) {
	b.a.flights.stay(b.known) // who asked may not want to wait, and the next one goes on with it
	before, fresh := b.chosen()
	if fresh { // by a run that ended just now
		return before, nil
	}
	var refused []beginLabel
	c, lasts := &begun{at: b.a.q.now(), of: b.of}, beginAge
	done := func() (any, error) {
		if c.reads = int(b.reads.Load()); ctx.Err() != nil && errors.Is(ctx.Err(), context.Canceled) {
			return nil, ctx.Err()
		}
		if lasts < beginAge && b.stays(ctx, before, refused) {
			return before, nil
		}
		b.keep(b.known, c, (len(c.labels)*(1+len(c.by))+16)*4*keptPerText+maxPlaceBytes*len(c.big), lasts)
		return c, nil
	}
	fail := func(err error) (any, error) {
		switch kindOf(err) {
		case pulsusdb.KindTimeout:
			c.reason = api.BeginSlow
		case pulsusdb.KindTooBroad:
			c.reason = api.BeginRefused
		default:
			return nil, err
		}
		lasts = beginPause
		return done()
	}
	labels, err := b.labels(ctx)
	if err != nil {
		return fail(err)
	}
	if len(labels) == 0 {
		c.reason, lasts = api.BeginNoLabels, beginPause
		return done()
	}
	l := b.measure(ctx, labels)
	c.labels, c.by, refused, err = labels, l.sizes, l.refused, l.err
	most := func(x, y measured) int {
		return cmp.Or(cmp.Compare(x.total(), y.total()), cmp.Compare(x.uses, y.uses), cmp.Compare(x.values, y.values))
	}
	best := measured{}
	if len(l.sizes) > 0 {
		best = slices.MaxFunc(l.sizes, most)
	}
	// Of those with too many streams the one with the most values loses least without the large ones.
	slices.SortFunc(l.refused, func(x, y beginLabel) int { return cmp.Or(cmp.Compare(y.uses, x.uses), cmp.Compare(y.values, x.values)) })
	for _, x := range l.refused {
		if err != nil {
			break
		}
		var size int64
		var big []string
		if big, size, err = b.search(ctx, x); errors.Is(err, errTooLarge) {
			err = nil
			continue
		}
		if err == nil {
			if size >= best.total() {
				best, c.big = measured{x, map[string]int64{x.name: size}}, big
			}
			break
		}
	}
	c.label, c.further = best.name, errors.Is(err, errBeginReads)
	switch {
	case c.label != "" && err == nil && best.total() > 0:
	case c.label != "":
		lasts = beginAgain
	case c.further:
		c.reason, lasts = api.BeginRefused, 0 // the next request goes on
	case err != nil:
		return fail(err)
	default:
		c.reason, lasts = api.BeginRefused, beginAgain
	}
	return done()
}

// errTooLarge: a label has no query that the source takes, or only one that leaves out too much.
var errTooLarge = errors.New("too many streams")

// beginSearch is what the refusals for one label have taught: the values to leave out are its big ones. bytes are those of the values that were read.
type beginSearch struct {
	placeSearch
	bytes map[string]int64
}

// search finds the values of a label without which the others can be read together, and the size of those others. Values that are refused alone come
// first. If there are none, as so many streams are only too many together, the values with the most data go. It goes on where the last one stopped.
func (b *beginAsk) search(ctx context.Context, label beginLabel) (big []string, size int64, err error) {
	if label.values > maxPlaces {
		return nil, 0, errTooLarge
	}
	names, _, err := b.values(ctx, label.name)
	if err != nil {
		return nil, 0, err
	}
	k, s, now := b.known+"\x00search\x00"+label.name, beginSearch{bytes: map[string]int64{}}, b.a.q.now()
	if v, _, ok := b.a.begun.get(k, 0); ok {
		s = *v.(*beginSearch)
		s.big, s.hot, s.bytes = maps.Clone(s.big), slices.Clone(s.hot), maps.Clone(s.bytes)
		maps.DeleteFunc(s.big, func(_ string, at time.Time) bool { return now.Sub(at) >= placesKnownFor })
	}
	if s.big == nil {
		s.big = map[string]time.Time{}
	}
	defer func() { b.keep(k, &s, maxPlaceBytes*len(s.big)+(len(s.hot)+3*len(s.bytes)+16)*keptPerText, beginAge) }()
	whole := true // ask for all at once next
	for parts := 0; ; {
		big = slices.Sorted(maps.Keys(s.big))
		left := slices.DeleteFunc(slices.Clone(names), s.isBig)
		if len(big) > beginLeftOut || len(left) == 0 || 2*len(big) > len(names) { // that isn't everything any more
			return nil, 0, errTooLarge
		}
		hunting := slices.ContainsFunc(s.hot, func(n string) bool { return slices.Contains(left, n) })
		if whole && !hunting {
			x, err := b.sizes(ctx, label.name, logplan.Has(label.name), logplan.NotIn(label.name, big...))
			if err == nil {
				return big, x.Total, nil
			} else if !tooManyStreams(err) {
				return nil, 0, err
			}
			if whole = false; s.most == 0 {
				s.refused(left, now)
				whole = len(left) == 1
				continue
			}
		}
		unread := slices.DeleteFunc(slices.Clone(left), func(n string) bool { _, ok := s.bytes[n]; return ok })
		if len(unread) == 0 && !hunting {
			s.big[slices.MaxFunc(left, func(x, y string) int { return cmp.Compare(s.bytes[x], s.bytes[y]) })] = now
			whole = true
			continue
		}
		if parts++; parts > placeReads {
			return nil, 0, errBeginReads
		}
		if hunting {
			unread = left
		}
		group := s.next(unread, now)
		group = group[:logplan.FitPlaces(group)]
		switch x, err := b.sizes(ctx, label.name, logplan.In(label.name, group...)); {
		case err == nil:
			s.counted(group, now)
			for _, n := range group {
				s.bytes[n] = x.Of[n]
			}
		case tooManyStreams(err):
			s.refused(group, now)
			whole = len(group) == 1
		default:
			return nil, 0, err
		}
	}
}

// coversOf tells whether some of the data that has another label lacks this one. That none does is never said: a stream may have none of them.
func coversOf(label string, by []measured) api.LogqlBeginResponseCovers {
	if slices.ContainsFunc(by, func(m measured) bool { return m.of[label] < m.total() }) {
		return api.CoversSome
	}
	return api.CoversUnknown
}

// measureRest reads the shares of what a choice leaves out.
func (b *beginAsk) measureRest(ctx context.Context, c *begun) error {
	d, whole := b.restOf(c)
	if whole {
		return nil
	}
	if b.a.q.now().Sub(c.at) < beginAgain { // one look with that for the choice
		b.reads.Store(int64(c.reads))
	}
	rest, err := b.sizes(ctx, c.label, logplan.Has(c.label), logplan.NotIn(c.label, c.big...))
	if tooManyStreams(err) { // by now the source refuses the query itself
		if now, _ := b.chosen(); now == c {
			b.keep(b.known, c, 0, 0) // so the next request looks for another
		}
		return nil
	}
	if err == nil {
		err = b.shares(ctx, c, d, rest.Total)
	}
	if ctx.Err() != nil && errors.Is(ctx.Err(), context.Canceled) {
		return ctx.Err()
	}
	lasts := beginAge
	if err != nil && kindOf(err) != pulsusdb.KindTooBroad {
		lasts = beginAgain
	}
	d.at = b.a.q.now()
	b.keep(b.restKey(c), d, 1024+len(d.without)*maxPlaceBytes, lasts)
	return nil
}

// shares reads the size of what is left out, in parts by the values of another label, since as a whole it is refused. Without one of the parts there is no number.
func (b *beginAsk) shares(ctx context.Context, c *begun, d *begunRest, rest int64) error {
	part, later := beginLabel{}, false
	for _, l := range c.labels {
		if l.name == c.label || l.values <= part.values || l.values > beginParts {
			continue
		}
		if l.values > beginReads-b.reads.Load()-2 {
			later = true
			continue
		}
		part = l
	}
	if part.name == "" {
		if later { // enough was read in this look
			return errBeginReads
		}
		return nil
	}
	names, all, err := b.values(ctx, part.name)
	if err != nil || !all {
		return err
	}
	of, total := map[string]int64{}, rest
	for _, n := range append(names, "") {
		x, err := b.sizes(ctx, c.label, logplan.In(c.label, c.big...), logplan.In(part.name, n))
		if later && tooManyStreams(err) { // smaller parts may do
			return errBeginReads
		}
		if err != nil {
			return err
		}
		total += x.Total
		for v, bytes := range x.Of {
			of[v] += bytes
		}
	}
	for i, v := range c.big {
		if share := float64(of[v]) / float64(max(total, 1)); total > 0 {
			d.without[i].Share = &share
		}
	}
	slices.SortStableFunc(d.without, func(x, y api.LogLeftOut) int { return cmp.Compare(of[y.Value], of[x.Value]) })
	return nil
}
