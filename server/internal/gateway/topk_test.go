package gateway

import (
	"encoding/json"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/fakeharness"
)

// The windows of the stable top-k cases (plan #543 §5): 6 h at 60 s (361 points) for the pods,
// 10 points and 3 points at 15 s for the cap and the collision.
const (
	podsWindow = `"from":1767225600000,"to":1767247200000,"width_px":1200,"step_ms":60000`
	cappedSpan  = `"from":1767225600000,"to":1767225735000,"width_px":1200,"step_ms":15000`
	tinyWindow = `"from":1767225600000,"to":1767225630000,"width_px":1200,"step_ms":15000`
)

// rankBody is a ranked range body: the query, the window, then the members.
func rankBody(query, window string, extra ...string) string {
	return `{"query":` + jsonString(query) + `,` + window + strings.Join(append([]string{""}, extra...), ",") + `}`
}

// rankedJSON is what the stable top-k cases read of a JSON range body.
type rankedJSON struct {
	Planned *struct {
		Query string          `json:"query"`
		Rank  json.RawMessage `json:"rank"`
	} `json:"planned"`
	Frames []struct {
		Labels map[string]string `json:"labels"`
		Values []json.RawMessage `json:"values"`
	} `json:"frames"`
	Error *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Planned *struct {
			Query string          `json:"query"`
			Rank  json.RawMessage `json:"rank"`
		} `json:"planned"`
	} `json:"error"`
}

func rankedOf(t *testing.T, what string, rec *httptest.ResponseRecorder) rankedJSON {
	t.Helper()
	var b rankedJSON
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatalf("%s: %d %.300q: %v", what, rec.Code, rec.Body.String(), err)
	}
	return b
}

// sameRank compares a wire rank with want, both as JSON objects.
func sameRank(t *testing.T, what string, got json.RawMessage, want string) {
	t.Helper()
	var g, w map[string]any
	if len(got) == 0 {
		t.Errorf("%s: no rank, want %s", what, want)
		return
	}
	if err := json.Unmarshal(got, &g); err != nil {
		t.Fatalf("%s: rank %s: %v", what, got, err)
	}
	if err := json.Unmarshal([]byte(want), &w); err != nil {
		t.Fatal(err)
	}
	if !sameJSONObject(g, w) {
		t.Errorf("%s: rank %s, want %s", what, got, want)
	}
}

func sameJSONObject(a, b map[string]any) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return string(x) == string(y)
}

// pods are the frames' pod labels, in order.
func pods(b rankedJSON) []string {
	var out []string
	for _, f := range b.Frames {
		out = append(out, f.Labels["pod"])
	}
	return out
}

func podRange(from, to int) []string {
	var out []string
	for i := from; i <= to; i++ {
		out = append(out, "p"+leftPad(i))
	}
	return out
}

func leftPad(i int) string {
	s := strconv.Itoa(i)
	if len(s) < 2 {
		return "0" + s
	}
	return s
}

// lastQueries are the upstream query texts the fake received after the first `skip` requests.
func lastQueries(fake *pulsusfake.Fake, skip int) []string {
	var out []string
	for _, r := range fake.Requests()[skip:] {
		if r.Path == "/api/v1/query_range" {
			out = append(out, r.Form.Get("query"))
		}
	}
	return out
}

// itest:stable-topk (SRF-079 AC 1, 2; T06-029): a ranked request reads X and keeps one set.
func TestStableTopKRoute(t *testing.T) {
	fake, url := fakeharness.Start(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	s := &served{}

	rec := postJSON(h, rangePath, rankBody("topk(10, pods_cpu)", podsWindow, `"rank":"mean"`))
	b := rankedOf(t, "mean", rec)
	if rec.Code != 200 || b.Planned == nil {
		t.Fatalf("mean: %d %.300s", rec.Code, rec.Body.String())
	}
	s.add(t, rec)
	if q := lastQueries(fake, 0); !slices.Equal(q, []string{"pods_cpu"}) {
		t.Errorf("mean: upstream %q, want pods_cpu", q)
	}
	if got := pods(b); !slices.Equal(got, podRange(1, 10)) {
		t.Errorf("mean: frames %v, want p01-p10", got)
	}
	for _, f := range b.Frames {
		if len(f.Values) != 361 {
			t.Errorf("mean: %s has %d points, want 361", f.Labels["pod"], len(f.Values))
		}
	}
	sameRank(t, "mean", b.Planned.Rank, `{"applied":true,"op":"topk","k":10,"by":"mean"}`)

	rec = postJSON(h, rangePath, rankBody("topk(10, pods_cpu)", podsWindow, `"rank":"max"`))
	b = rankedOf(t, "max", rec)
	s.add(t, rec)
	if got := pods(b); rec.Code != 200 || !slices.Equal(got, podRange(11, 20)) {
		t.Errorf("max: %d frames %v, want p11-p20", rec.Code, got)
	}

	// rank_finite (#549): accepted; the pods are finite, so max keeps the same set.
	rec = postJSON(h, rangePath, rankBody("topk(10, pods_cpu)", podsWindow, `"rank":"max"`, `"rank_finite":true`))
	b = rankedOf(t, "max finite", rec)
	s.add(t, rec)
	if got := pods(b); rec.Code != 200 || !slices.Equal(got, podRange(11, 20)) {
		t.Errorf("max finite: %d frames %v, want p11-p20", rec.Code, got)
	}

	// No rank: the text as written, the per-step frames.
	n := len(fake.Requests())
	rec = postJSON(h, rangePath, rankBody("topk(10, pods_cpu)", podsWindow))
	b = rankedOf(t, "per step", rec)
	s.add(t, rec)
	if q := lastQueries(fake, n); !slices.Equal(q, []string{"topk(10, pods_cpu)"}) {
		t.Errorf("per step: upstream %q", q)
	}
	if got := pods(b); rec.Code != 200 || len(got) != 20 || b.Planned == nil || b.Planned.Rank != nil {
		t.Errorf("per step: %d %d frames, rank %s", rec.Code, len(got), b.Planned.Rank)
	}

	// DSF: the same set.
	rec = serveDSF(t, h, rankBody("topk(10, pods_cpu)", podsWindow, `"rank":"mean"`))
	part := onePart(t, "dsf", readDSF(t, "dsf", rec))
	var dsf []string
	for _, ser := range part.Series {
		for _, l := range ser.Labels {
			if l[0] == "pod" {
				dsf = append(dsf, l[1])
			}
		}
	}
	if !slices.Equal(dsf, podRange(1, 10)) || part.Planned == nil || !strings.Contains(*part.Planned, `"rank":{"applied":true`) {
		t.Errorf("dsf: %v planned %v", dsf, part.Planned)
	}
	s.planned = append(s.planned, "pods_cpu")

	// A bad statistic, and rank on the instant route: refused before any I/O.
	n = len(fake.Requests())
	wantError(t, "avg", postJSON(h, rangePath, rankBody("topk(10, pods_cpu)", podsWindow, `"rank":"avg"`)), 400, "invalid", "/rank", "field.range")
	wantError(t, "instant", postJSON(h, instantPath, instantBody("topk(10, pods_cpu)", `"rank":"mean"`)), 400, "invalid", "/rank", "field.unknown")
	if len(fake.Requests()) != n {
		t.Errorf("refusals sent %d requests", len(fake.Requests())-n)
	}

	// A read that ends mid-stream: the error envelope with the plan, nothing streamed.
	rec = postJSON(h, rangePath, rankBody("topk(10, pods_cut)", podsWindow, `"rank":"mean"`))
	b = rankedOf(t, "cut", rec)
	if rec.Code == 200 || b.Error == nil || b.Error.Planned == nil || b.Error.Planned.Query != "pods_cut" {
		t.Errorf("cut: %d %.300s", rec.Code, rec.Body.String())
	}
	s.planned = append(s.planned, "pods_cut")
	assertAuthority(t, fake, s)
}

// itest:stable-topk-collide: a name-dropping wrap over the kept set, merged or PromQL's error.
func TestStableTopKCollide(t *testing.T) {
	fake, url := fakeharness.Start(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	sel := `{__name__=~"m1|m2"}`
	rec := postJSON(h, rangePath, rankBody("topk(1, "+sel+") + 1", tinyWindow, `"rank":"mean"`))
	b := rankedOf(t, "k1", rec)
	if rec.Code != 200 || len(b.Frames) != 1 || b.Frames[0].Labels["j"] != "x" || len(b.Frames[0].Labels) != 1 {
		t.Fatalf("k1: %d %.400s", rec.Code, rec.Body.String())
	}
	for i, v := range b.Frames[0].Values {
		if string(v) != "6" {
			t.Errorf("k1: point %d = %s, want 6", i, v)
		}
	}
	sameRank(t, "k1", b.Planned.Rank, `{"applied":true,"op":"topk","k":1,"by":"mean"}`)
	if q := lastQueries(fake, 0); !slices.Equal(q, []string{sel}) {
		t.Errorf("k1: upstream %q", q)
	}
	rec = postJSON(h, rangePath, rankBody("topk(2, "+sel+") + 1", tinyWindow, `"rank":"mean"`))
	b = rankedOf(t, "k2", rec)
	if rec.Code != 422 || b.Error == nil || b.Error.Code != "too_broad" || b.Error.Message != "vector cannot contain metrics with the same labelset" ||
		b.Error.Planned == nil || b.Error.Planned.Query != sel {
		t.Errorf("k2: %d %.400s", rec.Code, rec.Body.String())
	}
}

// itest:stable-topk-cap: a capped read of X falls back to the per-step text.
func TestStableTopKCap(t *testing.T) {
	fake, url := fakeharness.Start(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{Limits: pulsusdb.Limits{MaxPoints: 100}})
	rec := postJSON(h, rangePath, rankBody("topk(1, w)", cappedSpan, `"rank":"mean"`))
	b := rankedOf(t, "cap", rec)
	if rec.Code != 200 || b.Planned == nil {
		t.Fatalf("cap: %d %.300s", rec.Code, rec.Body.String())
	}
	if q := lastQueries(fake, 0); !slices.Equal(q, []string{"w", "topk(1, w)"}) {
		t.Errorf("cap: upstream %q, want w then topk(1, w)", q)
	}
	if b.Planned.Query != "topk(1, w)" {
		t.Errorf("cap: planned.query %q", b.Planned.Query)
	}
	sameRank(t, "cap", b.Planned.Rank, `{"applied":false,"by":"mean","reason":"too_many","series":10}`)
	if len(b.Frames) != 10 {
		t.Errorf("cap: %d frames, want the 10 per-step frames", len(b.Frames))
	}
	for _, f := range b.Frames {
		if f.Labels["w"] == "w12" {
			t.Errorf("cap: w12 shown as top")
		}
	}
}

// itest:stable-topk-decline: an unrankable k or shape is sent as written and says why.
func TestStableTopKDecline(t *testing.T) {
	fake, url := fakeharness.Start(t)
	h, _ := queryGateway(t, url, pulsusdb.Options{})
	s := &served{}
	for _, c := range []struct{ q, reason string }{{"topk(1001, pods_cpu)", "k"}, {"topk(10, pods_cpu) > 3", "shape"}} {
		rec := postJSON(h, rangePath, rankBody(c.q, podsWindow, `"rank":"mean"`))
		b := rankedOf(t, c.q, rec)
		if rec.Code != 200 || b.Planned == nil || b.Planned.Query != c.q {
			t.Fatalf("%s: %d %.300s", c.q, rec.Code, rec.Body.String())
		}
		sameRank(t, c.q, b.Planned.Rank, `{"applied":false,"by":"mean","reason":"`+c.reason+`"}`)
		s.add(t, rec)
	}
	assertAuthority(t, fake, s)
}
