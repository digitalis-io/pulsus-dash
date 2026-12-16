package pdbsource

import (
	"context"
	"errors"
	"io"
	"math"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// burnLimits are a read's decoding caps: Se series and n samples.
type burnLimits struct{ series, samples int64 }

// rangeSeries is one series of a burn read: its labels and its k values on the read's grid, NaN
// where it has no point.
type rangeSeries struct {
	key    uint64
	labels []keyhash.Label
	values []float64
}

// readBurn reads the planned ratio over [from, t] on the rule's grid, as a range query in the
// alerting lane, its body capped at body bytes, and decodes it within lim and the reservation.
// A cap passed, or a log result sent before its resultType, is ErrBurnTooLarge.
func (s *Source) readBurn(ctx context.Context, rc *core.RequestCtx, p Planned, from, t, step, body int64, lim burnLimits,
	res *reservation) ([]rangeSeries, error) {
	if s.o.PulsusDB == nil {
		return nil, &pulsusdb.Error{Kind: pulsusdb.KindConfig}
	}
	g := pulsusdb.Grid{Start: from, End: t, Step: step}
	var rs *pulsusdb.ResultStream
	if p.Lang == langLogQL {
		lr, err := s.o.PulsusDB.LogQueryRange(ctx, rc, pulsusdb.LogRangeQuery{Query: p.Query, Grid: g,
			Window: pulsusdb.LogWindow{LoNs: from * 1_000_000, HiNs: t * 1_000_000}, Limit: 1, Direction: pulsusdb.Backward,
			MaxBodyBytes: body, Decode: burnDecode(lim)})
		s.o.Health.Record(Classify(err))
		if err != nil {
			return nil, burnReadError(err)
		}
		if lr.Series == nil {
			return nil, ErrResultType
		}
		rs = lr.Series
	} else {
		var err error
		rs, err = s.o.PulsusDB.QueryRange(ctx, rc, pulsusdb.RangeQuery{Query: p.Query, Start: time.UnixMilli(from),
			End: time.UnixMilli(t), StepMs: step, MaxBodyBytes: body, Decode: burnDecode(lim)})
		s.o.Health.Record(Classify(err))
		if err != nil {
			return nil, burnReadError(err)
		}
	}
	defer func() { _ = rs.Close() }()
	out, err := mapRange(rs, g, lim, res)
	return out, burnReadError(err)
}

// burnDecode are the caps the decoder checks as it reads (#684 code review r1): no string token
// over 4 KiB, no series over 32 labels or 4 KiB of label names and values, at most Se series. A cap
// crossed stops decoding before anything past it is allocated.
func burnDecode(lim burnLimits) pulsusdb.DecodeLimits {
	return pulsusdb.DecodeLimits{MaxString: maxLabelBytes, MaxLabels: maxLabels, MaxLabelBytes: maxLabelBytes,
		MaxSeries: int(lim.series)}
}

// burnReadError maps a body over its cap to ErrBurnTooLarge.
func burnReadError(err error) error {
	if pulsusdb.IsBodyCap(err) {
		return ErrBurnTooLarge
	}
	return err
}

// mapRange decodes a burn read (§4.2): each series' values on grid g, NaN where it has no point.
// More series than lim.series, a series of more than 4 KiB of labels or 32 labels, or more
// samples than lim.samples stops decoding with ErrBurnTooLarge; each series draws its labels and
// samples from res. A cut answer, skipped native-histogram samples and two series of one label
// set fail as an instant answer does.
func mapRange(rs *pulsusdb.ResultStream, g pulsusdb.Grid, lim burnLimits, res *reservation) ([]rangeSeries, error) {
	k := (g.End-g.Start)/g.Step + 1
	var out []rangeSeries
	var samples int64
	for {
		ser, err := rs.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		if int64(len(out)) >= lim.series || len(ser.Labels) > maxLabels {
			return nil, ErrBurnTooLarge
		}
		lb := 0
		for _, l := range ser.Labels {
			lb += len(l.Name) + len(l.Value)
		}
		samples += k
		if lb > maxLabelBytes || samples > lim.samples || !res.draw(burnSeriesBytes+k*burnSampleBytes) {
			return nil, ErrBurnTooLarge
		}
		values := ser.Values
		for i, ok := range ser.Present {
			if !ok {
				values[i] = math.NaN()
			}
		}
		out = append(out, rangeSeries{key: ser.Key, labels: ser.Labels, values: values})
	}
	comp := rs.Completeness()
	switch {
	case comp.Truncated:
		return nil, ErrTruncated
	case comp.SkippedHistograms > 0:
		return nil, ErrHistogramUnsupported
	}
	seen := make(map[uint64]bool, len(out))
	for _, s := range out {
		if seen[s.key] {
			return nil, ErrDuplicateSeries
		}
		seen[s.key] = true
	}
	return out, nil
}
