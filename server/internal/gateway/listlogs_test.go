package gateway

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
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
	"github.com/digitalis-io/pulsus-dash/server/internal/logfields"
	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
)

// logBook is a database of made-up lines, one each everyMs, that works out every query it gets. So what the lists say can be
// compared with what there is.
type logBook struct {
	places  int // of the tenant at the source; 0: as many as there are mostly
	everyMs int64
	line    func(i int64) bookLine
	repeats bool                // after 60 of them
	more    map[string][]string // values of labels whose lines are of another time
	ids     string              // a label that is left out of those with numbers
	fails   func(kind, query string) int
	hold    chan struct{}
	mu      sync.Mutex
	asked   []string
}

type bookLine struct {
	labels, meta, fields map[string]string
	logfmt               bool
}

// shopLine is three apps in two places, a level, and fields: status with few values, user with one of its own for each line, mix in lines of two kinds.
func shopLine(i int64) bookLine {
	l := bookLine{labels: map[string]string{"app": fmt.Sprint("a", i%3), "env": "prod"}, meta: map[string]string{"detected_level": "info"},
		fields: map[string]string{"status": "200", "user": fmt.Sprint("u", i), "mix": "json", "shop": fmt.Sprint("s", i%15)}}
	if i%4 == 0 {
		l.labels["env"] = "test"
	}
	if i%10 == 0 {
		l.meta["detected_level"], l.fields["status"] = "error", "502"
	}
	if i%20 == 7 {
		l.fields, l.logfmt = map[string]string{"mix": "text"}, true
	}
	return l
}

func (l bookLine) text() string {
	if !l.logfmt {
		b, _ := json.Marshal(l.fields)
		return string(b)
	}
	var out []string
	for _, k := range slices.Sorted(maps.Keys(l.fields)) {
		out = append(out, k+"="+l.fields[k])
	}
	return strings.Join(out, " ")
}

var (
	bookStage = regexp.MustCompile(`^(?:(json|logfmt)(?: pulsus_dash_field="(?:\[\\"(\w+)\\"\]|(\w+))")?|(drop|keep) .*|(\w+)(=~|!~|!=|=)("(?:[^"\\]|\\.)*"))$`)
	bookRange = regexp.MustCompile(` \[((?:\d+[a-z]+)+)\]\)`)
	bookBy    = regexp.MustCompile(`sum by \((\w+)\)`)
)

// passes gives what a line has after the selector and the stages of a query; nil: it doesn't pass.
func (l bookLine) passes(t string) map[string]string {
	sel, rest, _ := strings.Cut(t, "}")
	has := maps.Clone(l.labels)
	test := func(name, op, quoted string) bool {
		text, _ := strconv.Unquote(quoted)
		yes := has[name] == text
		if strings.HasSuffix(op, "~") {
			yes = compiledOnce(text).MatchString(has[name])
		}
		return yes != (op[0] == '!')
	}
	for _, m := range oneMatcher.FindAllStringSubmatch(sel, -1) {
		if !test(m[1], m[2], m[3]) {
			return nil
		}
	}
	maps.Copy(has, l.meta)
	for _, stage := range strings.Split(rest, " | ")[1:] {
		m := bookStage.FindStringSubmatch(strings.TrimSpace(stage))
		switch {
		case m == nil:
			panic("a stage that the book can't read: " + stage)
		case m[1] != "":
			if l.logfmt != (m[1] == "logfmt") {
				if m[1] == "json" {
					has["__error__"] = "x"
				}
			} else if path := m[2] + m[3]; path != "" {
				has["pulsus_dash_field"] = l.fields[path]
			} else {
				maps.Copy(has, l.fields)
			}
		case m[4] == "drop":
			delete(has, "__error__")
		case m[5] != "" && !test(m[5], m[6], m[7]):
			return nil
		}
	}
	return has
}

var bookPatterns sync.Map

func compiledOnce(text string) *regexp.Regexp {
	v, ok := bookPatterns.Load(text)
	if !ok {
		v, _ = bookPatterns.LoadOrStore(text, regexp.MustCompile("^(?:"+text+")$"))
	}
	return v.(*regexp.Regexp)
}

// count is how many lines of (from, to] pass, by a name; "" counts all.
func (b *logBook) count(query, by string, from, to int64) map[string]int64 {
	out, times := map[string]int64{}, int64(1)
	if n := (to - from) / b.everyMs; b.repeats && n > 10_000 && n%60 == 0 { // the lines are the same again after 60, but for their user
		to, times = from+60*b.everyMs, n/60
	}
	for i := from/b.everyMs + 1; i*b.everyMs <= to; i++ {
		if has := b.line(i).passes(query); has != nil && (by == "" || has[by] != "") {
			out[has[by]] += times
		}
	}
	return out
}

func (b *logBook) serve(w http.ResponseWriter, r *http.Request) {
	query := r.Form.Get("query")
	kind := map[string]string{"labels": "labels", "detected_labels": "numbers", "values": "values", "query": "count"}[r.URL.Path[strings.LastIndexByte(r.URL.Path, '/')+1:]]
	if kind == "" {
		kind = "lines"
		if strings.HasPrefix(query, "sum(") {
			kind = "parts"
		}
	} else if kind == "count" && strings.HasPrefix(query, "sum(") {
		kind = "total"
	}
	b.mu.Lock()
	b.asked = append(b.asked, kind+" "+query)
	hold, fails := b.hold, b.fails
	b.mu.Unlock()
	if hold != nil {
		select {
		case <-hold:
		case <-r.Context().Done():
			return
		}
	}
	if fails != nil {
		if code := fails(kind, r.URL.Path+" "+query); code != 0 {
			w.WriteHeader(code)
			_, _ = w.Write([]byte(`{"status":"error","errorType":"x","error":"failed for {app=\"private\"}"}`))
			return
		}
	}
	ms := func(name string) int64 {
		ns, _ := strconv.ParseInt(r.Form.Get(name), 10, 64)
		return ns / 1e6
	}
	inner := func() (string, int64) {
		at := bookRange.FindStringSubmatchIndex(query)
		d, _ := time.ParseDuration(query[at[2]:at[3]])
		return query[strings.Index(query, "count_over_time(")+len("count_over_time(") : at[0]], d.Milliseconds()
	}
	vector := func(kind string, rows []string) {
		writeJSONBody(w, `{"status":"success","data":{"resultType":"`+kind+`","result":[`+strings.Join(rows, ",")+`]}}`)
	}
	var rows []string
	switch kind {
	case "labels", "numbers", "values":
		has := map[string]map[string]bool{}
		for i := range int64(60) {
			if l := b.line(i); query == "" || l.passes(query) != nil {
				for k, v := range l.labels {
					if has[k] == nil {
						has[k] = map[string]bool{}
					}
					has[k][v] = true
				}
			}
		}
		for k, vs := range b.more {
			for _, v := range vs {
				if query == "" || (bookLine{labels: map[string]string{k: v, "app": "a0"}}).passes(query) != nil {
					if has[k] == nil {
						has[k] = map[string]bool{}
					}
					has[k][v] = true
				}
			}
		}
		if kind == "values" {
			has = map[string]map[string]bool{"": has[strings.Split(r.URL.Path, "/")[5]]}
			for v := range has[""] {
				rows = append(rows, strconv.Quote(v))
			}
			slices.Sort(rows)
		}
		for k, vs := range has {
			if kind == "labels" {
				rows = append(rows, strconv.Quote(k))
			} else if kind == "numbers" && k != b.ids {
				rows = append(rows, fmt.Sprintf(`{"label":%q,"cardinality":%d}`, k, len(vs)))
			}
		}
		name := map[bool]string{true: "detectedLabels", false: "data"}[kind == "numbers"]
		writeJSONBody(w, `{"status":"success","`+name+`":[`+strings.Join(rows, ",")+`]}`)
	case "total":
		q, d := inner()
		vector("vector", []string{fmt.Sprintf(`{"metric":{},"value":[1,"%d"]}`, b.count(q, "", ms("time")-d, ms("time"))[""])})
	case "count":
		q, d := inner()
		by := bookBy.FindStringSubmatch(query)[1]
		for _, x := range mostOf(b.count(q, by, ms("time")-d, ms("time"))) {
			v, n := x.Value, x.Lines
			rows = append(rows, fmt.Sprintf(`{"metric":{%q:%q},"value":[1,"%d"]}`, by, v, n))
		}
		if top, _, ok := strings.Cut(strings.TrimPrefix(query, "topk("), ","); ok {
			n, _ := strconv.Atoi(top)
			rows = rows[:min(len(rows), cmp.Or(n, len(rows)))]
		}
		if len(rows) > 500 { // as the source does
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"status":"error","errorType":"bad_data","error":"maximum of series (500) reached for a single query"}`))
			return
		}
		vector("vector", rows)
	case "parts":
		q, d := inner()
		var vs []string
		for t := ms("start"); t <= ms("end"); t += d {
			vs = append(vs, fmt.Sprintf(`[%d.%03d,"%d"]`, t/1000, t%1000, b.count(q, "", t-d, t)[""]))
		}
		vector("matrix", []string{`{"metric":{},"values":[` + strings.Join(vs, ",") + `]}`})
	default:
		limit, _ := strconv.Atoi(r.Form.Get("limit"))
		for i := ms("end") / b.everyMs; i*b.everyMs > ms("start") && len(rows) < limit; i-- {
			l := b.line(i)
			if l.passes(query) == nil {
				continue
			}
			more := map[string]any{"structuredMetadata": l.meta}
			if strings.Contains(query, "| json") && !l.logfmt {
				more["parsed"] = l.fields
			}
			x, _ := json.Marshal([]any{map[string]any{"stream": l.labels, "values": []any{[]any{strconv.FormatInt(i*b.everyMs*1e6, 10), l.text(), more}}}})
			rows = append(rows, string(x[1:len(x)-1]))
		}
		vector("streams", rows)
	}
}

func mostOf(of map[string]int64) (out []logfields.Value) {
	for v, n := range of {
		out = append(out, logfields.Value{Value: v, Lines: n})
	}
	logfields.SortValues(out)
	return out
}

// forget lets the next read begin with what is asked from now on.
func (b *logBook) forget() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.asked = nil
}

func (b *logBook) fail(f func(kind, query string) int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.fails = f
}

// failing fails the reads of a kind whose text has a part.
func failing(kind, part string, code int) func(string, string) int {
	return func(k, q string) int {
		if k == kind && strings.Contains(q, part) {
			return code
		}
		return 0
	}
}

// bookVisit is the lists over a book.
type bookVisit struct {
	*logsVisit
	b *logBook
}

func visitBook(t *testing.T, b *logBook) *bookVisit {
	t.Helper()
	if b.everyMs = cmp.Or(b.everyMs, 1000); b.line == nil {
		b.line, b.repeats = shopLine, true
	}
	v := visitLogsOf(t, b.serve, b.places)
	v.a.q.d.BoardLogQueries = boardQueries()
	// However slow the machine is, nothing here is late but what a test makes so.
	v.a.within, v.a.wait, v.a.sampleIn, v.a.lines = 2*time.Minute, time.Minute, time.Minute, lineTimes{time.Minute, time.Minute, time.Minute}
	return &bookVisit{v, b}
}

func (v *bookVisit) post(path, query, more string) *httptest.ResponseRecorder {
	q := ""
	if query != "" {
		b, _ := json.Marshal(query)
		q = `,"query":` + string(b)
	}
	to := v.now.Add(-v.back).UnixMilli()
	h := v.a.prom.serveNames
	if path == listValuesPath {
		h = v.a.prom.serveValuesOf
	}
	return v.ask(h, path, fmt.Sprintf(`{"lang":"logql","from":%d,"to":%d%s%s}`, to-time.Hour.Milliseconds(), to, q, more))
}

func (v *bookVisit) names(what, query, more string) api.ListNamesResponse {
	v.t.Helper()
	return getJSON[api.ListNamesResponse](v.t, v.post(listNamesPath, query, `,"what":"`+what+`"`+more))
}

func (v *bookVisit) values(name, source, query, more string) api.ListValuesResponse {
	v.t.Helper()
	rec := v.post(listValuesPath, query, fmt.Sprintf(`,"of":{"name":%q,"source":%q}%s`, name, source, more))
	if strings.Contains(rec.Body.String(), "private") {
		v.t.Errorf("the database's text is in the answer: %s", rec.Body)
	}
	return getJSON[api.ListValuesResponse](v.t, rec)
}

// read wants the reads since the last call to be of these kinds.
func (v *bookVisit) read(what string, want ...string) {
	v.t.Helper()
	v.b.mu.Lock()
	defer v.b.mu.Unlock()
	var got []string
	for _, x := range v.b.asked {
		kind, _, _ := strings.Cut(x, " ")
		got = append(got, kind)
	}
	slices.Sort(got)
	if slices.Sort(want); !slices.Equal(got, want) {
		v.t.Errorf("%s: read %q, not %q:\n%s", what, got, want, strings.Join(v.b.asked, "\n"))
	}
	v.b.asked = nil
}

// orNone is a word of an answer, if it is there.
func orNone[T ~string](word *T) T {
	if word == nil {
		return ""
	}
	return *word
}

func signOf(c *api.ListCount) string {
	if c == nil {
		return "?"
	}
	return map[api.ListCountIs]string{api.ListCountIsExact: "", api.ListCountIsAbout: "~", api.ListCountIsAtLeast: ">="}[c.Is] + strconv.FormatInt(c.N, 10)
}

// listing is a list of values in a line: whole or not and why, then the values with their numbers, and why those aren't exact.
func listing(l api.ListValuesResponse) string {
	out := string(l.Listed)
	if l.Reason != nil {
		out += " " + string(orNone(l.Reason))
	}
	out += ":"
	for _, x := range l.Items[:min(len(l.Items), 12)] {
		out += " " + x.Value + "=" + signOf(x.Count)
		if !x.Checked {
			out += "!"
		}
	}
	if l.Why != nil {
		out += " " + string(orNone(l.Why))
	}
	return out
}

func shortNames(l api.ListNamesResponse) string {
	out := string(l.Listed) + ":"
	for _, x := range l.Items {
		out += " " + x.Name + "=" + signOf(x.Values)
		if x.Many {
			out += "+"
		}
	}
	return out
}

func (v *bookVisit) want(what, got, want string) {
	v.t.Helper()
	if got != want {
		v.t.Errorf("%s:\n%s\nnot\n%s", what, got, want)
	}
}

var (
	theSample = []string{"parts", "lines", "lines", "lines", "lines"}
	andCount  = append(slices.Clone(theSample), "count")
)

func numbered(prefix string, n int) (out []string) {
	for i := range n {
		out = append(out, fmt.Sprintf("%s%04d", prefix, i))
	}
	return out
}

// itest:lists-logs (T07-041), from here on: the labels of log streams.
func TestListsLogLabels(t *testing.T) {
	v := visitBook(t, &logBook{more: map[string][]string{"pod": numbered("p", 1001), "host": numbered("h", 1000), "id": {"1", "2"}}, ids: "id"})
	v.a.q.d.BoardLogQueries = boardQueries(core.BoardQuery{Text: `{host="h0001", gone="x"}`, Uses: 2})
	const all = "all: host=1000 app=3 env=2 id=? pod=1001+"
	l := v.names("labels", "", "")
	v.want("all streams", shortNames(l), all)
	v.read("all streams", "labels", "numbers")
	if l.Window.From%300_000 != 0 || l.Window.To%300_000 != 0 || l.Window.From > fromMs || l.Window.To < toMs || l.AsOf != toMs || l.Basis.Of != "source" || l.Level != nil {
		t.Errorf("%+v %+v", l.Window, l)
	}
	var wg sync.WaitGroup
	for range 50 {
		wg.Go(func() { v.want("one of fifty", shortNames(v.names("labels", "", "")), all) })
	}
	wg.Wait()
	v.read("fifty")
	v.want("a text", shortNames(v.names("labels", "", `,"find":"O"`)), "all: host=1000 pod=1001+")
	v.want("certain ones", shortNames(v.names("labels", "", `,"only":["pod","nope"]`)), "all: pod=1001+")
	v.read("from the list that is there")
	v.want("under a query", shortNames(v.names("labels", `{env="test"} |= "x"`, "")), "all: app=3 env=?")
	v.read("under a query", "labels", "numbers")
	v.want("with another word", shortNames(v.names("labels", `{env="test"} |= "y"`, "")), "all: app=3 env=?")
	v.read("the streams are the same")
	v.want("without waiting", shortNames(v.names("labels", `{env="prod"}`, `,"wait":false`)), "some: gone=? host=?")
	v.read("without waiting")
	// A label that is known to have many values isn't read.
	if p := v.values("pod", "label", "", ""); listing(p) != "some many: many_values" || p.Total.N != 1001 || p.Total.Is != api.ListCountIsAtLeast {
		t.Errorf("%s %+v", listing(p), p.Total)
	}
	v.read("many", "parts", "lines") // no line of this time has it
	if p := v.values("pod", "label", "", `,"find":"P000"`); listing(p) != "all: p0000=0 p0001=0 p0002=0 p0003=0 p0004=0 p0005=0 p0006=0 p0007=0 p0008=0 p0009=0" {
		t.Error(listing(p))
	}
	v.read("a text in it", "values", "count")
	v.want("certain ones of many", listing(v.values("pod", "label", "", `,"only":["p0001","p0002"]`)), "all: p0001=0 p0002=0")
	v.read("counted", "count")
}

func TestListsLogLabelsOfASlowSource(t *testing.T) {
	v := visitBook(t, &logBook{fails: failing("numbers", "", 504)})
	v.now = v.now.Add(10 * time.Second)
	l := v.names("labels", "", "")
	v.want("no numbers", shortNames(l)+fmt.Sprint(l.Missing), "all: app=? env=?[values]")
	v.read("no numbers", "labels", "numbers")
	v.now = v.now.Add(6 * time.Minute) // another time of the grid, and the pause is over
	v.b.fail(failing("labels", "", 504))
	l = v.names("labels", "", "")
	if shortNames(l) != "some: app=3 env=2" || orNone(l.Reason) != api.ListReasonSlow || l.RetryAt == nil {
		t.Errorf("%s %+v", shortNames(l), l)
	}
	v.read("late", "labels", "numbers")
	// It rests also for who asks of another time; and without numbers, the labels of a time before stand in.
	v.b.fail(func(string, string) int { return 504 })
	v.back = -5 * time.Minute
	if l = v.names("labels", "", ""); shortNames(l) != "some: app=? env=?" || l.Window.To != toMs+300_000 || l.AsOf != toMs+10_000 {
		t.Errorf("%s %+v %d", shortNames(l), l.Window, l.AsOf)
	}
	v.read("a pause", "numbers")
}

// The values of a label, with the lines of each.
func TestListsLogValuesOfALabel(t *testing.T) {
	v := visitBook(t, &logBook{more: map[string][]string{"app": {"old"}}})
	v.a.q.d.BoardLogQueries = boardQueries(core.BoardQuery{Text: `{app="a1"}`, Uses: 2}, core.BoardQuery{Text: `{app="never"}`, Uses: 1})
	l := v.values("app", "label", "", "")
	v.want("all streams", listing(l), "all: a1=1200 a0=1200 a2=1200 old=0")
	v.read("all streams", "values", "count")
	if l.Window.From != fromMs || l.Window.To != toMs || l.AsOf != toMs || *l.Counted != "lines" || l.Items[0].Uses != 2 {
		t.Errorf("%+v %+v", l.Window, l)
	}
	v.want("a text", listing(v.values("app", "label", "", `,"find":"A"`)), "all: a1=1200 a0=1200 a2=1200")
	v.want("certain ones", listing(v.values("app", "label", "", `,"only":["a2","old"]`)), "all: a2=1200 old=0")
	v.read("of what is there")
	// What is chosen leaves the others their numbers, and what else is asked holds.
	const chosen = "all: a1=300 a0=300 a2=300"
	v.want("chosen", listing(v.values("app", "label", `{app="a1",env="test"}`, "")), chosen)
	v.read("chosen", "values", "count")
	v.want("another chosen", listing(v.values("app", "label", `{app=~"a0|a2",env="test"}`, "")), chosen)
	v.read("another chosen")
	v.want("with a condition on a field", listing(v.values("app", "label", `{app="a1"} | json | status="502" | app="a1"`, "")), "all: a1=120 a0=120 a2=120 old=0")
	v.read("the values are known", "total", "count")
	v.want("a filter of the board stays", listing(v.values("app", "label", `{env="test"}`, `,"filters":[{"name":"app","value":"a2"}]`)), "all: a2=300")
	v.read("a filter of the board", "values", "count")
	v.want("without waiting", listing(v.values("env", "label", "", `,"wait":false`)), "some reading: reading")
	v.read("without waiting")
	// A page at a time, of one list, though the lines are counted anew.
	first := v.values("app", "label", "", `,"limit":3`)
	v.now = v.now.Add(2 * time.Minute)
	v.back = 2 * time.Minute
	v.want("the next page", listing(v.values("app", "label", "", `,"limit":3,"after":"`+*first.Next+`"`)), "all: old=0")
}

// Without a count the values stand, and say why; the source rests, and others go on.
func TestListsLogValuesNotCounted(t *testing.T) {
	for code, why := range map[int]string{504: "slow", 422: "refused", 429: "failed", 400: "refused"} {
		v := visitBook(t, &logBook{fails: failing("count", "(app)", code)})
		want := "all: a0=? a1=? a2=? " + why
		v.now = v.now.Add(10 * time.Second)
		l := v.values("app", "label", "", "")
		v.want(why, listing(l), want)
		v.read(why, "values", "count")
		v.now = v.now.Add(55 * time.Second) // another time for the counts
		v.want(why+", again", listing(v.values("app", "label", "", "")), want)
		if why == "failed" {
			v.read("it may be tried", "count")
			continue
		}
		if l.RetryAt == nil {
			t.Errorf("%s: nobody knows when to ask again", why)
		}
		v.read("a pause")
		v.want("another label", listing(v.values("env", "label", "", "")), "all: prod=2745 test=915")
		v.read("another label", "values", "count")
		v.b.fail(nil)
		v.now = v.now.Add(6 * time.Second)
		v.want("after the pause", listing(v.values("app", "label", "", "")), "all: a0=1220 a1=1220 a2=1220")
		v.read("after the pause", "count")
	}
}

// What was found in the lines: the sample that the page has.
func TestListsLogFields(t *testing.T) {
	v := visitBook(t, &logBook{})
	const query = `{env=~".+"}`
	if rec := v.ask(v.a.serveFields, fieldsPath, fieldsBody(query, `,"shared":true`)); rec.Code != 200 {
		t.Fatal(rec.Body)
	}
	v.read("the page", theSample...)
	l := v.names("fields", query, "")
	v.read("the same sample")
	v.want("fields", shortNames(l), "some: detected_level=>=2 mix=>=2 status=>=2 shop=>=15 user=>=952+")
	if l.Basis.Of != "sample" || *l.Basis.LookedAt != 1000 || l.Sample.Lines != 1000 || *l.Sample.Total != 3600 || l.Level.Field != "detected_level" || l.Window.From != fromMs || l.Window.To != toMs {
		t.Errorf("%+v %+v", l, l.Sample)
	}
	if f := l.Items[2].Field; f == nil || f.Source != "line" || f.Parsers[0] != "json" || (*f.Path)[0] != "status" || f.Type != "int" {
		t.Errorf("%+v", f)
	}
	v.want("a text", shortNames(v.names("fields", query, `,"find":"S"`)), "some: status=>=2 shop=>=15 user=>=952+")
	v.want("without waiting", shortNames(v.names("fields", `{env="test"}`, `,"wait":false`)), "some:")
	v.read("nothing")
	// Of few lines all is known.
	few := visitBook(t, &logBook{everyMs: 9000})
	l = few.names("fields", query, "")
	few.want("all lines", shortNames(l)+" "+string(l.Basis.Of), "all: detected_level=2 mix=2 status=2 shop=15 user=380+ source")
}

// The values of fields: exact where one count of all lines tells, else about, and why.
func TestListsLogValuesOfAField(t *testing.T) {
	const query = `{env=~".+"}`
	for _, c := range []struct {
		name, source, query, more, want string
		everyMs                         int64
		fails                           func(string, string) int
		reads                           []string
	}{
		{"status", "line", query, "", "all: 200=3060 502=360", 0, nil, andCount},
		{"status", "line", query, `,"find":"50"`, "all: 502=360", 0, nil, andCount},
		{"status", "line", query, `,"only":["502","404"]`, "all: 502=360 404=0", 0, nil, andCount},
		{"shop", "line", `{env="test"}`, "", "all: s0=60 s1=60 s10=60 s11=60 s12=60 s13=60 s14=60 s2=60 s3=60 s4=60 s5=60 s6=60", 0, nil, []string{"parts", "lines"}},
		{"status", "line", query, "", "all: 200=340 502=40", 9000, nil, []string{"parts", "lines"}},
		{"mix", "line", query, "", "some: json=~3427 text=~173 many_places", 0, nil, theSample},
		{"status", "line", query, "", "some: 200=~613440 502=~72000 many_lines", 5, nil, theSample},
		{"nope", "line", query, "", "some:", 0, nil, theSample},
		{"nope", "line", query, "", "all:", 9000, nil, []string{"parts", "lines"}},
		{"status", "line", query, "", "some: 200=~3067 502=~360 slow", 0, failing("count", "", 504), andCount},
		{"status", "line", query, "", "some: 200=~3067 502=~360 refused", 0, failing("count", "", 422), andCount},
		{"status", "line", query, "", "some: 200=~3067 502=~360 failed", 0, failing("count", "", 429), andCount},
		// Nobody knows how many lines there are: what was seen is the least.
		{"status", "line", query, "", "some: 200=>=852 502=>=100 many_lines", 0, failing("parts", "", 504), theSample},
		{"status", "line", query, "", "some slow:", 0, failing("lines", "", 504), theSample},
		// Its own condition doesn't count, the others do.
		{"status", "line", `{env="test"} | json | status="502"`, "", "all: 200=720 502=180", 0, nil, []string{"parts", "lines"}},
	} {
		v := visitBook(t, &logBook{everyMs: c.everyMs, fails: c.fails})
		what := c.name + " of " + c.query + c.more
		l := v.values(c.name, c.source, c.query, c.more)
		v.want(what, listing(l), c.want)
		v.read(what, c.reads...)
		l = v.values(c.name, c.source, c.query, c.more)
		v.want(what+", again", listing(l), c.want)
		if !strings.Contains(c.want, "failed") {
			v.read(what + ", again")
		}
		if sample := strings.Contains(c.want, "~"); sample != (l.Basis.Of == "sample" && l.Basis.LookedAt != nil) && l.Listed == "some" && len(l.Items) > 0 && !strings.Contains(c.want, ">=") {
			t.Errorf("%s: %+v", what, l.Basis)
		}
	}
	// A value of each line's own is only searched.
	v := visitBook(t, &logBook{})
	first := shopLine(fromMs/1000 + 1).fields["user"]
	l := v.values("user", "line", query, "")
	if l.Listed != "some" || orNone(l.Why) != api.ListNumbersWhyManyValues || len(l.Items) != 10 || l.Items[0].Count.Is != api.ListCountIsAbout || l.Total.N < 900 || l.Total.Is != api.ListCountIsAtLeast {
		t.Errorf("%s %+v", listing(l), l.Total)
	}
	v.read("an id", theSample...)
	v.want("a text in it", listing(v.values("user", "line", query, `,"find":"`+strings.ToUpper(first[1:])+`"`)), "all: "+first+"=1")
	v.read("a text in it", "count")
	if l = v.values("user", "line", query, `,"find":"u1"`); l.Listed != "some" || l.MinFind != 3 {
		t.Errorf("two letters: %s", listing(l))
	}
	v.read("two letters")
	if l = v.values("user", "line", query, `,"find":"u17"`); l.Listed != "some" || orNone(l.Reason) != api.ListReasonMany || l.Total.N != 500 || l.Items[0].Count.Is != api.ListCountIsExact {
		t.Errorf("too many that fit: %s %+v", listing(l), l.Total)
	}
}

// The level always has its numbers, by one read, and keeps them when one of its values is chosen.
func TestListsLogLevel(t *testing.T) {
	v := visitBook(t, &logBook{})
	v.want("chosen", listing(v.values("detected_level", "metadata", `{env="test"} | detected_level="error"`, "")), "all: info=720 error=180")
	v.read("chosen", "count")
	v.want("another chosen", listing(v.values("detected_level", "metadata", `{env="test"} | detected_level=~"info|warn"`, "")), "all: info=720 error=180")
	v.read("another chosen")
	// However many lines there are.
	many := visitBook(t, &logBook{everyMs: 5})
	many.want("many lines", listing(many.values("detected_level", "metadata", `{env=~".+"} | json`, "")), "all: info=648000 error=72000")
	many.read("many lines", "count")
	late := visitBook(t, &logBook{fails: failing("count", "", 504)})
	late.want("late", listing(late.values("detected_level", "metadata", `{env=~".+"}`, "")), "some: info=~3240 error=~360 slow")
	late.read("late", andCount...)
	late.now = late.now.Add(55 * time.Second)
	late.want("a pause", listing(late.values("detected_level", "metadata", `{env=~".+"}`, "")), "some: info=~3294 error=~366 slow")
	late.read("the sample of another minute", theSample...)
	// A page that asks for a sample that was late for a list gets the source's error, and no other.
	late.b.fail(func(string, string) int { return 504 })
	late.values("status", "line", `{env="test"}`, "")
	late.b.forget()
	if rec := late.ask(late.a.serveFields, fieldsPath, fmt.Sprintf(`{"query":"{env=\"test\"}","shared":true,"from":%d,"to":%d}`, late.now.UnixMilli()-3_600_000, late.now.UnixMilli())); rec.Code != 504 {
		t.Errorf("%d %s", rec.Code, rec.Body)
	}
	late.read("it isn't asked again")
}

// Nothing goes from one tenant, kind of access or rules of the redactor to another, nor to who may not read all.
func TestListsLogScope(t *testing.T) {
	v := visitBook(t, &logBook{})
	read := func(what string, want ...string) {
		t.Helper()
		v.names("labels", "", "")
		v.values("app", "label", "", "")
		v.values("status", "line", `{env=~".+"}`, "")
		v.read(what, want...)
	}
	every := append([]string{"labels", "numbers", "values", "count"}, andCount...)
	read("the first", every...)
	read("again")
	v.token = uuid.New()
	read("a program", every...)
	v.binding.ID = uuid.New()
	read("another tenant", every...)
	v.secret = "u:another-password-2"
	read("other rules of the redactor", every...)
	v.scope = core.DataScope{}
	for path, more := range map[string]string{listNamesPath: `,"what":"labels"`, listValuesPath: `,"of":{"name":"app","source":"label"}`} {
		if rec := v.post(path, "", more); rec.Code != 403 {
			t.Errorf("%d %s", rec.Code, rec.Body)
		}
	}
	v.read("no right to all of the tenant")
}

// Logs and metrics don't take each other's word for a label of the same name.
func TestListsLogsApartFromMetrics(t *testing.T) {
	v := visitBook(t, &logBook{more: map[string][]string{"pod": numbered("p", 1001)}})
	v.names("labels", "", "")
	v.values("pod", "label", "", "")
	v.b.forget()
	to := v.now.UnixMilli()
	v.ask(v.a.prom.serveValuesOf, listValuesPath, fmt.Sprintf(`{"lang":"promql","from":%d,"to":%d,"of":{"name":"pod"}}`, to-3_600_000, to))
	if len(v.b.asked) == 0 || !strings.HasPrefix(v.b.asked[0], "values") {
		t.Errorf("%q", v.b.asked)
	}
}

// One who leaves ends their read, and nobody learns anything of it.
func TestListsLogOfOneWhoLeaves(t *testing.T) {
	hold := make(chan struct{})
	v := visitBook(t, &logBook{})
	v.values("app", "label", "", `,"limit":1`)
	v.b.hold = hold
	v.b.forget()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	body := fmt.Sprintf(`{"lang":"logql","from":%d,"to":%d,"query":"{env=\"prod\"}","of":{"name":"detected_level","source":"metadata"}}`, fromMs, toMs)
	go func() {
		defer close(done)
		rc := &core.RequestCtx{Principal: core.LocalPrincipal, Scope: v.scope}
		r := httptest.NewRequest("POST", listValuesPath, strings.NewReader(body))
		v.a.prom.serveValuesOf(httptest.NewRecorder(), r.WithContext(context.WithValue(ctx, requestCtxKey{}, rc)))
	}()
	eventually(t, "the count began", func() bool { v.b.mu.Lock(); defer v.b.mu.Unlock(); return len(v.b.asked) == 1 })
	cancel()
	<-done
	eventually(t, "nothing runs", func() bool { return v.a.flights.waitingFor() == 0 })
	close(hold)
	v.want("the next one", listing(v.values("detected_level", "metadata", `{env="prod"}`, "")), "all: info=2520 error=180")
	v.read("both", "count", "count")
}

// Whatever is asked: what is called exact is so, a lower bound isn't above, and a whole list has everything.
func TestListsLogHonest(t *testing.T) {
	queries := []string{`{env=~".+"}`, `{env="test"}`, `{app!="a1",env="prod"}`, `{env=~".+"} | json | status="502"`, `{app="a0"} | detected_level="info" | json | shop!~"s1.*"`, `{env="none"}`}
	fields := [][2]string{{"app", "label"}, {"env", "label"}, {"detected_level", "metadata"}, {"status", "line"}, {"shop", "line"}, {"mix", "line"}, {"user", "line"}}
	for _, everyMs := range []int64{1000, 9000} {
		v := visitBook(t, &logBook{everyMs: everyMs})
		for _, q := range queries {
			for _, f := range fields {
				for _, more := range []string{"", `,"find":"s1"`, `,"only":["a0","s1","502"]`} {
					l := v.values(f[0], f[1], q, more)
					p, _ := logplan.Plan(logplan.Inputs{Query: q, StepMs: 1000})
					ms, _ := logplan.Matchers(q)
					sel := []string{}
					for _, m := range ms {
						if m.Label != f[0] || f[1] != "label" {
							sel = append(sel, m.Label+m.Op+strconv.Quote(m.Value))
						}
					}
					truth := map[string]int64{}
					for i := fromMs/everyMs + 1; i*everyMs <= toMs; i++ {
						x := shopLine(i)
						if x.passes("{"+strings.Join(sel, ",")+"}"+logplan.StagesWithout(p, f[0])) == nil {
							continue
						}
						truth[cmp.Or(x.labels[f[0]], x.meta[f[0]], x.fields[f[0]])]++
					}
					delete(truth, "")
					what := fmt.Sprintf("%s of %s%s each %d ms: %s", f[0], q, more, everyMs, listing(l))
					seen := map[string]bool{}
					for _, x := range l.Items {
						seen[x.Value] = true
						switch {
						case x.Count == nil && more != "" && more[2] == 'o' && l.Why != nil && !x.Checked: // it was asked for by name
						case x.Count == nil:
							t.Errorf("%s: no number", what)
						case x.Count.Is == api.ListCountIsExact && x.Count.N != truth[x.Value], x.Count.Is == api.ListCountIsAtLeast && x.Count.N > truth[x.Value]:
							t.Errorf("%s: %s is %d", what, x.Value, truth[x.Value])
						case x.Count.Is != api.ListCountIsExact && l.Why == nil:
							t.Errorf("%s: it doesn't say why", what)
						}
					}
					for x := range truth {
						if l.Listed == "all" && !seen[x] && (more == "" || more[2] == 'f' && strings.Contains(x, "s1")) {
							t.Errorf("%s: %s is missing", what, x)
						}
					}
				}
			}
		}
	}
}

func TestListsLogChecks(t *testing.T) {
	v := visitBook(t, &logBook{})
	const of = `,"of":{"name":"app","source":"label"}`
	for _, c := range []struct{ path, query, more, pointer, key string }{
		{listNamesPath, "", `,"what":"metrics"`, "/what", "field.range"},
		{listNamesPath, "", `,"what":"fields"`, "/query", "field.required"},
		{listNamesPath, "", `,"what":"labels","metric":"up"`, "/metric", "field.unexpected"},
		{listNamesPath, "", `,"what":"labels","matchers":[]`, "/matchers", "field.unexpected"},
		{listNamesPath, `rate({a="b"}[5m])`, `,"what":"labels"`, "/query", "logs.linesOnly"},
		{listNamesPath, `{a=~".*"}`, `,"what":"labels"`, "/query", "query.invalid"},
		{listNamesPath, `{a="\q"}`, `,"what":"labels"`, "/query", "query.invalid"},
		{listNamesPath, `{a=~"("}`, `,"what":"labels"`, "/query", "query.invalid"},
		{listValuesPath, "", ``, "/of", "field.required"},
		{listValuesPath, "", `,"of":{"name":"app"}`, "/of/source", "field.required"},
		{listValuesPath, "", `,"of":{"name":"app","source":"x"}`, "/of/source", "field.range"},
		{listValuesPath, "", `,"of":{"name":"app","source":"label","scope":"span"}`, "/of/scope", "field.unexpected"},
		{listValuesPath, "", `,"of":{"name":"x","source":"line"}`, "/query", "field.required"},
		{listValuesPath, "", of + `,"filters":[{"name":"1","value":"x"}]`, "/filters/0/name", "field.pattern"},
	} {
		wantError(t, c.query+c.more, v.post(c.path, c.query, c.more), 400, "invalid", c.pointer, c.key)
	}
	long := fmt.Sprintf(`{"lang":"logql","what":"fields","query":"{a=\"b\"}","from":1,"to":%d}`, 32*dayMs)
	wantError(t, "over 31 days", v.ask(v.a.prom.serveNames, listNamesPath, long), 400, "invalid", "/from", "range.too_long")
	v.read("nothing was read")
}
