package pulsusdb

import (
	"fmt"
	"io"
	"strings"
	"testing"
	"time"
)

// The burn read's decoding options (#684 code review r1, r2).

// TestBodyCapRefusesCaptureAboveDataBody: a caller that sets MaxBodyBytes never has a LogQL result
// sent before its resultType captured, even when its cap is above Limits.DataBody (so the
// effective body limit is DataBody's); without MaxBodyBytes the capture still works.
func TestBodyCapRefusesCaptureAboveDataBody(t *testing.T) {
	ts := a1Grid().Start / 1000
	body := fmt.Sprintf(`{"status":"success","data":{"result":[{"metric":{"a":"b"},"values":[[%d,"1"]]}],"resultType":"matrix"}}`, ts)
	u := newUpstream(t, answer(200, body))
	c := New(Options{Limits: Limits{DataBody: 1 << 20}})
	q := a1Query(1, Backward)
	q.MaxBodyBytes = 2 << 20
	if _, err := c.LogQueryRange(ctxWithin(t, 5*time.Second), rcFor(testBinding(u.URL)), q); !IsBodyCap(err) {
		t.Errorf("cap above DataBody: %v, want the body-cap refusal", err)
	}
	q.MaxBodyBytes = 0
	res, err := c.LogQueryRange(ctxWithin(t, 5*time.Second), rcFor(testBinding(u.URL)), q)
	if err != nil || res.Series == nil {
		t.Fatalf("no cap: %v, %+v; want the captured matrix", err, res)
	}
	_ = res.Series.Close()
}

// rangeBody is a matrix of one series with n labels, one of them a value of size bytes, on the
// counter grid.
func rangeBody(n, size int) string {
	var b strings.Builder
	b.WriteString(`{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"big":"` + strings.Repeat("x", size) + `"`)
	for i := 1; i < n; i++ {
		fmt.Fprintf(&b, `,"l%02d":"v"`, i)
	}
	b.WriteString(`},"values":[[1767225600,"1"]]}]}}`)
	return b.String()
}

// TestDecodeLimitsZeroUnchanged: zero DecodeLimits (every other caller's) decode 40 labels and a
// 10 KiB value as before; each set cap refuses the same body.
func TestDecodeLimitsZeroUnchanged(t *testing.T) {
	u := newUpstream(t, answer(200, rangeBody(40, 10<<10)))
	c := New(Options{})
	read := func(d DecodeLimits) error {
		q := counterRange("x")
		q.Decode = d
		rs, err := c.QueryRange(ctxWithin(t, 5*time.Second), rcFor(testBinding(u.URL)), q)
		if err != nil {
			return err
		}
		defer func() { _ = rs.Close() }()
		s, err := rs.Next()
		if err != nil {
			return err
		}
		if len(s.Labels) != 40 {
			return fmt.Errorf("%d labels", len(s.Labels))
		}
		if _, err := rs.Next(); err != io.EOF {
			return fmt.Errorf("after the series: %v", err)
		}
		return nil
	}
	if err := read(DecodeLimits{}); err != nil {
		t.Errorf("zero limits: %v", err)
	}
	for _, d := range []DecodeLimits{{MaxString: 4096}, {MaxLabels: 32}, {MaxLabelBytes: 4096}} {
		if err := read(d); !IsBodyCap(err) {
			t.Errorf("%+v: %v, want the body-cap refusal", d, err)
		}
	}
	if err := read(DecodeLimits{MaxString: 16 << 10, MaxLabels: 40, MaxLabelBytes: 16 << 10, MaxSeries: 1}); err != nil {
		t.Errorf("limits not crossed: %v", err)
	}
}
