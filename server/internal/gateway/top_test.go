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

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/fakeharness"
)

// topOfBody is how an answer says that it was cut.
func topOfBody(t *testing.T, body []byte) string {
	t.Helper()
	var b struct {
		Planned struct {
			Top json.RawMessage `json:"top"`
		} `json:"planned"`
	}
	if err := json.Unmarshal(body, &b); err != nil {
		t.Fatal(err)
	}
	return string(b.Planned.Top)
}

// itest:top (T07-043): an answer is cut to its highest series, the text as it is written.
func TestTopRoute(t *testing.T) {
	fake, url := fakeharness.Start(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	rec := postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":10,"by":"mean"}`))
	if got := pods(rankedOf(t, "mean", rec)); rec.Code != 200 || !slices.Equal(got, podRange(1, 10)) {
		t.Errorf("mean: %d %v, want p01-p10", rec.Code, got)
	}
	total := len(pods(rankedOf(t, "all", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow)))))
	if got, want := topOfBody(t, rec.Body.Bytes()), `{"k":10,"by":"mean","series":`+leftPad(total)+`}`; got != want {
		t.Errorf("planned.top %s, want %s", got, want)
	}
	if q := lastQueries(fake, 0); q[0] != "pods_cpu" {
		t.Errorf("upstream %q", q)
	}
	rec = postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":1000,"by":"mean"}`))
	if got := topOfBody(t, rec.Body.Bytes()); got != "" || len(pods(rankedOf(t, "whole", rec))) != total {
		t.Errorf("a whole answer says %s", got)
	}
	wantError(t, "k", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":0,"by":"mean"}`)), 400, "invalid", "/top/k", "field.range")
	wantError(t, "by", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":1,"by":"sum"}`)), 400, "invalid", "/top/by", "field.range")
	wantError(t, "many", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":1,"by":"mean","many":{}}`)), 400, "invalid", "/top/many/series", "field.required")
	wantError(t, "keep", postJSON(h, rangePath, rankBody("pods_cpu", podsWindow, `"top":{"k":1,"by":"mean","keep":["x"]}`)), 400, "invalid", "/top/keep/0", "field.range")
}

// manySource is a source of 12 series w01 to w12 of 10 points, more than a client of 100 points takes:
// it answers each text by its form, and refuses those that hold one of refuse.
func manySource(t *testing.T, refuse ...string) (url string, asked func() []string) {
	t.Helper()
	var mu sync.Mutex
	var all []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		q := r.Form.Get("query")
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/api/v1/query_range" {
			_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
			return
		}
		mu.Lock()
		all = append(all, q)
		mu.Unlock()
		for _, no := range refuse {
			if strings.Contains(q, no) {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"status":"error","errorType":"execution","error":"query processing would load too many samples"}`))
				return
			}
		}
		if strings.Contains(q, "label_replace(") {
			var sides []string
			for _, x := range [][2]string{{"count", "12"}, {"highest", "12"}, {"average", "6.5"}, {"lowest", "1"}} {
				sides = append(sides, `{"metric":{"range":"`+x[0]+`"},"values":[[1767225600,"`+x[1]+`"]]}`)
			}
			_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"matrix","result":[` + strings.Join(sides, ",") + `]}}`))
			return
		}
		from, to := 1, 12
		if strings.Contains(q, "topk(") {
			from = 10
		}
		var b strings.Builder
		for i := from; i <= to; i++ {
			if i > from {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, `{"metric":{"pod":"p%02d"},"values":[`, i)
			for k := range 10 {
				if k > 0 {
					b.WriteByte(',')
				}
				fmt.Fprintf(&b, `[%d,"%d"]`, 1767225600+15*k, i)
			}
			b.WriteString("]}")
		}
		_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[%s]}}`, b.String())
	}))
	t.Cleanup(srv.Close)
	return srv.URL, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(all)
	}
}

// itest:top-many (T07-043): a source that doesn't give all series chooses the highest itself, the same
// ones for as long as the moment they are of is asked for, and by one read from then on.
func TestTopMany(t *testing.T) {
	const end = "1767225735000"
	set := "(w\n) and topk(3, avg_over_time(((w\n) <= +Inf)[135s:15s] @ 1767225735.000))"
	each := "topk(3, w\n)"
	for _, c := range []struct {
		name, query, top string
		refuse           []string
		asked            []string
		said             string
		pods             int
	}{
		{"the first time", "w", `"top":{"k":3,"by":"mean"}`, nil, []string{"w", set},
			`{"k":3,"by":"mean","series":10,"partial":true,"as_of":` + end + `}`, 3},
		{"known", "w", `"top":{"k":3,"by":"mean","many":{"series":10,"as_of":` + end + `}}`, nil, []string{set},
			`{"k":3,"by":"mean","series":10,"partial":true,"as_of":` + end + `}`, 3},
		{"the set of another moment", "w", `"top":{"k":3,"by":"max","many":{"series":10,"as_of":1767225000000}}`, nil,
			[]string{"(w\n) and topk(3, max_over_time(((w\n) <= +Inf)[135s:15s] @ 1767225000.000))"},
			`{"k":3,"by":"max","series":10,"partial":true,"as_of":1767225000000}`, 3},
		{"a set is refused", "w", `"top":{"k":3,"by":"mean"}`, []string{" @ "}, []string{"w", set, each},
			`{"k":3,"by":"mean","series":10,"partial":true}`, 3},
		{"known to be refused", "w", `"top":{"k":3,"by":"mean","many":{"series":10,"each_moment":true}}`, []string{" @ "}, []string{each},
			`{"k":3,"by":"mean","series":10,"partial":true}`, 3},
		{"those of another range", "w", `"top":{"k":3,"by":"mean","keep":[],"many":{"series":10,"as_of":` + end + `}}`, nil, []string{set},
			`{"k":3,"by":"mean","series":10,"partial":true,"as_of":` + end + `}`, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			url, asked := manySource(t, c.refuse...)
			h, _ := queryGateway(t, url, pulsusdb.Options{Limits: pulsusdb.Limits{MaxPoints: 100}})
			rec := postJSON(h, rangePath, rankBody(c.query, cappedSpan, c.top))
			if rec.Code != 200 {
				t.Fatalf("%d %.400s", rec.Code, rec.Body.String())
			}
			if got := asked(); !slices.Equal(got, c.asked) {
				t.Errorf("asked %q, want %q", got, c.asked)
			}
			if got := topOfBody(t, rec.Body.Bytes()); got != c.said {
				t.Errorf("planned.top %s, want %s", got, c.said)
			}
			if got := pods(rankedOf(t, c.name, rec)); len(got) != c.pods {
				t.Errorf("%v, want %d", got, c.pods)
			}
		})
	}
	// Refused whatever is asked: the source's own words, and nothing more is tried.
	url, asked := manySource(t, "w")
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	rec := postJSON(h, rangePath, rankBody("w", cappedSpan, `"top":{"k":3,"by":"mean"}`))
	if rec.Code != 422 || len(asked()) != 1 {
		t.Errorf("refused: %d after %q", rec.Code, asked())
	}
	// A body past the client's own limit is a source that doesn't give all series.
	url, asked = manySource(t)
	h, _ = queryGateway(t, url, pulsusdb.Options{Limits: pulsusdb.Limits{DataBody: 1500}})
	rec = postJSON(h, rangePath, rankBody("w", cappedSpan, `"top":{"k":3,"by":"mean"}`))
	if rec.Code != 200 || len(asked()) != 2 {
		t.Errorf("a large body: %d after %q: %.300s", rec.Code, asked(), rec.Body.String())
	}
	// A top of the text isn't ranked over a source that is known not to give its series.
	url, asked = manySource(t)
	h, _ = queryGateway(t, url, pulsusdb.Options{})
	rec = postJSON(h, rangePath, rankBody("topk(5, w)", cappedSpan, `"rank":"mean"`, `"top":{"k":3,"by":"mean","many":{"series":10,"as_of":`+end+`}}`))
	sameRank(t, "its own top", rankedOf(t, "its own top", rec).Planned.Rank, `{"applied":false,"by":"mean","reason":"too_many","series":10}`)
	if q := asked(); !slices.Equal(q, []string{"topk(5, w)"}) {
		t.Errorf("its own top: asked %q, want it as it is written", q)
	}
}
