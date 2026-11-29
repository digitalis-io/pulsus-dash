package gateway

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

const envProdFilters = `"filters":[{"name":"env","value":"prod"},{"name":"job","value":"shop/web"}]`

// #193 (T25-010): the four query routes take filters; the sent text carries them as equality
// matchers on every selector, and planned.expanded stays the substituted text.
func TestQueryRoutesApplyFilters(t *testing.T) {
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/query" {
			writeJSONBody(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
			return
		}
		writeJSONBody(w, emptyMatrix)
	})
	h := plannedGateway(t, up.URL, fixedNow)
	const want = `sum(up{env="prod",job="shop/web"}) / up{a="1",env="prod",job="shop/web"}`
	rec := postJSON(h, rangePath, rangeBody(`sum(up) / up{a="1"}`, envProdFilters))
	if b := planBodyOf(t, rec); rec.Code != 200 || b.Planned == nil || b.Planned.Query != want || b.Planned.Expanded != `sum(up) / up{a="1"}` {
		t.Errorf("range: %d %.300s", rec.Code, rec.Body.String())
	}
	rec = postJSON(h, instantPath, instantBody(`up`, envProdFilters))
	if b := planBodyOf(t, rec); rec.Code != 200 || b.Planned == nil || b.Planned.Query != `up{env="prod",job="shop/web"}` {
		t.Errorf("instant: %d %.300s", rec.Code, rec.Body.String())
	}
	var sent []string
	for _, r := range up.requests() {
		if r.Path == "/api/v1/query_range" || r.Path == "/api/v1/query" {
			sent = append(sent, r.Form.Get("query"))
		}
	}
	if !slices.Equal(sent, []string{want, `up{env="prod",job="shop/web"}`}) {
		t.Errorf("sent %q", sent)
	}

	up.reset()
	wantError(t, "bad name", postJSON(h, rangePath, rangeBody(`up`, `"filters":[{"name":"a-b","value":"x"}]`)), 400, "invalid", "/filters/0/name", "field.pattern")
	wantError(t, "empty value", postJSON(h, instantPath, instantBody(`up`, `"filters":[{"name":"a","value":""}]`)), 400, "invalid", "/filters/0/value", "field.range")
	wantError(t, "unparsable", postJSON(h, rangePath, rangeBody(`up{`, envProdFilters)), 400, "invalid", "/filters", "query.invalid")
	if n := countQueries(up); n != 0 {
		t.Errorf("refusals: %d upstream requests", n)
	}
}

func TestLogqlRoutesApplyFilters(t *testing.T) {
	up := planUpstream(t)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	rec := postJSON(h, logRangePath, logBody(`{app="x"} |= "a{b}"`, ","+envProdFilters))
	if rec.Code != 200 {
		t.Fatalf("range: %d %.300s", rec.Code, rec.Body.String())
	}
	rec = postJSON(h, logVolumePath, logBody(`{app="x"}`, ","+envProdFilters))
	if rec.Code != 200 {
		t.Fatalf("volume: %d %.300s", rec.Code, rec.Body.String())
	}
	var sent []string
	for _, r := range up.requests() {
		sent = append(sent, r.Form.Get("query"))
	}
	if len(sent) != 2 || sent[0] != `{app="x",env="prod",job="shop/web"} |= "a{b}"` ||
		!strings.Contains(sent[1], `{app="x",env="prod",job="shop/web"}`) {
		t.Errorf("sent %q", sent)
	}
	wantError(t, "bad name", postJSON(h, logRangePath, logBody(`{app="x"}`, `,"filters":[{"name":"9","value":"x"}]`)), 400, "invalid", "/filters/0/name", "field.pattern")
}

func countQueries(up *logUpstream) int {
	n := 0
	for _, r := range up.requests() {
		if r.Path == "/api/v1/query_range" || r.Path == "/api/v1/query" {
			n++
		}
	}
	return n
}
