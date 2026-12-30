package gateway

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

const placesPath = "/api/dash/v1/query/logql/places?tenant=demo"

func placesBody(from, to int64, extra string) string {
	return fmt.Sprintf(`{"label":"app","from":%d,"to":%d%s}`, from, to, extra)
}

// placeSource is a database of places. A read of over 100 streams together is refused, as is one of too many series.
type placeSource struct {
	streams   map[string]int // of each place; one of 0 is a name without lines
	fails     int            // status of every count
	why       string         // of it
	failAfter int            // counts, from which on every one fails for its memory; 0: never
	counts    int
	slow      time.Duration // of every count
	cutOver   int           // names whose answer is cut
	hold      chan struct{}
	extra     string // series beside those of the names
	refusals  int
	mu        sync.Mutex
}

func placeName(i int) string { return fmt.Sprintf("svc-%03d", i) }

// placesWith has n places of a stream each, but those at big.
func placesWith(n int, big ...int) *placeSource {
	s := &placeSource{streams: map[string]int{}}
	for i := range n {
		s.streams[placeName(i)] = 1
		if n > 100 { // all together stay under the limit
			s.streams[placeName(i)] = i % 5 / 4
		}
	}
	for _, i := range big {
		s.streams[placeName(i)] = 1000
	}
	return s
}

var placesQuery = regexp.MustCompile(`^sum by \((?:app|job), level, detected_level\) \(count_over_time\(\{(?:app|job)=~("(?:[^"\\]|\\.)*")(?:,env="p")?\} \[[0-9]+[a-z]+\]\)\)$`)

func (s *placeSource) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if strings.HasSuffix(r.URL.Path, "/values") {
		names := []string{""}
		for n := range s.streams {
			names = append(names, n)
		}
		b, _ := json.Marshal(names)
		_, _ = fmt.Fprintf(w, `{"status":"success","data":%s}`, b)
		return
	}
	time.Sleep(s.slow)
	if s.hold != nil {
		select {
		case <-s.hold:
		case <-r.Context().Done():
			return
		}
	}
	refuse := func(code int, why string) {
		s.mu.Lock()
		s.refusals++
		s.mu.Unlock()
		w.WriteHeader(code)
		_, _ = fmt.Fprintf(w, `{"status":"error","errorType":"x","error":%q}`, why) // #nosec G705 -- JSON, for a test
	}
	s.mu.Lock()
	s.counts++
	late := s.failAfter > 0 && s.counts > s.failAfter
	s.mu.Unlock()
	if late {
		refuse(422, "the query needs too much memory")
		return
	}
	if s.fails != 0 {
		refuse(s.fails, cmp.Or(s.why, `private words about {app="a"}`))
		return
	}
	m := placesQuery.FindStringSubmatch(r.Form.Get("query"))
	if m == nil {
		refuse(400, "not the query: "+r.Form.Get("query"))
		return
	}
	text, err := strconv.Unquote(m[1])
	if err != nil {
		refuse(400, err.Error())
		return
	}
	re, total, asked := regexp.MustCompile("^(?:"+text+")$"), 0, 0
	var out []string
	for n, k := range s.streams {
		if !re.MatchString(n) {
			continue
		}
		asked++
		if total += k; k == 0 {
			continue
		}
		name, _ := json.Marshal(n)
		out = append(out, fmt.Sprintf(`{"metric":{"app":%s,"detected_level":"info"},"value":[1,"7"]},{"metric":{"app":%s,"detected_level":"ERR"},"value":[1,"3"]}`, name, name))
	}
	if total > 100 {
		refuse(422, "the query resolved 100001 streams, over the limit")
		return
	}
	if s.extra != "" {
		out = append(out, s.extra)
	}
	cut := ""
	if s.cutOver > 0 && asked > s.cutOver {
		cut = `,"warnings":["results truncated"],"truncated":true`
	}
	_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"vector","result":[%s]}%s}`, strings.Join(out, ","), cut)
}

type placesVisit struct {
	t   *testing.T
	a   *analysisRoutes
	u   *logUpstream
	src *placeSource
	now time.Time
}

func visitPlaces(t *testing.T, src *placeSource) *placesVisit {
	t.Helper()
	v := &placesVisit{t: t, u: newLogUpstream(t, src.serve), src: src, now: time.UnixMilli(toMs)}
	v.a = analysisServer(v.u.URL, pulsusdb.Options{})
	v.a.q.d.Now = func() time.Time { return v.now }
	return v
}

// load is a visit of the page now, over the last hour: the answer, the counts that were read and those refused.
func (v *placesVisit) load() (out api.LogqlPlacesResponse, counts, refused int) {
	v.t.Helper()
	v.u.reset()
	v.src.refusals = 0
	to := v.now.UnixMilli()
	out = getJSON[api.LogqlPlacesResponse](v.t, v.a.ask(context.Background(), v.a.servePlaces, placesPath, placesBody(to-3_600_000, to, "")))
	for _, r := range v.u.requests() {
		if r.Path == "/api/logs/v1/query" {
			counts++
		}
	}
	return out, counts, v.src.refusals
}

func placesIn(out api.LogqlPlacesResponse, s api.LogPlaceState) (names []string) {
	for _, p := range out.Places {
		if p.State == s {
			names = append(names, p.Name)
		}
	}
	return names
}

// unit:log-places (T07-035).
func TestLogPlaces(t *testing.T) {
	src := &placeSource{streams: map[string]int{"a": 1, "b.c": 1, `d"\|e`: 1, "$x": 1, "none": 0, "noisy": 1000}, extra: `{"metric":{"level":"error"},"value":[1,"9"]}`}
	v := visitPlaces(t, src)
	out, counts, _ := v.load()
	if counts > placeReads || !out.Complete || out.More || out.To != toMs || out.From != fromMs || out.AsOf != toMs {
		t.Errorf("%d reads, %+v", counts, out)
	}
	if len(out.Places) != 6 {
		t.Fatalf("%+v", out.Places)
	}
	for _, p := range out.Places {
		want := `{"lines":10,"errors":3}`
		switch p.Name {
		case "none":
			want = `{"lines":0,"errors":0}`
		case "noisy":
			if p.State != api.TooBig || p.Lines != nil || p.Errors != nil {
				t.Errorf("%+v", p)
			}
			continue
		}
		if p.State != api.Counted || p.Lines == nil || p.Errors == nil || fmt.Sprintf(`{"lines":%d,"errors":%d}`, *p.Lines, *p.Errors) != want {
			t.Errorf("%s: %+v", p.Name, p)
		}
	}
	for _, r := range v.u.requests() {
		if q := r.Form.Get("query"); r.Path == "/api/logs/v1/query" && (strings.Contains(q, `"|`) || strings.Contains(q, `||`) || strings.HasSuffix(strings.Split(q, `"} [`)[0], "|")) {
			t.Errorf("the empty name is asked for: %s", q)
		}
	}
	// The label filters are in every read, and are another question.
	v.u.reset()
	rec := v.a.ask(context.Background(), v.a.servePlaces, placesPath, placesBody(fromMs, toMs, `,"filters":[{"name":"env","value":"p"}]`))
	getJSON[api.LogqlPlacesResponse](t, rec)
	if reqs := v.u.requests(); len(reqs) < 2 || !strings.Contains(reqs[1].Form.Get("query"), `,env="p"} [1h]`) {
		t.Errorf("%+v", reqs)
	}
}

// The levels are the volume's: `level` counts where `detected_level` says nothing that is known.
func TestPlacesCountLevelsAsTheVolume(t *testing.T) {
	src := &placeSource{streams: map[string]int{"a": 0}}
	var series []string
	for _, l := range []string{`"detected_level":"unknown","level":"error"`, `"level":"FATAL"`, `"detected_level":"info","level":"error"`, `"detected_level":"warn"`, `"level":"odd"`} {
		series = append(series, `{"metric":{"app":"a",`+l+`},"value":[1,"1"]}`)
	}
	src.extra = strings.Join(series, ",")
	out, _, _ := visitPlaces(t, src).load()
	if p := out.Places[0]; *p.Lines != 5 || *p.Errors != 2 {
		t.Errorf("%d lines, %d errors", *p.Lines, *p.Errors)
	}
}

// However many places are too big, a visit makes few reads, each goes on from the one before, and in the end one read does.
func TestPlacesSettle(t *testing.T) {
	for _, c := range []struct {
		n   int
		big []int
	}{
		{61, nil}, {61, []int{10}}, {61, []int{60}}, {64, []int{42}}, {100, []int{77}}, {61, []int{10, 50}}, {61, []int{10, 11}}, {61, []int{0, 30, 60}}, {61, []int{20, 21, 22}},
		{200, nil}, {200, []int{0}}, {200, []int{199}}, {200, []int{70, 150}}, {200, []int{99, 100}}, {200, []int{5, 6, 7}}, {200, []int{1, 100, 198}},
	} {
		t.Run(fmt.Sprint(c.n, c.big), func(t *testing.T) {
			v := visitPlaces(t, placesWith(c.n, c.big...))
			log2, known := 8, 0
			most := 1 + len(c.big)*(log2+2) // reads in all
			total, visits := 0, 0
			for {
				out, reads, _ := v.load()
				visits++
				total += reads
				if reads > placeReads {
					t.Fatalf("visit %d: %d reads", visits, reads)
				}
				if got := len(placesIn(out, api.TooBig)); got < known {
					t.Errorf("visit %d has forgotten a place that is too big", visits)
				} else {
					known = got
				}
				if out.Complete != (len(placesIn(out, api.NotCounted)) == 0) {
					t.Errorf("visit %d: complete %v", visits, out.Complete)
				}
				if out.Complete {
					break
				}
				if len(c.big) < 2 && c.n <= 100 {
					t.Errorf("one too big of %d: %d left after the first visit", c.n, len(placesIn(out, api.NotCounted)))
				}
				if visits > 6 {
					t.Fatalf("not settled: %v left", placesIn(out, api.NotCounted))
				}
				v.now = v.now.Add(61 * time.Second) // also when nothing counted is kept any more
			}
			if total > most+visits {
				t.Errorf("%d reads in %d visits", total, visits)
			}
			v.now = v.now.Add(61 * time.Second)
			out, reads, refused := v.load()
			if reads != 1 || refused != 0 || !out.Complete || len(placesIn(out, api.Counted)) != c.n-len(c.big) {
				t.Errorf("then %d reads, %d refused, %d counted", reads, refused, len(placesIn(out, api.Counted)))
			}
			for _, i := range c.big {
				if !slices.Contains(placesIn(out, api.TooBig), placeName(i)) {
					t.Errorf("%s isn't called too big", placeName(i))
				}
			}
		})
	}
}

// Within the minute an unfinished count goes on, and a finished one isn't made again.
func TestPlacesAreKeptForAMinute(t *testing.T) {
	v := visitPlaces(t, placesWith(61, 10, 50))
	first, reads, _ := v.load()
	if first.Complete || reads != placeReads {
		t.Fatalf("%d reads, complete %v", reads, first.Complete)
	}
	counted := len(placesIn(first, api.Counted))
	for i := 0; ; i++ {
		v.now = v.now.Add(5 * time.Second)
		out, _, _ := v.load()
		if n := len(placesIn(out, api.Counted)); n < counted {
			t.Errorf("%d counted, %d before", n, counted)
		}
		if len(v.u.requests()) > placeReads {
			t.Error("the names are read again")
		}
		if out.Complete {
			break
		}
		if i == 3 {
			t.Fatal("not done")
		}
	}
	v.now = v.now.Add(20 * time.Second)
	if out, _, _ := v.load(); len(v.u.requests()) != 0 || out.AsOf != first.AsOf {
		t.Errorf("%d reads", len(v.u.requests()))
	}
	// Another time range is another count, with what is known.
	getJSON[api.LogqlPlacesResponse](t, v.a.ask(context.Background(), v.a.servePlaces, placesPath, placesBody(toMs-900_000, toMs, "")))
	if n := len(v.u.requests()); n != 2 {
		t.Errorf("another range: %d reads", n)
	}
	v.now = v.now.Add(time.Minute)
	if _, reads, _ := v.load(); reads != 1 {
		t.Errorf("after a minute: %d reads", reads)
	}
}

func TestAStretchAnswersOneNearIt(t *testing.T) {
	hour := stretch{fromMs, toMs}
	for s, want := range map[stretch]bool{
		{fromMs, toMs}: true, {fromMs + 59_999, toMs + 59_999}: true, {fromMs + 60_000, toMs + 60_000}: false,
		{fromMs, toMs + 60_000}: false, {fromMs - 60_000, toMs}: false,
	} {
		if s.near(hour) != want {
			t.Errorf("%d %d", s.from-fromMs, s.to-toMs)
		}
	}
	if (stretch{0, 30_000}).near(stretch{30_000, 60_000}) || !(stretch{0, 30_000}).near(stretch{5000, 35_000}) || !(stretch{0, 1}).near(stretch{0, 1}) {
		t.Error("short stretches")
	}
}

// Places too many only together are read in parts from then on, without refusals.
func TestPlacesTooManyTogether(t *testing.T) {
	src := placesWith(61)
	for n := range src.streams {
		src.streams[n] = 3
	}
	v := visitPlaces(t, src)
	for range 3 {
		v.load()
		v.now = v.now.Add(61 * time.Second)
	}
	out, reads, refused := v.load()
	if !out.Complete || refused != 0 || reads > 3 || len(placesIn(out, api.TooBig)) != 0 {
		t.Errorf("%d reads, %d refused, %+v", reads, refused, out.Complete)
	}
	// An answer that was cut has numbers that are too low: none of them shows.
	v = visitPlaces(t, placesWith(61))
	v.src.cutOver = 40
	out, _, _ = v.load()
	for _, p := range out.Places {
		if p.State == api.Counted && *p.Lines != 10 {
			t.Errorf("%+v", p)
		}
	}
	v.now = v.now.Add(61 * time.Second)
	if out, reads, _ = v.load(); !out.Complete || reads != 2 {
		t.Errorf("cut: %d reads", reads)
	}
}

// After some hours a place that was too big is tried again, by itself.
func TestATooBigPlaceIsTriedAgain(t *testing.T) {
	v := visitPlaces(t, placesWith(20, 3, 7))
	v.load()
	v.load()
	v.now = v.now.Add(placesKnownFor - time.Minute)
	if _, reads, _ := v.load(); reads != 1 {
		t.Errorf("%d reads", reads)
	}
	v.src.streams[placeName(3)] = 1
	v.now = v.now.Add(2 * time.Minute)
	out, reads, refused := v.load()
	if reads != 3 || refused != 1 || !slices.Equal(placesIn(out, api.TooBig), []string{placeName(7)}) {
		t.Errorf("%d reads, %d refused, %v", reads, refused, placesIn(out, api.TooBig))
	}
	v.now = v.now.Add(2 * time.Minute)
	if _, reads, _ := v.load(); reads != 1 {
		t.Errorf("%d reads", reads)
	}
}

func TestPlacesWhenTheDatabaseFails(t *testing.T) {
	src := placesWith(3)
	src.fails = 400
	v := visitPlaces(t, src)
	rec := v.a.ask(context.Background(), v.a.servePlaces, placesPath, placesBody(fromMs, toMs, ""))
	if rec.Code < 400 || strings.Contains(rec.Body.String(), "private") {
		t.Errorf("%d %s", rec.Code, rec.Body)
	}
	if n := len(v.u.requests()); n != 2 {
		t.Errorf("%d reads", n)
	}
	src.fails = 0 // a failure isn't kept
	if out, _, _ := v.load(); !out.Complete {
		t.Error("not counted")
	}
	// What was counted before the failure is answered, and the rest told apart.
	src = placesWith(61, 10, 50)
	v = visitPlaces(t, src)
	v.load()
	src.fails = 503
	out, _, _ := v.load()
	if out.Complete || len(placesIn(out, api.Counted)) == 0 || len(placesIn(out, api.NotCounted)) == 0 {
		t.Errorf("%+v", out)
	}
}

func TestPlacesRefusals(t *testing.T) {
	src := placesWith(1)
	u := newLogUpstream(t, src.serve)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	for body, want := range map[string][2]string{
		`{"from":1,"to":2}`:                                                    {"/label", "field.required"},
		`{"label":"app","to":2}`:                                               {"/from", "field.required"},
		`{"label":"app","from":1}`:                                             {"/to", "field.required"},
		`{"label":"a) or (b","from":1,"to":2}`:                                 {"/label", "field.pattern"},
		`{"label":"","from":1,"to":2}`:                                         {"/label", "field.pattern"},
		`{"label":"app","from":2,"to":2}`:                                      {"/to", "field.range"},
		`{"label":"app","from":-1,"to":2}`:                                     {"/from", "field.range"},
		`{"label":"app","from":0,"to":86400001}`:                               {"/from", "range.too_long"},
		`{"label":"app","from":1,"to":2,"query":"x"}`:                          {"/query", "field.unknown"},
		`{"label":"app","from":1,"to":2,"filters":[{"name":"1","value":"x"}]}`: {"/filters/0/name", "field.pattern"},
	} {
		wantError(t, body, postJSON(h, placesPath, body), 400, "invalid", want[0], want[1])
	}
	if n := len(u.requests()); n != 0 {
		t.Errorf("%d requests", n)
	}
	getJSON[api.LogqlPlacesResponse](t, postJSON(h, placesPath, `{"label":"app","from":0,"to":86400000}`))
}

func TestPlacesAreOneRun(t *testing.T) {
	src := placesWith(5)
	src.hold = make(chan struct{})
	v := visitPlaces(t, src)
	var wg sync.WaitGroup
	leave := make([]context.CancelFunc, 4)
	size := make([]int, 4)
	for i := range 4 { // each a few seconds later than the one before
		ctx, cancel := context.WithCancel(context.Background())
		leave[i] = cancel
		defer cancel()
		d := int64(i) * 5000
		wg.Go(func() {
			size[i] = v.a.ask(ctx, v.a.servePlaces, placesPath, placesBody(fromMs+d, toMs+d, "")).Body.Len()
		})
	}
	eventually(t, "four wait for one count", func() bool { return v.a.flights.waitingFor() == 4 && len(v.u.requests()) == 2 })
	leave[0]()
	eventually(t, "three wait", func() bool { return v.a.flights.waitingFor() == 3 })
	close(src.hold)
	wg.Wait()
	if n := len(v.u.requests()); n != 2 || size[0] != 0 || size[1] == 0 || size[3] == 0 {
		t.Errorf("%d requests, answers of %v bytes", n, size)
	}
}

func TestPlacesEndWithTheLastRequest(t *testing.T) {
	src := placesWith(61, 10)
	src.hold = make(chan struct{})
	v := visitPlaces(t, src)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan int)
	go func() {
		done <- v.a.ask(ctx, v.a.servePlaces, placesPath, placesBody(fromMs, toMs, "")).Body.Len()
	}()
	src.hold <- struct{}{} // the first count is refused
	eventually(t, "the second count", func() bool { return len(v.u.requests()) == 3 })
	cancel()
	if n := <-done; n != 0 {
		t.Errorf("%d bytes", n)
	}
	reqs := v.u.requests()
	select {
	case <-reqs[2].Done:
	case <-time.After(10 * time.Second):
		t.Fatal("the database still works on it")
	}
	close(src.hold)
	if _, reads, _ := v.load(); reads != 7 { // of the 8 that it takes from the start
		t.Errorf("%d reads: what was learned is lost", reads)
	}
}

// What one tenant, scope or program has learned or counted is nobody else's; two people of a tenant share it.
func TestPlacesKeepTenantsApart(t *testing.T) {
	src := placesWith(20, 3)
	u := newLogUpstream(t, src.serve)
	binding := core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: u.URL, Kind: "pulsusdb"}
	a := analysisServer(u.URL, pulsusdb.Options{})
	a.q.d.Bootstrap = func(context.Context) (core.BootstrapView, error) {
		return core.BootstrapView{Org: core.Org{ID: pdbOrg}, Bindings: []core.TenantBinding{binding}}, nil
	}
	ask := func(mod func(*core.RequestCtx)) (int, *httptest.ResponseRecorder) {
		u.reset()
		rc := &core.RequestCtx{Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
		mod(rc)
		r := httptest.NewRequest("POST", placesPath, strings.NewReader(placesBody(fromMs, toMs, "")))
		w := httptest.NewRecorder()
		a.servePlaces(w, r.WithContext(context.WithValue(r.Context(), requestCtxKey{}, rc)))
		return len(u.requests()), w
	}
	same := func(*core.RequestCtx) {}
	first, _ := ask(same)
	if n, _ := ask(func(rc *core.RequestCtx) { rc.Principal.ID = "somebody-else" }); n != 0 {
		t.Errorf("another person of the tenant: %d reads", n)
	}
	if n, w := ask(func(rc *core.RequestCtx) { rc.Scope = core.DataScope{} }); n != 0 || w.Code != 403 {
		t.Errorf("a scope that isn't the whole tenant: %d reads, %d", n, w.Code)
	}
	if n, _ := ask(func(rc *core.RequestCtx) { rc.Actor.Token = uuid.New() }); n != first {
		t.Errorf("a program: %d reads", n)
	}
	binding.ID = uuid.New()
	if n, _ := ask(same); n != first {
		t.Errorf("another tenant: %d reads", n)
	}
	binding.ID, binding.ScopeOrgID = demoBindingID, "b"
	if n, _ := ask(same); n != first {
		t.Errorf("another organisation at the source: %d reads", n)
	}
}

func TestPlacesMemoryIsBounded(t *testing.T) {
	now := time.Unix(1000, 0)
	m := placesMemory{now: func() time.Time { return now }}
	for i := range placesKept + 1 {
		if i == placesKept {
			m.lately("0", stretch{0, 1}) // used again: not the one to go
		}
		m.of(strconv.Itoa(i))
		now = now.Add(time.Second)
	}
	if len(m.m) != placesKept || m.m["0"] == nil || m.m["1"] != nil {
		t.Errorf("%d kept", len(m.m))
	}
	k := m.of("0")
	for i := range int64(placesAnswersKept + 2) {
		m.keep(k, &placesAnswer{stretch: stretch{i * 3_600_000, (i + 1) * 3_600_000}, at: now})
	}
	if len(k.answers) != placesAnswersKept {
		t.Errorf("%d answers", len(k.answers))
	}
	now = now.Add(placesAge)
	m.keep(k, &placesAnswer{stretch: stretch{1, 2}, at: now})
	if len(k.answers) != 1 {
		t.Errorf("%d answers after a minute", len(k.answers))
	}
	src := placesWith(1)
	src.streams[strings.Repeat("x", maxPlaceBytes+1)] = 1
	if out, _, _ := visitPlaces(t, src).load(); len(out.Places) != 1 || !out.More || out.Complete {
		t.Errorf("%+v", out)
	}
}

// A name that our own client refuses in a query is left out, and doesn't keep the others from being counted.
func TestPlacesWithAReservedName(t *testing.T) {
	src := &placeSource{streams: map[string]int{"ALERTS": 1, "my-ALERTS": 1, "pulsus_anomaly_score": 1, "ALERTSX": 1, "shop": 1}}
	out, _, _ := visitPlaces(t, src).load()
	if got := placesIn(out, api.Counted); !slices.Equal(got, []string{"ALERTSX", "shop"}) || len(out.Places) != 2 || !out.More || out.Complete {
		t.Errorf("%+v", out)
	}
}

// A refusal for another reason than the number of streams says nothing about a name: it isn't called too big, now or
// later. As it was a heavy query, it isn't made again for a minute.
func TestPlacesRefusedForAnotherReason(t *testing.T) {
	for _, n := range []int{1, 20} {
		src := placesWith(n)
		src.fails, src.why = 422, "the query needs too much memory"
		v := visitPlaces(t, src)
		ask := func() *httptest.ResponseRecorder {
			to := v.now.UnixMilli()
			return v.a.ask(context.Background(), v.a.servePlaces, placesPath, placesBody(to-3_600_000, to, ""))
		}
		for range 3 {
			if rec := ask(); rec.Code != 422 {
				t.Errorf("%d %s", rec.Code, rec.Body)
			}
			v.now = v.now.Add(15 * time.Second)
		}
		if got := len(v.u.requests()); got != 2 {
			t.Errorf("%d names: %d requests in a minute", n, got)
		}
		src.fails = 0
		v.now = v.now.Add(16 * time.Second)
		if out, reads, _ := v.load(); !out.Complete || reads != 1 || len(placesIn(out, api.Counted)) != n {
			t.Errorf("%d names: %d reads, %d counted, too big: %v", n, reads, len(placesIn(out, api.Counted)), placesIn(out, api.TooBig))
		}
	}
}

func TestPlacesThatTakeTooLongAreKeptAMinute(t *testing.T) {
	src := placesWith(3)
	src.slow = 1500 * time.Millisecond
	v := visitPlaces(t, src)
	v.a.within = 800 * time.Millisecond
	ask := func() int {
		return v.a.ask(context.Background(), v.a.servePlaces, placesPath, placesBody(fromMs, toMs, "")).Code
	}
	a, b := ask(), ask()
	if a != 504 || b != 504 || len(v.u.requests()) != 2 {
		t.Errorf("%d, %d, %d requests", a, b, len(v.u.requests()))
	}
}

// A heavy read that fails after others were counted isn't repeated for a minute either; what was counted is answered.
func TestPlacesFailingHalfway(t *testing.T) {
	src := longNames(200) // two reads
	v := visitPlaces(t, src)
	src.failAfter = 1
	out, reads, _ := v.load()
	if reads != 2 || out.Complete || len(placesIn(out, api.Counted)) == 0 || len(placesIn(out, api.NotCounted)) == 0 || len(placesIn(out, api.TooBig)) != 0 {
		t.Errorf("%d reads, %d counted", reads, len(placesIn(out, api.Counted)))
	}
	v.now = v.now.Add(30 * time.Second)
	if again, reads, _ := v.load(); reads != 0 || len(placesIn(again, api.Counted)) != len(placesIn(out, api.Counted)) {
		t.Errorf("then %d reads", reads)
	}
	src.failAfter = 0
	v.now = v.now.Add(30 * time.Second)
	if out, _, _ := v.load(); !out.Complete {
		t.Error("not counted after a minute")
	}
}

// A fixed time range is counted again after a minute, as it is when it moves.
func TestPlacesOfAFixedRangeAreKeptAMinuteOnly(t *testing.T) {
	v := visitPlaces(t, placesWith(3))
	reads := func() int {
		v.u.reset()
		getJSON[api.LogqlPlacesResponse](t, v.a.ask(context.Background(), v.a.servePlaces, placesPath, placesBody(fromMs, toMs, "")))
		return len(v.u.requests())
	}
	first := reads()
	v.now = v.now.Add(59 * time.Second)
	kept := reads()
	v.now = v.now.Add(time.Second)
	if later := reads(); first != 2 || kept != 0 || later != 2 {
		t.Errorf("%d, %d, %d requests", first, kept, later)
	}
}

func TestPlacesOfAnotherLabelAreOthers(t *testing.T) {
	v := visitPlaces(t, placesWith(3))
	v.load()
	v.u.reset()
	getJSON[api.LogqlPlacesResponse](t, v.a.ask(context.Background(), v.a.servePlaces, placesPath, strings.Replace(placesBody(fromMs, toMs, ""), "app", "job", 1)))
	if reqs := v.u.requests(); len(reqs) != 2 || !strings.Contains(reqs[0].Path, "/job/") {
		t.Errorf("%+v", reqs)
	}
}

// How many names fit a read is forgotten after some hours.
func TestPlacesAreReadTogetherAgain(t *testing.T) {
	src := placesWith(61)
	for n := range src.streams {
		src.streams[n] = 3
	}
	v := visitPlaces(t, src)
	for range 3 {
		v.load()
		v.now = v.now.Add(61 * time.Second)
	}
	if _, reads, _ := v.load(); reads < 2 {
		t.Fatalf("%d reads", reads)
	}
	for n := range src.streams {
		src.streams[n] = 1
	}
	v.now = v.now.Add(placesKnownFor)
	if out, reads, _ := v.load(); reads != 1 || !out.Complete {
		t.Errorf("%d reads", reads)
	}
}

// longNames has n names of 256 bytes, half of them dots, which take three bytes in a query.
func longNames(n int) *placeSource {
	src := &placeSource{streams: map[string]int{}}
	for i := range n {
		src.streams[fmt.Sprintf("%04d%s%s", i, strings.Repeat("x", 126), strings.Repeat(".", 126))] = 0
	}
	return src
}

// Where one run can't count all, the next begins with what is left, also when the counts of the first are gone.
func TestPlacesTakeTurns(t *testing.T) {
	v := visitPlaces(t, longNames(999)) // and the empty one
	seen := map[string]bool{}
	for visit := range 2 {
		out, reads, _ := v.load()
		if reads != placeReads || out.Complete {
			t.Errorf("visit %d: %d reads, complete %v", visit, reads, out.Complete)
		}
		for _, r := range v.u.requests() {
			if n := len(r.Form.Get("query")); n > 65_536 {
				t.Errorf("a query of %d bytes", n)
			}
		}
		for _, n := range placesIn(out, api.Counted) {
			seen[n] = true
		}
		v.now = v.now.Add(2 * time.Minute)
	}
	if len(seen) != 999 {
		t.Errorf("%d of 999 were counted in one of two visits", len(seen))
	}
}

// Of two runs for almost the same time the finished answer stays, whichever ends last; so does any answer over a failure.
func TestAFinishedCountStays(t *testing.T) {
	now := time.Unix(1000, 0)
	m := placesMemory{now: func() time.Time { return now }}
	k := m.of("k")
	hour := stretch{0, 3_600_000}
	done := &placesAnswer{stretch: hour, at: now, done: true}
	part := &placesAnswer{stretch: stretch{5000, 3_605_000}, at: now}
	failed := &placesAnswer{stretch: hour, at: now, err: errPlacesCut}
	for i, c := range []struct{ first, last, want *placesAnswer }{{done, part, done}, {part, done, done}, {done, failed, done}, {part, failed, part}, {failed, part, part}} {
		k.answers = nil
		m.keep(k, c.first)
		if got := m.keep(k, c.last); got != c.want || m.lately("k", hour) != c.want || len(k.answers) != 1 {
			t.Errorf("%d: %+v of %d", i, got, len(k.answers))
		}
	}
	now = now.Add(placesAge)
	k.answers = []*placesAnswer{done}
	part.at = now
	if m.keep(k, part) != part {
		t.Error("one that is too old stays")
	}
}
