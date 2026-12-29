package pulsusdb

import (
	"context"
	"io"
	"net/http"
	"testing"
	"time"
)

type panicReader struct{ io.ReadCloser }

func (panicReader) Read([]byte) (int, error) { panic("while decoding") }

// panicFirst makes the bodies of all answers but the last of n panic.
type panicFirst struct{ n int }

func (p *panicFirst) RoundTrip(r *http.Request) (*http.Response, error) {
	res, err := http.DefaultTransport.RoundTrip(r)
	if p.n--; err == nil && p.n > 0 {
		res.Body = panicReader{res.Body}
	}
	return res, err
}

// A panic while an answer is decoded gives the tenant's place back, on every kind of call: the process
// lives on after it.
func TestAPanicGivesThePlaceBack(t *testing.T) {
	const (
		matrix  = `{"status":"success","data":{"resultType":"matrix","result":[]}}`
		vector  = `{"status":"success","data":{"resultType":"vector","result":[]}}`
		streams = `{"status":"success","data":{"resultType":"streams","result":[]}}`
	)
	at := time.UnixMilli(1767225600000)
	grid := Grid{Start: 60_000, End: 120_000, Step: 60_000}
	for name, c := range map[string]struct {
		status int
		body   string
		call   func(c *Client, b *upstream) error
	}{
		"lines": {200, streams, func(c *Client, u *upstream) error {
			_, err := c.LogSample(context.Background(), rcFor(testBinding(u.URL)), SampleQuery{Query: `{app="x"}`, LoNs: 1, HiNs: 2, Limit: 1})
			return err
		}},
		"volume": {200, matrix, func(c *Client, u *upstream) error {
			_, _, err := c.LogVolume(context.Background(), rcFor(testBinding(u.URL)), VolumeQuery{Query: "x", Grid: grid})
			return err
		}},
		"log instant": {200, vector, func(c *Client, u *upstream) error {
			_, err := c.LogQuery(context.Background(), rcFor(testBinding(u.URL)), LogInstantQuery{Query: "x", At: at})
			return err
		}},
		"instant": {200, vector, func(c *Client, u *upstream) error {
			_, err := c.Query(context.Background(), rcFor(testBinding(u.URL)), InstantQuery{Query: "x", At: at})
			return err
		}},
		"range": {200, matrix, func(c *Client, u *upstream) error {
			rs, err := c.QueryRange(context.Background(), rcFor(testBinding(u.URL)), RangeQuery{Query: "x", Start: at, End: at.Add(time.Minute), StepMs: 60_000})
			if err == nil {
				_, _ = rs.Next()
				err = rs.Close()
			}
			return err
		}},
		"labels": {200, `{"status":"success","data":[]}`, func(c *Client, u *upstream) error {
			_, err := c.LogLabels(context.Background(), rcFor(testBinding(u.URL)), LogMatchQuery{StartNs: 1, EndNs: 2})
			return err
		}},
		"a refusal": {400, `{"status":"error","error":"no"}`, func(c *Client, u *upstream) error {
			_, err := c.LogLabels(context.Background(), rcFor(testBinding(u.URL)), LogMatchQuery{StartNs: 1, EndNs: 2})
			if e, ok := err.(*Error); ok && e.Kind == KindQueryInvalid {
				return nil
			}
			return err
		}},
	} {
		u := newUpstream(t, answer(c.status, c.body))
		cl := New(Options{TenantConcurrency: 1, Transport: &panicFirst{n: 3}})
		for range 2 {
			func() {
				defer func() {
					if recover() == nil {
						t.Errorf("%s: no panic", name)
					}
				}()
				_ = c.call(cl, u)
			}()
		}
		if err := c.call(cl, u); err != nil {
			t.Errorf("%s: after two panics: %v", name, err)
		}
	}
}
