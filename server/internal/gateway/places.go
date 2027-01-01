package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
)

// The places route (T07-035): POST /api/dash/v1/query/logql/places. It counts the lines and errors of every value of a
// label, for the start of the log page. One query does that, unless a value has more streams than the database takes:
// which ones do is found out (placeSearch) and remembered, here and for everybody, so that it costs refusals only once.

const (
	maxPlaces         = 1000 // names
	maxPlaceBytes     = 256  // of a name; longer ones aren't counted
	placeReads        = 10   // of counts, in one run, refused or not: enough to find one of 100 names and count the rest
	placeTimeout      = 10 * time.Second
	maxPlacesRange    = 24 * time.Hour
	placesAge         = time.Minute
	placesKept        = 64 // tenants, labels and filters of which something is known
	placesAnswersKept = 4  // time ranges of each
)

type placesRequest struct {
	Label   *string              `json:"label"`
	From    *int64               `json:"from"`
	To      *int64               `json:"to"`
	Filters []labelfilter.Filter `json:"filters"`
}

// rawQuery is what readBody checks for UTF-8 first; there is no query here.
func (*placesRequest) rawQuery() *string { return nil }

type placeCount struct{ lines, errors int64 }

// placesAnswer is one count, whole or as far as it got. It isn't changed once kept.
type placesAnswer struct {
	stretch
	at     time.Time
	names  []string // sorted
	more   bool
	counts map[string]placeCount
	big    map[string]bool
	done   bool  // all others are counted
	err    error // of a heavy read, which isn't made again as long as this is kept; without names it is all there is
}

func (a *placesAnswer) failed() bool { return a.err != nil && a.names == nil }

// about is how far off a count may be and still answer a stretch: a minute, but a quarter of a short stretch.
func (s stretch) about() int64 { return max(1, min(placesAge.Milliseconds(), (s.to-s.from)/4)) }

func (s stretch) near(o stretch) bool {
	d := s.about()
	return max(s.from-o.from, o.from-s.from) < d && max(s.to-o.to, o.to-s.to) < d
}

// placesMemory is what is known, by key: of one tenant's binding and data scope, one label and one set of filters. Names
// and numbers only.
type placesMemory struct {
	now func() time.Time
	mu  sync.Mutex
	m   map[string]*placesKnown
}

// placesKnown is guarded by the memory's mutex. A run goes on with it even if the memory has let go of it.
type placesKnown struct {
	used    time.Time
	search  placeSearch
	answers []*placesAnswer
}

// lately is the answer kept for a stretch, whole or not; nil without one.
func (m *placesMemory) lately(key string, s stretch) *placesAnswer {
	m.mu.Lock()
	defer m.mu.Unlock()
	k := m.m[key]
	if k == nil {
		return nil
	}
	k.used = m.now()
	for _, a := range k.answers {
		if a.near(s) && k.used.Sub(a.at) < placesAge {
			return a
		}
	}
	return nil
}

func (m *placesMemory) of(key string) *placesKnown {
	m.mu.Lock()
	defer m.mu.Unlock()
	if k := m.m[key]; k != nil {
		return k
	}
	if m.m == nil {
		m.m = map[string]*placesKnown{}
	}
	if len(m.m) >= placesKept {
		oldest := ""
		for x, k := range m.m {
			if oldest == "" || k.used.Before(m.m[oldest].used) {
				oldest = x
			}
		}
		delete(m.m, oldest)
	}
	k := &placesKnown{used: m.now()}
	m.m[key] = k
	return k
}

// keep puts an answer in place of the one it goes on from, and of those that are too old. When a run for almost the same time
// has got further meanwhile, its answer stays. It returns the one kept.
func (m *placesMemory) keep(k *placesKnown, a *placesAnswer) *placesAnswer {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	for _, o := range k.answers {
		if a.near(o.stretch) && now.Sub(o.at) < placesAge && (o.done && !a.done || a.failed() && !o.failed()) {
			return o
		}
	}
	k.answers = slices.DeleteFunc(k.answers, func(o *placesAnswer) bool { return a.near(o.stretch) || now.Sub(o.at) >= placesAge })
	k.answers = append(k.answers, a)
	if n := len(k.answers) - placesAnswersKept; n > 0 {
		k.answers = slices.Delete(k.answers, 0, n)
	}
	return a
}

// learn runs f with the search of k.
func learn[T any](m *placesMemory, k *placesKnown, f func(s *placeSearch, now time.Time) T) T {
	m.mu.Lock()
	defer m.mu.Unlock()
	return f(&k.search, m.now())
}

func (a *analysisRoutes) servePlaces(w http.ResponseWriter, r *http.Request) {
	var req placesRequest
	tenant, e := tenantParam(r)
	if e == nil {
		e = readBody(w, r, &req)
	}
	if e == nil {
		e = firstError(required("label", req.Label != nil), required("from", req.From != nil), required("to", req.To != nil))
	}
	var s stretch
	if e == nil {
		s = stretch{*req.From, *req.To}
		e = s.check("from", "to", maxPlacesRange)
	}
	if e == nil && !logplan.ValidLabel(*req.Label) {
		e = fieldError("/label", "field.pattern", "label must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$")
	}
	if e == nil {
		if pe := logplan.CheckFilters(req.Filters); pe != nil {
			e = logPlanError(pe)
		} else if v := pulsusdb.CheckReserved("query", logplan.CountPlaces(*req.Label, []string{"-"}, req.Filters, 1000)); v != nil {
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
	filters, _ := json.Marshal(append([]labelfilter.Filter{}, req.Filters...)) // strings only
	k := key(rc, "places", *req.Label, string(filters))
	x := a.known.lately(k, s)
	kept := x != nil && (x.done || x.err != nil)
	if !kept {
		// Those who load the page at about the same time are one run too.
		d := s.about()
		at := strings.Join([]string{k, strconv.FormatInt(d, 10), strconv.FormatInt(s.from/d, 10), strconv.FormatInt(s.to/d, 10)}, "\x00")
		v, err := a.run(r.Context(), at, func(ctx context.Context) (any, error) {
			return a.placesOf(ctx, rc, k, *req.Label, req.Filters, s)
		})
		if err != nil {
			a.refuse(w, r, err)
			return
		}
		x = v.(*placesAnswer)
	}
	if x.failed() {
		a.refuse(w, r, x.err)
		return
	}
	out := api.LogqlPlacesResponse{From: x.from, To: x.to, AsOf: x.at.UnixMilli(), Places: make([]api.LogPlace, len(x.names)), More: x.more,
		Complete: x.done && !x.more}
	for i, n := range x.names {
		p := api.LogPlace{Name: n, State: api.NotCounted}
		if c, ok := x.counts[n]; ok {
			p.State, p.Lines, p.Errors = api.Counted, &c.lines, &c.errors
		} else if x.big[n] {
			p.State = api.TooBig
		}
		out.Places[i] = p
	}
	a.done(r, "logql_places", rc, "places", len(x.names), "counted", len(x.counts), "too_big", len(x.big), "kept", kept, "complete", out.Complete)
	answerJSON(w, out)
}

// placesOf counts, going on from what is known: the names too big, and the counts of the run before when that one ended
// before it had them all. It ends when all are counted, after placeReads, or when a read fails; what is counted by then
// is the answer. A count that took too long or too much is an answer as well when there is no other, so that it is kept.
func (a *analysisRoutes) placesOf(ctx context.Context, rc *core.RequestCtx, key, label string, filters []labelfilter.Filter, s stretch) (*placesAnswer, error) {
	t, known := a.turns(rc), a.known.of(key)
	out := &placesAnswer{stretch: s, at: a.q.now(), counts: map[string]placeCount{}}
	if before := a.known.lately(key, s); before != nil {
		if before.done || before.err != nil { // by a run that ended just now
			return before, nil
		}
		*out = *before
		out.counts = maps.Clone(before.counts)
	} else if err := a.placeNames(ctx, t, rc, label, out); err != nil {
		return nil, tooLateOr(ctx, err)
	}
	// next is the read to make; none when all is done.
	next := func(search *placeSearch, now time.Time) []string {
		out.big = map[string]bool{}
		var left []string
		for _, n := range out.names {
			if _, ok := out.counts[n]; ok {
				continue
			}
			if search.isBig(n) {
				out.big[n] = true
			} else {
				left = append(left, n)
			}
		}
		if out.done = len(left) == 0; !out.done {
			return search.next(left, now)
		}
		if n := search.stale(out.names, now); n != "" {
			return []string{n}
		}
		return nil
	}
	learned := false
	for reads := 0; ; reads++ {
		group := learn(&a.known, known, next)
		if len(group) == 0 || reads == placeReads {
			break
		}
		counts, err := a.countPlaces(ctx, t, rc, label, group, filters, out.stretch)
		many := tooManyStreams(err)
		if err != nil && !many {
			err = tooLateOr(ctx, err)
			if errors.Is(ctx.Err(), context.Canceled) {
				return nil, err
			}
			heavy := kindOf(err) == pulsusdb.KindTimeout || kindOf(err) == pulsusdb.KindTooBroad
			switch {
			case learned || len(out.counts) > 0:
				if heavy {
					out.err = err
				}
			case heavy:
				out = &placesAnswer{stretch: s, at: a.q.now(), err: err}
			default:
				return nil, err
			}
			break
		}
		learned = true
		if !many {
			for _, n := range group {
				out.counts[n] = counts[n]
			}
		}
		learn(&a.known, known, func(search *placeSearch, now time.Time) any {
			if many {
				search.refused(group, now)
			} else {
				search.counted(group, now)
			}
			return nil
		})
	}
	return a.known.keep(known, out), nil
}

// countable reports whether a name can be asked for. The client refuses a query with a reserved one, whatever else is in it.
func countable(label, n string) bool {
	return len(n) <= maxPlaceBytes && utf8.ValidString(n) && pulsusdb.CheckReserved("query", logplan.CountPlaces(label, []string{n}, nil, 1000)) == nil
}

func (a *analysisRoutes) placeNames(ctx context.Context, t *turns, rc *core.RequestCtx, label string, out *placesAnswer) error {
	return t.read(ctx, func() error {
		v, err := a.q.d.PulsusDB.LogLabelValues(ctx, rc, label, pulsusdb.LogMatchQuery{StartNs: out.from * 1e6, EndNs: out.to * 1e6, Limit: maxPlaces})
		if err != nil {
			return err
		}
		out.more = v.Completeness.Truncated
		for _, n := range v.Values {
			switch {
			case n == "": // it would ask for the streams without the label
			case countable(label, n):
				out.names = append(out.names, n)
			default:
				out.more = true
			}
		}
		slices.Sort(out.names)
		out.names = slices.Compact(out.names)
		return nil
	})
}

// countPlaces is one read. Levels are those of the log volume, so that a place has as many errors here as after opening it.
func (a *analysisRoutes) countPlaces(ctx context.Context, t *turns, rc *core.RequestCtx, label string, names []string, filters []labelfilter.Filter, s stretch) (map[string]placeCount, error) {
	out := map[string]placeCount{}
	err := t.read(ctx, func() error {
		cctx, cancel := context.WithTimeout(ctx, placeTimeout)
		defer cancel()
		rs, err := a.q.d.PulsusDB.LogQuery(cctx, rc, pulsusdb.LogInstantQuery{Query: logplan.CountPlaces(label, names, filters, s.to-s.from), At: time.UnixMilli(s.to)})
		if err != nil {
			return err
		}
		defer func() { _ = rs.Close() }()
		for {
			x, err := rs.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return err
			}
			if len(x.Values) == 0 || !x.Present[0] || x.Values[0] < 0 || x.Values[0] >= 1<<52 {
				continue
			}
			name := ""
			for _, l := range x.Labels {
				if l.Name == label {
					name = l.Value
				}
			}
			c, n := out[name], int64(x.Values[0])
			c.lines += n
			if lv := pulsusdb.LevelOf(x.Labels); lv == pulsusdb.LevelError || lv == pulsusdb.LevelCritical {
				c.errors += n
			}
			out[name] = c
		}
		if rs.Completeness().Truncated {
			return errPlacesCut
		}
		return nil
	})
	return out, err
}

// errPlacesCut is an answer that the database cut: fewer names at once help, as with too many streams.
var errPlacesCut = errors.New("the answer was cut")

func tooManyStreams(err error) bool {
	var pe *pulsusdb.Error
	return errors.Is(err, errPlacesCut) || errors.As(err, &pe) && pe.Kind == pulsusdb.KindTooBroad && strings.Contains(pe.Message, "streams")
}

// tooLateOr is err, or a timeout when time ran out.
func tooLateOr(ctx context.Context, err error) error {
	var p *paused // it says when to ask again
	if !errors.As(err, &p) && tooLate(ctx, err) {
		return pulsusdb.NewError(pulsusdb.KindTimeout)
	}
	return err
}
