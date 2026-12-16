package pulsusdb

import (
	"context"
	"errors"
	"io"
	"net/http"
	"testing"
	"time"
)

// unit:prom-step-seconds (#528 §3.6 step 7): RangeQuery.StepMs goes out as decimal seconds, the
// integer part, then "." and the milliseconds as three digits with trailing zeros cut; whole
// seconds are unchanged.
func TestPromStepSeconds(t *testing.T) {
	cases := []struct {
		ms   int64
		want string
	}{
		{1, "0.001"}, {999, "0.999"}, {1_000, "1"}, {1_500, "1.5"}, {45_000, "45"}, {60_000, "60"},
		{604_800_000, "604800"}, {1_010, "1.01"}, {100, "0.1"},
	}
	for _, c := range cases {
		if got := stepSeconds(c.ms); got != c.want {
			t.Errorf("stepSeconds(%d) = %q, want %q", c.ms, got, c.want)
		}
	}
	u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"matrix","result":[]}}`)
	})
	c := New(Options{})
	for _, cs := range cases[:7] {
		start := time.UnixMilli(1767225600000)
		q := RangeQuery{Query: "up", Start: start, End: start.Add(10 * time.Duration(cs.ms) * time.Millisecond), StepMs: cs.ms,
			Timeout: 5 * time.Second}
		rs, err := c.QueryRange(ctxWithin(t, 5*time.Second), rcFor(testBinding(u.URL)), q)
		if err != nil {
			t.Fatalf("step %d: %v", cs.ms, err)
		}
		_ = rs.Close()
		reqs := u.requests()
		if got := reqs[len(reqs)-1].Form.Get("step"); got != cs.want {
			t.Errorf("step %d ms: upstream step %q, want %q", cs.ms, got, cs.want)
		}
	}
}

// stalledBody answers 200 with the JSON content type and the first bytes of a body, then stalls
// until the request ends.
func stalledBody(t *testing.T) *upstream {
	return newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, `{"status":"success","data":{`)
		_ = http.NewResponseController(w).Flush()
		<-r.Context().Done()
	})
}

// checkBodyError wants kind with Status 200 and GotHeaders set.
func checkBodyError(t *testing.T, name string, err error, kind ErrorKind) {
	t.Helper()
	var e *Error
	if !errors.As(err, &e) || e.Kind != kind {
		t.Errorf("%s: err %v, want %v", name, err, kind)
		return
	}
	if e.Status != 200 || !e.GotHeaders || !e.Sent {
		t.Errorf("%s: Status %d, Sent %v, GotHeaders %v; want 200, true, true", name, e.Status, e.Sent, e.GotHeaders)
	}
}

// TestBodyErrorCarriesHeaders (#593 §4.1, review r2 #5): a 2xx whose body stalls or is malformed
// fails with the headers' facts: Status 200 and GotHeaders, on every route the alerting source and
// the prober use.
func TestBodyErrorCarriesHeaders(t *testing.T) {
	u := stalledBody(t)
	c := New(Options{})
	ctx := func() context.Context { return ctxWithin(t, 300*time.Millisecond) }
	_, err := c.Query(ctx(), rcFor(testBinding(u.URL)), InstantQuery{Query: "up", At: time.UnixMilli(1767229200000)})
	checkBodyError(t, "Query", err, KindTimeout)
	_, err = c.QueryRange(ctx(), rcFor(testBinding(u.URL)), counterRange("up"))
	checkBodyError(t, "QueryRange", err, KindTimeout)
	_, err = c.RuntimeInfo(ctx(), rcFor(testBinding(u.URL)))
	checkBodyError(t, "RuntimeInfo", err, KindTimeout)

	bad := newUpstream(t, answer(200, `{"status":"success","data":[`))
	_, err = c.RuntimeInfo(ctxWithin(t, 5*time.Second), rcFor(testBinding(bad.URL)))
	checkBodyError(t, "RuntimeInfo, malformed", err, KindProtocol)
}
