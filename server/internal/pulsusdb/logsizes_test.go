package pulsusdb

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// itest:log-begin (T07-042): what is asked of the two routes, and answers that aren't as they should be.
func TestLogSizesAndLabelNumbers(t *testing.T) {
	body := ""
	var got url.Values
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.URL.Query()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	c, rc := New(Options{}), &core.RequestCtx{Scope: core.FullTenantScope(), Tenant: core.TenantCtx{Binding: core.TenantBinding{DatasourceURL: srv.URL, Kind: "pulsusdb"}}}
	vector := func(series string) string {
		return `{"status":"success","data":{"resultType":"vector","result":[` + series + `],"stats":{}}}`
	}
	body = vector(`{"metric":{"a":"x"},"value":[1,"5"]},{"metric":{"a":"y"},"value":[1,"2"]},{"metric":{},"value":[1,"9"]},{"metric":{"a":"z"},"value":[1,"NaN"]}`)
	x, err := c.LogSizes(t.Context(), rc, LogSizesQuery{Selector: `{a=~".+"}`, By: "a", StartMs: 1, EndMs: 2})
	if err != nil || x.Total != 7 || len(x.Of) != 2 || x.Of["x"] != 5 || got.Get("targetLabels") != "a" || got.Get("end") != nsParam(2_000_000) || got.Has("aggregateBy") {
		t.Errorf("%+v %v %v", x, err, got)
	}
	body = vector(`{"metric":{"a":""},"value":[1,"7"]},{"metric":{"b":""},"value":[1,"3"]}`)
	if x, err = c.LogSizes(t.Context(), rc, LogSizesQuery{Selector: `{a=~".+", b=~".*"}`, EndMs: 2}); err != nil || x.Of["a"] != 7 || x.Of["b"] != 3 || got.Get("aggregateBy") != "labels" {
		t.Errorf("%+v %v %v", x, err, got)
	}
	for text, want := range map[string]string{
		`{"detectedLabels":[{"label":"a","cardinality":3,"more":[1]},{"cardinality":2}],"x":1}`: "[{a 3}]", `{"detectedLabels":[]}`: "[]",
		`{"detectedLabels":[{"label":"a","cardinality":-3}]}`: "error", `{"detectedLabels":{}}`: "error", `{"data":[]}`: "error",
	} {
		body = text
		ls, err := c.LogLabelNumbers(t.Context(), rc, LogMatchQuery{EndNs: 1})
		said := fmt.Sprint(ls)
		if err != nil {
			said = "error"
		}
		if said != want {
			t.Errorf("%s: %s %v", text, said, err)
		}
	}
}
