package pulsusdb

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestSeriesCounts(t *testing.T) {
	u := newUpstream(t, answer(200, `{"status":"success","data":{"headStats":{"numSeries":120,"other":[1]},"seriesCountByMetricName":[{"name":"a_total","value":100},{"value":20,"name":"b","x":{}}],"more":{}}}`))
	c, err := New(Options{}).SeriesCounts(context.Background(), rcFor(testBinding(u.URL)))
	if err != nil || c.Series != 120 || len(c.Metrics) != 2 || c.Metrics[1] != (MetricCount{"b", 20}) || c.Completeness.Truncated {
		t.Fatalf("%+v %v", c, err)
	}
	if r := u.requests(); len(r) != 1 || r[0].Path != "/api/v1/status/tsdb" || r[0].Form.Get("limit") != "10000" {
		t.Errorf("%+v", r)
	}
	var b strings.Builder
	for i := range MaxMetricCounts {
		fmt.Fprintf(&b, `,{"name":"m%d","value":1}`, i)
	}
	u = newUpstream(t, answer(200, `{"status":"success","data":{"headStats":{"numSeries":20000},"seriesCountByMetricName":[`+b.String()[1:]+`]}}`))
	if c, err = New(Options{}).SeriesCounts(context.Background(), rcFor(testBinding(u.URL))); err != nil || !c.Completeness.Truncated {
		t.Errorf("a full list may be cut: %v", err)
	}
	for _, body := range []string{`{"status":"success","data":{}}`, `{"status":"success","data":{"headStats":{"numSeries":-1}}}`, `{"status":"success","data":[]}`} {
		u = newUpstream(t, answer(200, body))
		if _, err = New(Options{}).SeriesCounts(context.Background(), rcFor(testBinding(u.URL))); err == nil {
			t.Errorf("%s is accepted", body)
		}
	}
}

func TestMetricLabels(t *testing.T) {
	now := time.Unix(1767229200, 0)
	u := newUpstream(t, answer(200, `{"status":"success","data":[{"__name__":"up","job":"a","pod":"1"},{"__name__":"up","job":"a","pod":"2"},{"__name__":"up","job":"b"}]}`))
	l, err := New(Options{}).MetricLabels(context.Background(), rcFor(testBinding(u.URL)), "up", now)
	if err != nil || l.Series != 3 || !l.Complete || len(l.Values) != 2 || l.Values["job"]["a"] != 2 || len(l.Values["pod"]) != 2 {
		t.Fatalf("%+v %v", l, err)
	}
	f := u.requests()[0].Form
	if f.Get("match[]") != `{__name__="up"}` || f.Get("start") != "1767228300" || f.Get("end") != "1767229201" || f.Get("limit") != "50001" {
		t.Errorf("%v", f)
	}

	// Past the bound the reading stops, and the numbers are "at least".
	done := make(chan struct{})
	u = newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"success","data":[{"i":"0"}`))
		for i := 1; r.Context().Err() == nil && i < 5_000_000; i++ {
			if _, err := fmt.Fprintf(w, `,{"i":"%d"}`, i); err != nil {
				return
			}
		}
	})
	l, err = New(Options{}).MetricLabels(context.Background(), rcFor(testBinding(u.URL)), "up", now)
	if err != nil || l.Complete || l.Series != MaxLabelSeries || !l.Completeness.Truncated || len(l.Values["i"]) != MaxLabelSeries {
		t.Errorf("%v series, complete %v, %v", l.Series, l.Complete, err)
	}
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Error("the database still writes")
	}
}
