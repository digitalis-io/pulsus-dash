package gateway

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
)

// expressionsFixture is the planner case of wire/fixtures/expressions/expand.json: queries A and B, the
// expression over them and the text the client expands it to (T07 §4.14 v1; the client's
// unit:expr-expand-line-comment reads the same case).
type expressionsFixture struct {
	Planner struct {
		A        string             `json:"A"`
		B        string             `json:"B"`
		Expr     string             `json:"expr"`
		Expanded string             `json:"expanded"`
		At       int64              `json:"at"`
		Values   map[string]float64 `json:"values"`
	} `json:"planner"`
}

// instantTranscript answers an instant query of exactly text with one series of value v.
func instantTranscript(name, text string, at int64, v float64) pulsusfake.Transcript {
	q := text
	body := fmt.Sprintf(`{"status":"success","data":{"resultType":"vector","result":[{"metric":{"instance":"a:9100"},"value":[%d,"%s"]}]}}`,
		at/1000, strconv.FormatFloat(v, 'g', -1, 64))
	return pulsusfake.Transcript{
		Name:       name,
		Provenance: pulsusfake.Provenance{Synthetic: "itest:planner-expressions: A, B and A / B as PulsusDB answers them"},
		Match:      pulsusfake.Match{Method: "POST", Paths: []string{"/api/v1/query"}, Query: &q},
		Response: pulsusfake.Response{Status: 200, Headers: map[string]string{"Content-Type": "application/json"},
			Body: json.RawMessage(body)},
	}
}

// itest:planner-expressions (SRF-030, T07 §4.14 v1, §0): queries A and B and the expression A / B
// return three result sets from three physical queries. The expression is sent as the client's
// expanded text, byte for byte (the BFF parses and rewrites none of it), and its value equals
// A / B within float tolerance.
func TestPlannerExpressions(t *testing.T) {
	raw, err := os.ReadFile("../../../wire/fixtures/expressions/expand.json") // #nosec G304 -- a fixed fixture path
	if err != nil {
		t.Fatal(err)
	}
	var fx expressionsFixture
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	p := fx.Planner
	a, b := p.Values["A"], p.Values["B"]
	fake := pulsusfake.New([]pulsusfake.Transcript{
		instantTranscript("expr-a", p.A, p.At, a),
		instantTranscript("expr-b", p.B, p.At, b),
		// What PulsusDB answers for the expanded text: its own A / B.
		instantTranscript("expr-ab", p.Expanded, p.At, a/b),
	}, pulsusfake.Options{})
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	h, _ := queryGateway(t, srv.URL, pulsusdb.Options{})

	values := map[string]float64{}
	for _, c := range []struct{ ref, text string }{{"A", p.A}, {"B", p.B}, {p.Expr, p.Expanded}} {
		body, err := json.Marshal(map[string]any{"query": c.text, "at": p.At})
		if err != nil {
			t.Fatal(err)
		}
		rec := postJSON(h, instantPath, string(body))
		if rec.Code != 200 {
			t.Fatalf("%s: %d %s", c.ref, rec.Code, rec.Body.String())
		}
		var r struct {
			Planned struct {
				Query string `json:"query"`
			} `json:"planned"`
			Frames []struct {
				Values []json.Number `json:"values"`
			} `json:"frames"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &r); err != nil {
			t.Fatalf("%s: %v", c.ref, err)
		}
		if r.Planned.Query != c.text {
			t.Errorf("%s: planned.query = %q, want %q", c.ref, r.Planned.Query, c.text)
		}
		if len(r.Frames) != 1 || len(r.Frames[0].Values) != 1 {
			t.Fatalf("%s: %d result sets, want one series of one sample: %s", c.ref, len(r.Frames), rec.Body.String())
		}
		v, err := r.Frames[0].Values[0].Float64()
		if err != nil {
			t.Fatalf("%s: %v", c.ref, err)
		}
		values[c.ref] = v
	}
	if got, want := values[p.Expr], values["A"]/values["B"]; math.Abs(got-want) > 1e-12*math.Abs(want) {
		t.Errorf("%s = %v, want A / B = %v", p.Expr, got, want)
	}
	reqs := fake.Requests()
	if len(reqs) != 3 {
		t.Fatalf("%d physical queries, want 3", len(reqs))
	}
	for i, want := range []string{p.A, p.B, p.Expanded} {
		if got := reqs[i].Form.Get("query"); got != want {
			t.Errorf("request %d query = %q, want %q byte for byte", i, got, want)
		}
		if reqs[i].Transcript == "" {
			t.Errorf("request %d matched no transcript", i)
		}
	}
}
