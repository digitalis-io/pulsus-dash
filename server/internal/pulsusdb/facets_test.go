package pulsusdb

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

func tablesFrom(t *testing.T, h http.HandlerFunc, metric string) (map[string]*SeriesTable, bool, *upstream) {
	t.Helper()
	u := newUpstream(t, h)
	q := MatchQuery{Match: []string{`{__name__="a"}`}, Start: time.Unix(1000, 0), End: time.Unix(2000, 0)}
	tables, cut, _, err := New(Options{}).SeriesTables(context.Background(), rcFor(testBinding(u.URL)), q, metric)
	if err != nil {
		t.Fatal(err)
	}
	return tables, cut, u
}

func rowOf(t *SeriesTable, i int) string {
	var out []string
	t.Each(i, func(l, v int) { out = append(out, t.Labels[l].Name+"="+t.Labels[l].Values[v]) })
	return strings.Join(out, " ")
}

func TestSeriesTables(t *testing.T) {
	body := `{"status":"success","data":[{"__name__":"a","x":"1","y":"2"},{"__name__":"a","y":"2","z":""},{"__name__":"b","x":"1"},{"__name__":"a","x":"3"}]}`
	tables, cut, u := tablesFrom(t, answer(200, body), "")
	a, b := tables["a"], tables["b"]
	if len(tables) != 2 || cut || !a.Complete || a.Series() != 3 || b.Series() != 1 || rowOf(a, 0) != "x=1 y=2" || rowOf(a, 1) != "y=2" || rowOf(a, 2) != "x=3" || rowOf(b, 0) != "x=1" {
		t.Fatalf("%+v %+v", a, b)
	}
	if x := a.Column(a.Find("x")); fmt.Sprint(x) != "[1 0 2]" || a.Find("z") != -1 || a.Find("__name__") != -1 || a.Labels[0].Values[0] != "" {
		t.Errorf("%v %+v", x, a.Labels)
	}
	if f := u.requests()[0].Form; f.Get("start") != "1000" || f.Get("end") != "2000" || f.Get("limit") != "50001" {
		t.Errorf("%v", f)
	}
	if tables, _, _ = tablesFrom(t, answer(200, `{"status":"success","data":[]}`), "a"); tables["a"].Series() != 0 || !tables["a"].Complete {
		t.Errorf("%+v", tables)
	}
	for _, more := range []string{`"truncated":true`, `"warnings":["a part"]`} {
		if tables, _, _ = tablesFrom(t, answer(200, `{"status":"success","data":[{"x":"1"}],`+more+`}`), "a"); tables["a"].Complete {
			t.Errorf("%s: it is said to be complete", more)
		}
	}
}

// itest:prom-facets, bounds: 50,000 series or 32 MiB, and then the database is told to stop.
func TestSeriesTablesAreBounded(t *testing.T) {
	for name, series := range map[string]func(i int) string{
		"series": func(i int) string { return fmt.Sprintf(`{"i":"%d"}`, i) },
		"bytes":  func(i int) string { return fmt.Sprintf(`{"i":"%d","long":"%s"}`, i, strings.Repeat("x", 2000)) },
	} {
		t.Run(name, func(t *testing.T) {
			done := make(chan struct{})
			tables, cut, _ := tablesFrom(t, func(w http.ResponseWriter, r *http.Request) {
				defer close(done)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"status":"success","data":[` + series(0)))
				for i := 1; r.Context().Err() == nil && i < 5_000_000; i++ {
					if _, err := w.Write([]byte("," + series(i))); err != nil {
						return
					}
				}
			}, "a")
			a := tables["a"]
			if !cut || a.Complete || name == "series" && a.Series() != MaxLabelSeries || name == "bytes" && (a.Series() < 10_000 || a.Series() > 17_000) {
				t.Errorf("%d series, cut %v", a.Series(), cut)
			}
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Error("the database still writes")
			}
		})
	}
}
