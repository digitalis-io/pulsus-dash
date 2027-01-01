//go:build itest

package pulsusdb

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// itest:logql-count (T09-027): the counts that the client writes, asked of a real deployment, over the lines of one minute: lines
// that can't be read are counted, lines without a number are left out of an average, which is exact, and neither is an error.
// Seven small reads; skipped unless DASH_CONTRACT_PULSUSDB_URL and DASH_CONTRACT_LOGQL_SELECTOR are set. No line is shown.
func TestLogCountContract(t *testing.T) {
	base, sel := os.Getenv("DASH_CONTRACT_PULSUSDB_URL"), os.Getenv("DASH_CONTRACT_LOGQL_SELECTOR")
	if base == "" || sel == "" {
		t.Skip("DASH_CONTRACT_PULSUSDB_URL or DASH_CONTRACT_LOGQL_SELECTOR is not set")
	}
	raw, err := os.ReadFile("../../../wire/fixtures/logql/counts.json")
	if err != nil {
		t.Fatal(err)
	}
	var texts map[string]string
	if err := json.Unmarshal(raw, &texts); err != nil {
		t.Fatal(err)
	}
	b := testBinding(base)
	b.ScopeOrgID = os.Getenv("DASH_CONTRACT_PULSUSDB_ORG")
	b.CredentialsRef = os.Getenv("DASH_CONTRACT_PULSUSDB_CREDENTIALS_REF")
	c, rc := New(Options{}), rcFor(b)
	end := time.Now().Add(-2 * time.Minute).Truncate(time.Minute)
	page, err := rawLogQuery(ctxWithin(t, 30*time.Second), c, rc, logForm(sel, end.Add(-time.Minute).UnixNano(), end.UnixNano(), 5000, "backward", nsParam))
	if err != nil || page.status != http.StatusOK {
		t.Fatalf("lines: status %d, %v", page.status, err)
	}
	all := len(page.entries)
	n := regexp.MustCompile(`[0-9]+[a-z]?`)
	var numbers []float64
	odd := 0
	sum, most := 0.0, 0.0
	for _, e := range page.entries {
		m := n.FindString(e.Line)
		v, err := strconv.ParseFloat(m, 64)
		switch {
		case m == "":
		case err != nil:
			odd++
		default:
			numbers = append(numbers, v)
			sum += v
			most = max(most, v)
		}
	}
	t.Logf("%d lines, %d with a number, %d with a text in its place, %d with neither", all, len(numbers), odd, all-odd-len(numbers))
	if all == 0 || all == 5000 || len(numbers) == 0 || odd == 0 {
		t.Skip("choose a selector with fewer than 5000 lines a minute, some whose first number has a letter behind it and some not")
	}
	ask := func(what string) ([]float64, error) {
		q := strings.ReplaceAll(texts[what], `{svc="shop"}`, sel)
		if q == "" {
			t.Fatalf("no text for %s", what)
		}
		rs, err := c.LogQuery(ctxWithin(t, 30*time.Second), rc, LogInstantQuery{Query: q, At: end})
		if err != nil {
			return nil, err
		}
		defer func() { _ = rs.Close() }()
		var out []float64
		for {
			s, err := rs.Next()
			if errors.Is(err, io.EOF) {
				return out, nil
			}
			if err != nil {
				return nil, err
			}
			out = append(out, s.Values...)
		}
	}
	for what, want := range map[string]float64{"lines": float64(all), "avg": sum / float64(len(numbers)), "max": most, "sum": sum} {
		got, err := ask(what)
		if err != nil || len(got) != 1 || math.Abs(got[0]-want) > 1e-9*math.Abs(want) {
			t.Errorf("%s: %d curves, as the lines have it: %t, %v", what, len(got), len(got) == 1 && got[0] == want, kindOf(err))
		}
	}
	if got, err := ask("grouped"); err != nil || len(got) != 1 {
		t.Errorf("grouped: %d curves, %v", len(got), kindOf(err))
	}
	if _, err := ask("refused"); kindOf(err) != KindQueryInvalid {
		t.Errorf("without what stands against them: %v, want KindQueryInvalid", kindOf(err))
	}
}
