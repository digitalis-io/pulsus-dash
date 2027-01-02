package gateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// topSeries is one series of a made-up source: a point for each of its values, none for "".
type topSeries struct {
	pod, le string
	values  []string
}

// topSource is a source that answers each text as of does; a status other than 200 is a refusal, 0 no answer until the request ends.
func topSource(t *testing.T, of func(query string) (int, []topSeries)) (url string, asked func() []string) {
	t.Helper()
	var mu sync.Mutex
	var all []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/api/v1/query_range" {
			_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
			return
		}
		q := r.Form.Get("query")
		mu.Lock()
		all = append(all, q)
		mu.Unlock()
		status, ss := of(q)
		switch status {
		case 0:
			<-r.Context().Done()
			return
		case http.StatusOK:
		default:
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"status":"error","errorType":"execution","error":"query processing would load too many samples"}`))
			return
		}
		var out []string
		for _, s := range ss {
			var points []string
			for i, v := range s.values {
				if v != "" {
					points = append(points, fmt.Sprintf(`[%d,%q]`, 1767225600+15*i, v))
				}
			}
			le := ""
			if s.le != "" {
				le = fmt.Sprintf(`,"le":%q`, s.le)
			}
			out = append(out, fmt.Sprintf(`{"metric":{"pod":%q%s},"values":[%s]}`, s.pod, le, strings.Join(points, ",")))
		}
		_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[%s]}}`, strings.Join(out, ","))
	}))
	t.Cleanup(srv.Close)
	return srv.URL, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(all)
	}
}

func steady(v string) []string { return slices.Repeat([]string{v}, 10) }

// changing is a top 3 chosen at each of 10 moments: two steady series and another one at each.
func changing() []topSeries {
	ss := []topSeries{{pod: "a", values: steady("50")}, {pod: "b", values: steady("50")}}
	for i := range 10 {
		v := make([]string, 10)
		v[i] = "100"
		ss = append(ss, topSeries{pod: fmt.Sprintf("x%d", i), values: v})
	}
	return ss
}

// itest:top-each (T07-043): what a top chose for each moment isn't cut by an average over all of them, which would leave moments without a line.
func TestTopEachMoment(t *testing.T) {
	url, _ := topSource(t, func(q string) (int, []topSeries) {
		switch {
		case strings.Contains(q, " @ "):
			return 422, nil
		case strings.Contains(q, "topk("):
			return 200, changing()
		}
		ss := make([]topSeries, 13)
		for i := range ss {
			ss[i] = topSeries{pod: fmt.Sprintf("p%02d", i), values: steady("1")}
		}
		return 200, ss
	})
	h, _ := queryGateway(t, url, pulsusdb.Options{Limits: pulsusdb.Limits{MaxPoints: 125}})
	for name, c := range map[string]struct{ query, want string }{
		"the source's choice": {"w", `{"k":3,"by":"mean","series":12,"partial":true}`},
		"a top of the text":   {"topk(3, w)", ""},
	} {
		rec := postJSON(h, rangePath, rankBody(c.query, cappedSpan, `"top":{"k":3,"by":"mean"}`))
		if got := pods(rankedOf(t, name, rec)); len(got) != 12 {
			t.Errorf("%s: %v, want all 12 that were there at some moment", name, got)
		}
		if got := topOfBody(t, rec.Body.Bytes()); got != c.want {
			t.Errorf("%s: planned.top %s, want %s", name, got, c.want)
		}
	}
	// A top of the text whose lines of all moments are too many for the source: what came, as a part, and no average is asked for.
	url, asked := topSource(t, func(q string) (int, []topSeries) {
		if strings.Contains(q, " @ ") {
			return 200, changing()[2:5]
		}
		return 200, changing()
	})
	h, _ = queryGateway(t, url, pulsusdb.Options{Limits: pulsusdb.Limits{MaxPoints: 100}})
	cut := postJSON(h, rangePath, rankBody("topk(3, w)", cappedSpan, `"top":{"k":3,"by":"mean"}`))
	if got := pods(rankedOf(t, "a part", cut)); len(got) != 10 || got[0] != "a" {
		t.Errorf("a part: %v, want the 10 that came", got)
	}
	if got, want := topOfBody(t, cut.Body.Bytes()), `{"k":3,"by":"mean","series":10,"partial":true}`; got != want {
		t.Errorf("a part: planned.top %s, want %s", got, want)
	}
	if q := asked(); !slices.Equal(q, []string{"topk(3, w)"}) {
		t.Errorf("a part: asked %q", q)
	}
	// More than can be drawn: those that were among them the most often, and it is said of how many.
	many := changing()[:2]
	for i := range 700 {
		v := make([]string, 10)
		v[i%10] = "100"
		many = append(many, topSeries{pod: fmt.Sprintf("y%03d", i), values: v})
	}
	url, _ = topSource(t, func(string) (int, []topSeries) { return 200, many })
	h, _ = queryGateway(t, url, pulsusdb.Options{})
	rec := postJSON(h, rangePath, rankBody("topk(3, w)", cappedSpan, `"top":{"k":3,"by":"mean"}`))
	if got := pods(rankedOf(t, "many", rec)); len(got) != 500 || got[0] != "a" || got[1] != "b" {
		t.Errorf("%d series, the first %.3v, want 500 with a and b", len(got), got)
	}
	if got, want := topOfBody(t, rec.Body.Bytes()), `{"k":500,"by":"mean","series":702,"chosen":702}`; got != want {
		t.Errorf("planned.top %s, want %s", got, want)
	}
}

// itest:top-own (T07-043): a top of the text is cut at its own end, and one that can't be ranked isn't read whole again.
func TestTopOfOwnTop(t *testing.T) {
	ss := make([]topSeries, 12)
	for i := range ss {
		ss[i] = topSeries{pod: fmt.Sprintf("p%02d", i), values: steady(fmt.Sprint(i))}
	}
	url, asked := topSource(t, func(q string) (int, []topSeries) {
		if strings.Contains(q, "topk(5") {
			return 200, ss[7:]
		}
		return 200, ss
	})
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	for query, want := range map[string]struct {
		pods []string
		top  string
	}{
		"bottomk(5, w)": {[]string{"p00", "p01", "p02"}, `{"k":3,"by":"mean","series":5}`},
		"topk(5, w)":    {[]string{"p09", "p10", "p11"}, `{"k":3,"by":"mean","series":5}`},
		// The sign turns the order of what shows round, not what the top is of.
		"-bottomk(5, w)": {[]string{"p00", "p01", "p02"}, `{"k":3,"by":"mean","series":5}`},
	} {
		rec := postJSON(h, rangePath, rankBody(query, cappedSpan, `"rank":"mean"`, `"top":{"k":3,"by":"mean"}`))
		if got := pods(rankedOf(t, query, rec)); !slices.Equal(got, want.pods) {
			t.Errorf("%s: %v, want %v", query, got, want.pods)
		}
		if got := topOfBody(t, rec.Body.Bytes()); got != want.top {
			t.Errorf("%s: planned.top %s, want %s", query, got, want.top)
		}
	}
	// What is in it is too large to be ranked: it runs as it is written.
	was := len(asked())
	h, _ = queryGateway(t, url, pulsusdb.Options{Limits: pulsusdb.Limits{DataBody: 2200}})
	rec := postJSON(h, rangePath, rankBody("topk(5, w)", cappedSpan, `"rank":"mean"`, `"top":{"k":9,"by":"mean"}`))
	if rec.Code != 200 {
		t.Fatalf("a large inside: %d %.300s", rec.Code, rec.Body.String())
	}
	if got := len(pods(rankedOf(t, "a large inside", rec))); got != 5 {
		t.Errorf("a large inside: %d series, want 5", got)
	}
	if q := asked()[was:]; !slices.Equal(q, []string{"w", "topk(5, w)"}) {
		t.Errorf("a large inside: asked %q", q)
	}
	// Known from then on.
	was = len(asked())
	rec = postJSON(h, rangePath, rankBody("topk(5, w)", cappedSpan, `"rank":"mean"`, `"top":{"k":9,"by":"mean","many":{"series":4}}`))
	sameRank(t, "known", rankedOf(t, "known", rec).Planned.Rank, `{"applied":false,"by":"mean","reason":"too_many","series":4}`)
	if q := asked()[was:]; !slices.Equal(q, []string{"topk(5, w)"}) {
		t.Errorf("known: asked %q", q)
	}
}

// itest:top-buckets (T07-043): the buckets of a histogram are one picture, given whole when they are asked for so.
func TestTopBuckets(t *testing.T) {
	var ss []topSeries
	for p := range 10 {
		for i, le := range []string{"0.1", "1", "+Inf"} {
			ss = append(ss, topSeries{pod: fmt.Sprintf("p%d", p), le: le, values: steady(fmt.Sprint(i + 1))})
		}
	}
	for name, c := range map[string]struct {
		more []topSeries
		top  string
		want int
	}{
		"as a picture":   {nil, `"top":{"k":5,"by":"mean","buckets":true}`, 30},
		"as lines":       {nil, `"top":{"k":5,"by":"mean"}`, 5},
		"not only those": {[]topSeries{{pod: "sum", values: steady("9")}}, `"top":{"k":5,"by":"mean","buckets":true}`, 5},
		"not a number":   {[]topSeries{{pod: "x", le: "much", values: steady("9")}}, `"top":{"k":5,"by":"mean","buckets":true}`, 5},
	} {
		url, _ := topSource(t, func(string) (int, []topSeries) { return 200, append(slices.Clone(ss), c.more...) })
		h, _ := queryGateway(t, url, pulsusdb.Options{})
		rec := postJSON(h, rangePath, rankBody("rate(x_bucket[5m])", cappedSpan, c.top))
		if rec.Code != 200 {
			t.Fatalf("%s: %d %.300s", name, rec.Code, rec.Body.String())
		}
		if got := len(rankedOf(t, name, rec).Frames); got != c.want {
			t.Errorf("%s: %d series, want %d", name, got, c.want)
		}
		if cut := topOfBody(t, rec.Body.Bytes()) != ""; cut != (c.want == 5) {
			t.Errorf("%s: says it was cut: %v", name, cut)
		}
	}
}

// itest:top-time (T07-043): the source's choice has a time of its own, and when that is over too the error says that the source doesn't give all series.
func TestTopTime(t *testing.T) {
	ss := make([]topSeries, 12)
	for i := range ss {
		ss[i] = topSeries{pod: fmt.Sprintf("p%02d", i), values: steady("1")}
	}
	ends := false
	url, _ := topSource(t, func(q string) (int, []topSeries) {
		if !strings.Contains(q, "topk(") {
			time.Sleep(1200 * time.Millisecond)
			return 200, ss
		}
		if ends {
			return 0, nil
		}
		time.Sleep(1200 * time.Millisecond)
		return 200, ss[:3]
	})
	h, _ := queryGateway(t, url, pulsusdb.Options{Limits: pulsusdb.Limits{MaxPoints: 100}})
	body := rankBody("w", cappedSpan, `"timeout_ms":2000`, `"top":{"k":3,"by":"mean"}`)
	if rec := postJSON(h, rangePath, body); rec.Code != 200 {
		t.Fatalf("%d %.300s", rec.Code, rec.Body.String())
	}
	ends = true
	rec := postJSON(h, rangePath, body)
	var b struct {
		Error struct {
			Code string                     `json:"code"`
			Hint map[string]json.RawMessage `json:"hint"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	if rec.Code != 504 || string(b.Error.Hint["many"]) != `{"series":10}` {
		t.Errorf("%d %.300s, want a 504 that says many", rec.Code, rec.Body.String())
	}
}
