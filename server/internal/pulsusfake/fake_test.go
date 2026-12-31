package pulsusfake

import (
	"context"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

func post(t *testing.T, base, path string, form url.Values) (*http.Response, string) {
	t.Helper()
	resp, err := http.PostForm(base+path, form)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	return resp, string(b)
}

// unit:fake-transcripts (test infrastructure).
func TestFakeTranscripts(t *testing.T) {
	if n := len(Default()); n != 65 {
		t.Fatalf("Default() has %d transcripts, want 65", n)
	}
	for _, tr := range Default() {
		if tr.Provenance.Captured == "" && tr.Provenance.Synthetic == "" {
			t.Errorf("%s has no provenance", tr.Name)
		}
	}
	f := New(Default(), Options{})
	srv := httptest.NewServer(f)
	defer srv.Close()

	// An exact query match beats a path-only transcript.
	resp, body := post(t, srv.URL, "/api/v1/query_range", url.Values{"query": {"topk(1000, up)"}})
	if resp.StatusCode != 200 || resp.Header.Get("X-Pulsus-Query-Id") != "fake-truncated-1" || !strings.Contains(body, "results truncated due to limit") {
		t.Errorf("truncated transcript: %d %q %s", resp.StatusCode, resp.Header.Get("X-Pulsus-Query-Id"), body)
	}
	resp, _ = post(t, srv.URL, "/api/v1/series", url.Values{"match[]": {"up"}})
	if resp.Header.Get("X-Pulsus-Query-Id") != "fake-series-1" {
		t.Errorf("path-only transcript: %q", resp.Header.Get("X-Pulsus-Query-Id"))
	}

	// Strict: an unmatched request is answered 404 and listed.
	f.Reset()
	resp, body = post(t, srv.URL, "/api/v1/query_range", url.Values{"query": {"unknown_metric"}, "start": {"0"}, "end": {"60"}, "step": {"15"}})
	if resp.StatusCode != 404 || body != `{"status":"error","errorType":"not_found","error":"pulsus-fake: unexpected request"}` {
		t.Errorf("unmatched: %d %s", resp.StatusCode, body)
	}
	if u := f.Unexpected(); len(u) != 1 || u[0].Path != "/api/v1/query_range" || u[0].Form.Get("query") != "unknown_metric" || u[0].Transcript != "" {
		t.Errorf("Unexpected() = %+v", u)
	}

	// The generator answers the same request on its grid.
	g := New(Default(), Options{Generate: true})
	gsrv := httptest.NewServer(g)
	defer gsrv.Close()
	resp, body = post(t, gsrv.URL, "/api/v1/query_range", url.Values{"query": {"unknown_metric"}, "start": {"0"}, "end": {"60"}, "step": {"15"}})
	var doc struct {
		Data struct {
			Result []struct {
				Metric map[string]string `json:"metric"`
				Values [][2]any          `json:"values"`
			} `json:"result"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(body), &doc); err != nil || resp.StatusCode != 200 {
		t.Fatalf("generated: %d %s %v", resp.StatusCode, body, err)
	}
	if len(doc.Data.Result) != 1 || doc.Data.Result[0].Metric["fake"] != "generated" || len(doc.Data.Result[0].Values) != 5 ||
		resp.Header.Get("X-Pulsus-Query-Id") != "fake-generated" {
		t.Errorf("generated body %s headers %v", body, resp.Header)
	} else {
		for i, p := range doc.Data.Result[0].Values {
			if p[0].(float64) != float64(i*15) {
				t.Errorf("generated point %d at %v, want %d", i, p[0], i*15)
			}
		}
	}
	if u := g.Unexpected(); len(u) != 0 {
		t.Errorf("generator Unexpected() = %+v", u)
	}
	if r := g.Requests(); len(r) != 1 || r[0].Transcript != "generated" {
		t.Errorf("generator Requests() = %+v", r)
	}
}

func TestFakeHangRecordsCancel(t *testing.T) {
	f := New(Default(), Options{})
	srv := httptest.NewServer(f)
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/api/v1/query_range",
		strings.NewReader(url.Values{"query": {"sum(hang_total)"}}.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	done := make(chan error, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}
		done <- err
	}()
	deadline := time.Now().Add(2 * time.Second)
	for len(f.Requests()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	t0 := time.Now()
	cancel()
	wctx, wcancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer wcancel()
	rec, err := f.WaitCancelled(wctx, "hang")
	if err != nil || !rec.Cancelled || rec.Completed || rec.CancelledAt.Sub(t0) > time.Second {
		t.Errorf("WaitCancelled = %+v, %v", rec, err)
	}
	if err := <-done; err == nil {
		t.Error("the cancelled request completed")
	}
}

// HangAfterBody (plan #68 D2): the body arrives, the response stays open, a cancel is recorded.
func TestFakeHangAfterBody(t *testing.T) {
	text := `{"status":"success","data":{"resultType":"matrix","result":[`
	ts := []Transcript{{Name: "stall", Provenance: Provenance{Synthetic: "x"},
		Match:    Match{Method: "POST", Paths: []string{"/api/v1/query_range"}},
		Response: Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"}, BodyText: &text, HangAfterBody: true}}}
	f := New(ts, Options{})
	srv := httptest.NewServer(f)
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/api/v1/query_range", strings.NewReader(""))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	buf := make([]byte, len(text))
	if _, err := io.ReadFull(resp.Body, buf); err != nil || string(buf) != text {
		t.Fatalf("body %q, %v", buf, err)
	}
	cancel()
	wctx, wcancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer wcancel()
	rec, err := f.WaitCancelled(wctx, "stall")
	if err != nil || !rec.Cancelled || rec.Completed {
		t.Errorf("WaitCancelled = %+v, %v", rec, err)
	}
}

func TestLoadRefuses(t *testing.T) {
	good := `{"name":"a","provenance":{"synthetic":"x"},"match":{"method":"GET","paths":["/a"]},"response":{"status":200,"headers":{},"body":{}}}`
	if ts, err := Load(fstest.MapFS{"a.json": {Data: []byte(good)}}); err != nil || len(ts) != 1 || ts[0].Name != "a" {
		t.Errorf("Load(good) = %v, %v", ts, err)
	}
	for name, fsys := range map[string]fstest.MapFS{
		"duplicate":     {"a.json": {Data: []byte(good)}, "b.json": {Data: []byte(good)}},
		"no provenance": {"a.json": {Data: []byte(strings.Replace(good, `{"synthetic":"x"}`, `{}`, 1))}},
		"bad json":      {"a.json": {Data: []byte(`{`)}},
	} {
		if _, err := Load(fsys); err == nil {
			t.Errorf("Load(%s) succeeded", name)
		}
	}
}

// unit:fake-transcripts (extended, #65 §3.3): match.form and response.body_text.
func TestFakeFormAndBodyText(t *testing.T) {
	text := "unexpected end of query at byte 8: expected '}'"
	ts := []Transcript{
		{Name: "form", Provenance: Provenance{Synthetic: "test"}, Match: Match{Method: "GET", Paths: []string{"/api/logs/v1/query_range"},
			Form: map[string]string{"limit": "11", "direction": "backward"}},
			Response: Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"}, Body: json.RawMessage(`{"ok":1}`)}},
		{Name: "text", Provenance: Provenance{Synthetic: "test"}, Match: Match{Method: "POST", Paths: []string{"/api/logs/v1/query_range"}},
			Response: Response{Status: 400, Headers: map[string]string{"Content-Type": "text/plain; charset=utf-8"}, BodyText: &text}},
	}
	f := New(ts, Options{})
	srv := httptest.NewServer(f)
	defer srv.Close()
	get := func(q url.Values) (*http.Response, string) {
		resp, err := http.Get(srv.URL + "/api/logs/v1/query_range?" + q.Encode())
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		b, _ := io.ReadAll(resp.Body)
		return resp, string(b)
	}
	if resp, body := get(url.Values{"limit": {"11"}, "direction": {"backward"}, "query": {"{a=\"b\"}"}}); resp.StatusCode != 200 || body != `{"ok":1}` {
		t.Errorf("form equal: %d %s", resp.StatusCode, body)
	}
	if resp, _ := get(url.Values{"limit": {"12"}, "direction": {"backward"}}); resp.StatusCode != 404 {
		t.Errorf("form differs: %d, want unexpected", resp.StatusCode)
	}
	if resp, _ := get(url.Values{"direction": {"backward"}}); resp.StatusCode != 404 {
		t.Errorf("form key missing: %d, want unexpected", resp.StatusCode)
	}
	resp, body := post(t, srv.URL, "/api/logs/v1/query_range", url.Values{"query": {"{a"}})
	if resp.StatusCode != 400 || body != text || resp.Header.Get("Content-Type") != "text/plain; charset=utf-8" {
		t.Errorf("body_text: %d %q %q", resp.StatusCode, resp.Header.Get("Content-Type"), body)
	}
	both := `{"name":"a","provenance":{"synthetic":"x"},"match":{"method":"GET","paths":["/a"]},` +
		`"response":{"status":200,"headers":{},"body":{},"body_text":"x"}}`
	if _, err := Load(fstest.MapFS{"a.json": {Data: []byte(both)}}); err == nil {
		t.Error("Load accepted a transcript with both body and body_text")
	}
	textOnly := strings.Replace(both, `"body":{},`, ``, 1)
	if ts, err := Load(fstest.MapFS{"a.json": {Data: []byte(textOnly)}}); err != nil || len(ts) != 1 || ts[0].Response.BodyText == nil {
		t.Errorf("Load(body_text only) = %v %v", ts, err)
	}
}

// ci:go-test max records: the oldest record is dropped, also while it is in flight.
func TestMaxRecords(t *testing.T) {
	q := func(s string) *string { return &s }
	ts := []Transcript{
		{Name: "hang", Provenance: Provenance{Synthetic: "test"}, Match: Match{Method: http.MethodPost, Paths: []string{"/api/v1/query_range"}, Query: q("hang")},
			Response: Response{Status: 200, Hang: true}},
		{Name: "ok", Provenance: Provenance{Synthetic: "test"}, Match: Match{Method: http.MethodPost, Paths: []string{"/api/v1/query_range"}, Query: q("ok")},
			Response: Response{Status: 200, Body: json.RawMessage(`{}`)}},
	}
	f := New(ts, Options{MaxRecords: 2})
	srv := httptest.NewServer(f)
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/api/v1/query_range",
		strings.NewReader(url.Values{"query": {"hang"}}.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	done := make(chan struct{})
	go func() {
		defer close(done)
		if resp, err := http.DefaultClient.Do(req); err == nil {
			_ = resp.Body.Close()
		}
	}()
	deadline := time.Now().Add(2 * time.Second)
	for len(f.Requests()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	post(t, srv.URL, "/api/v1/query_range", url.Values{"query": {"ok"}, "start": {"1"}})
	post(t, srv.URL, "/api/v1/query_range", url.Values{"query": {"ok"}, "start": {"2"}})
	cancel()
	<-done
	time.Sleep(20 * time.Millisecond) // the dropped record's goroutine records the cancel
	r := f.Requests()
	if len(r) != 2 || r[0].Transcript != "ok" || r[1].Transcript != "ok" || r[0].Form.Get("start") != "1" || r[1].Form.Get("start") != "2" {
		t.Errorf("Requests() = %+v, want the two ok records", r)
	}
}

// The generated wave (#304 §A.4) is a function of time only: two grids over the same times agree,
// the spike lands at its time only, and Labels name the series.
func TestGenerateWave(t *testing.T) {
	g := Generate{Fn: "wave", Labels: []map[string]string{{"team": "a"}, {"team": "b"}}, Spike: &Spike{AtS: 3600, Value: 1000}}
	body := func(start, end, step int) string {
		r := httptest.NewRequest(http.MethodPost, "/api/v1/query_range", strings.NewReader(
			fmt.Sprintf("query=x&start=%d&end=%d&step=%d", start, end, step)))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		_ = r.ParseForm()
		return generated(r, g)
	}
	whole := body(0, 7200, 15)
	for _, want := range []string{`{"metric":{"team":"a"},"values":[[0,"1"],[15,"1"]`, `[3600,"1001"]`, `{"metric":{"team":"b"},"values":[[0,"2"]`, `[3660,"1.1"]`} {
		if !strings.Contains(whole, want) {
			t.Errorf("body lacks %s: %.300s", want, whole)
		}
	}
	if part := body(3600, 3660, 15); !strings.Contains(part, `[[3600,"1001"],[3615,"1"],[3630,"1"],[3645,"1"],[3660,"1.1"]]`) {
		t.Errorf("a part differs from the whole: %s", part)
	}
}

// The generated ratio (#684): hour 0 of every 6 rises by 0.0007 a minute, hour 3 by 0.0003, the
// others are 0.
func TestGenerateRatio(t *testing.T) {
	g := Generate{Fn: "ratio", Series: 1}
	body := func(start, end int) string {
		r := httptest.NewRequest(http.MethodPost, "/api/v1/query_range", strings.NewReader(
			fmt.Sprintf("query=x&start=%d&end=%d&step=60", start, end)))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		_ = r.ParseForm()
		return generated(r, g)
	}
	for _, c := range []struct {
		start, end int
		want       string
	}{
		{21540, 21720, `[[21540,"0"],[21600,"0"],[21660,"0.0007"],[21720,"0.0014"]]`},
		{3540, 3660, `[[3540,"0.0413"],[3600,"0"],[3660,"0"]]`},
		{10800, 10920, `[[10800,"0"],[10860,"0.0003"],[10920,"0.0006"]]`},
	} {
		if got := body(c.start, c.end); !strings.Contains(got, `"values":`+c.want) {
			t.Errorf("%d–%d: %s, want values %s", c.start, c.end, got, c.want)
		}
	}
}

// The generated level (#811) is the one PulsusDB would answer a request of that length from; only
// fn "level" has rollups, and it needs them.
func TestGenerateLevel(t *testing.T) {
	g := Generate{Fn: "level", Series: 1, Rollups: [][2]int64{{3600, 60}, {86400, 720}, {604800, 7200}, {7776000, 86400}}}
	req := func(path, form string) *http.Request {
		r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(form))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		_ = r.ParseForm()
		return r
	}
	for _, c := range []struct {
		length int
		want   string
	}{{3599, "0"}, {3600, "60"}, {86399, "60"}, {86400, "720"}, {604800, "7200"}} {
		got := generated(req("/api/v1/query_range", fmt.Sprintf("query=x&start=1000&end=%d&step=%d", 1000+c.length, c.length)), g)
		if want := fmt.Sprintf(`"values":[[1000,%q],[%d,%q]]`, c.want, 1000+c.length, c.want); !strings.Contains(got, want) {
			t.Errorf("%d s: %s, want %s", c.length, got, want)
		}
	}
	if got := generated(req("/api/v1/query", "query=x&time=3660"), g); !strings.Contains(got, `"value":[3660,"0"]`) {
		t.Errorf("instant: %s, want 0", got)
	}

	load := func(generate string) error {
		_, err := Load(fstest.MapFS{"a.json": {Data: []byte(`{"name":"a","provenance":{"synthetic":"x"},"match":{"method":"POST","paths":["/api/v1/query_range"]},` +
			`"response":{"status":200,"headers":{},"generate":` + generate + `}}`)}})
		return err
	}
	if err := load(`{"fn":"level","rollups":[[3600,60],[86400,720]]}`); err != nil {
		t.Errorf("level with rollups: %v", err)
	}
	for _, bad := range []string{`{"fn":"wave","rollups":[[3600,60]]}`, `{"fn":"level"}`} {
		if err := load(bad); err == nil {
			t.Errorf("Load(%s) = nil, want an error", bad)
		}
	}
}

// An instant query on a generated transcript is a vector at the request's time (#450).
func TestGenerateVector(t *testing.T) {
	g := Generate{Fn: "wave", Series: 3}
	r := httptest.NewRequest(http.MethodPost, "/api/v1/query", strings.NewReader("query=x&time=3660"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	_ = r.ParseForm()
	want := `{"status":"success","data":{"resultType":"vector","result":[` +
		`{"metric":{"series":"0"},"value":[3660,"1.1"]},{"metric":{"series":"1"},"value":[3660,"2.1"]},` +
		`{"metric":{"series":"2"},"value":[3660,"3.1"]}]}}`
	if got := generated(r, g); got != want {
		t.Errorf("generated = %s, want %s", got, want)
	}
}

// ClipToGrid (#304): a range transcript answers only its samples on the request's grid, every
// other member kept.
func TestClipToGrid(t *testing.T) {
	body := []byte(`{"status":"success","warnings":["w"],"data":{"resultType":"matrix","result":[{"metric":{"a":"1"},"values":[[100,"1"],[115,"2"],[130,"3"],[200,"4"]]}]}}`)
	r := httptest.NewRequest(http.MethodPost, "/api/v1/query_range", strings.NewReader("query=x&start=115&end=145&step=15"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	_ = r.ParseForm()
	got := string(clipMatrix(r, body))
	if !strings.Contains(got, `"values":[[115,"2"],[130,"3"]]`) || !strings.Contains(got, `"warnings":["w"]`) {
		t.Errorf("clipped %s", got)
	}
	vec := []byte(`{"status":"success","data":{"resultType":"vector","result":[]}}`)
	if string(clipMatrix(r, vec)) != string(vec) {
		t.Error("a vector body changed")
	}
}

// flipWant is the flip formula of Flip's doc, computed here independently of the fake.
func flipWant(q string, i int, k int64, period int) float64 {
	h := fnv.New32a()
	_, _ = h.Write([]byte(q))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(strconv.Itoa(i)))
	hv := int64(h.Sum32() % uint32(period)) //nolint:gosec // period > 0
	return float64(((k + hv) / int64(period/2)) % 2)
}

// flipVector posts an instant query and returns its time echo and its values by series.
func flipVector(t *testing.T, base, q, at string) (map[string]string, map[string]float64) {
	t.Helper()
	resp, body := post(t, base, "/api/v1/query", url.Values{"query": {q}, "time": {at}})
	if resp.StatusCode != 200 {
		t.Fatalf("flip %q at %s: %d %s", q, at, resp.StatusCode, body)
	}
	var out struct {
		Status string `json:"status"`
		Data   struct {
			ResultType string `json:"resultType"`
			Result     []struct {
				Metric map[string]string `json:"metric"`
				Value  [2]any            `json:"value"`
			} `json:"result"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil || out.Status != "success" || out.Data.ResultType != "vector" {
		t.Fatalf("flip body %s: %v", body, err)
	}
	times, vals := map[string]string{}, map[string]float64{}
	for _, r := range out.Data.Result {
		s := r.Metric["series"]
		if len(r.Metric) != 1 || s == "" {
			t.Fatalf("flip metric %v, want only series", r.Metric)
		}
		ts, _ := r.Value[0].(float64)
		times[s] = strconv.FormatFloat(ts, 'f', -1, 64)
		vs, _ := r.Value[1].(string)
		v, err := strconv.ParseFloat(vs, 64)
		if err != nil {
			t.Fatalf("flip value %v: %v", r.Value[1], err)
		}
		vals[s] = v
	}
	return times, vals
}

// The flip generator (#591 §3.1): Series series, each value the formula of the query, series and
// tick, the time echoed.
func TestFlipValues(t *testing.T) {
	f := New(nil, Options{Generate: true, Flip: &Flip{Series: 3, Period: 4, IntervalS: 30}})
	srv := httptest.NewServer(f)
	defer srv.Close()
	const q = `up{bench="r7"}`
	for k := int64(0); k < 8; k++ {
		at := strconv.FormatInt(k*30, 10)
		times, vals := flipVector(t, srv.URL, q, at)
		if len(vals) != 3 {
			t.Fatalf("k %d: %d series, want 3", k, len(vals))
		}
		for i := range 3 {
			s := strconv.Itoa(i)
			if times[s] != at {
				t.Errorf("k %d series %s: time %s, want %s", k, s, times[s], at)
			}
			if want := flipWant(q, i, k, 4); vals[s] != want {
				t.Errorf("k %d series %s: value %v, want %v", k, s, vals[s], want)
			}
		}
	}
}

// The flip rate (#591, T16 §10): 2 % of the instances change value per tick.
func TestFlipRate(t *testing.T) {
	f := New(nil, Options{Generate: true, Flip: &Flip{Series: 25, Period: 100, IntervalS: 60}})
	srv := httptest.NewServer(f)
	defer srv.Close()
	const k = 29_000_000 // a tick of 2025
	changed, total := 0, 0
	for n := range 1000 {
		q := fmt.Sprintf(`up{bench="r%d"}`, n)
		_, a := flipVector(t, srv.URL, q, strconv.FormatInt(k*60, 10))
		_, b := flipVector(t, srv.URL, q, strconv.FormatInt((k+1)*60, 10))
		if len(a) != 25 || len(b) != 25 {
			t.Fatalf("%s: %d and %d series, want 25", q, len(a), len(b))
		}
		for s, v := range a {
			total++
			if b[s] != v {
				changed++
			}
		}
	}
	if pct := 100 * float64(changed) / float64(total); total != 25_000 || pct < 1.8 || pct > 2.2 {
		t.Errorf("%d of %d instances changed (%.2f %%), want 1.8–2.2 %%", changed, total, pct)
	}
}

// GenerateDelay (#591 §3.1): a generated answer waits for it; a request cancelled meanwhile is
// recorded Cancelled and gets no body.
func TestGenerateDelay(t *testing.T) {
	f := New(nil, Options{Generate: true, GenerateDelay: 50 * time.Millisecond})
	srv := httptest.NewServer(f)
	defer srv.Close()
	t0 := time.Now()
	resp, body := post(t, srv.URL, "/api/v1/query", url.Values{"query": {"up"}, "time": {"60"}})
	if el := time.Since(t0); resp.StatusCode != 200 || el < 50*time.Millisecond {
		t.Errorf("delayed answer %d after %v, want 200 after ≥ 50 ms (%s)", resp.StatusCode, el, body)
	}
	f.Reset()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/api/v1/query", strings.NewReader("query=up&time=60"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if r, err := http.DefaultClient.Do(req); err == nil {
		b, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		t.Errorf("the cancelled request got %d %q, want no answer", r.StatusCode, b)
	}
	wctx, wcancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer wcancel()
	rec, err := f.WaitCancelled(wctx, "generated")
	if err != nil || !rec.Cancelled || rec.Completed {
		t.Errorf("WaitCancelled = %+v, %v", rec, err)
	}
}

// The routes of traces are answered from the made-up ones, and refused without them; a transcript goes first.
func TestTraces(t *testing.T) {
	path := "/api/traces/v1/trace/" + tracegen.ID("typical")
	for _, on := range []bool{true, false} {
		f := New([]Transcript{{Name: "tags", Match: Match{Method: "GET", Paths: []string{"/api/traces/v1/tags"}}, Response: Response{Status: 200, Body: []byte(`{}`)}}}, Options{Traces: on})
		srv := httptest.NewServer(f)
		for p, want := range map[string]int{path: map[bool]int{true: 200, false: 404}[on], "/api/traces/v1/tags": 200} {
			resp, err := http.Get(srv.URL + p)
			if err != nil {
				t.Fatal(err)
			}
			b, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != want || p != path && string(b) != "{}" {
				t.Errorf("traces %v, %s: %d %.60s", on, p, resp.StatusCode, b)
			}
		}
		srv.Close()
	}
}
