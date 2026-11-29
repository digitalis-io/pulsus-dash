package gateway

import (
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/fakeharness"
)

const envProdFilters = `"filters":[{"name":"env","value":"prod"},{"name":"job","value":"shop/web"}]`

// #193 (T25-010): the four query routes take filters; the sent text carries them as equality
// matchers on every selector, and planned.expanded stays the substituted text.
func TestQueryRoutesApplyFilters(t *testing.T) {
	fake, url := fakeharness.Start(t)
	h := plannedGateway(t, url, fixedNow)
	s := &served{}
	const want = `sum(up{env="prod",job="shop/web"}) / up{a="1",env="prod",job="shop/web"}`
	rec := postJSON(h, rangePath, rangeBody(`sum(up) / up{a="1"}`, envProdFilters))
	if b := s.add(t, rec); rec.Code != 200 || b.Planned == nil || b.Planned.Query != want || b.Planned.Expanded != `sum(up) / up{a="1"}` {
		t.Errorf("range: %d %.300s", rec.Code, rec.Body.String())
	}
	rec = postJSON(h, instantPath, instantBody(`up`, envProdFilters))
	if b := s.add(t, rec); rec.Code != 200 || b.Planned == nil || b.Planned.Query != `up{env="prod",job="shop/web"}` {
		t.Errorf("instant: %d %.300s", rec.Code, rec.Body.String())
	}
	assertAuthority(t, fake, s)

	before := len(fake.Requests())
	wantError(t, "bad name", postJSON(h, rangePath, rangeBody(`up`, `"filters":[{"name":"a-b","value":"x"}]`)), 400, "invalid", "/filters/0/name", "field.pattern")
	wantError(t, "empty value", postJSON(h, instantPath, instantBody(`up`, `"filters":[{"name":"a","value":""}]`)), 400, "invalid", "/filters/0/value", "field.range")
	wantError(t, "unparsable", postJSON(h, rangePath, rangeBody(`up{`, envProdFilters)), 400, "invalid", "/filters", "query.invalid")
	if n := len(fake.Requests()) - before; n != 0 {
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
