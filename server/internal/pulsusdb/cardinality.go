package pulsusdb

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// MetricCount is a metric and how many series it has.
type MetricCount struct {
	Name   string
	Series int64
}

// SeriesCounts is how many series the source has now, in total and per metric.
type SeriesCounts struct {
	Series       int64
	Metrics      []MetricCount // most series first
	Completeness Completeness  // Truncated: there may be more metrics than MaxMetricCounts
}

// Bounds of the cardinality calls (T07-034).
const (
	MaxMetricCounts    = 10_000   // the database's own limit of the list
	MaxLabelSeries     = 50_000   // series read for the labels of one metric
	maxLabelBody       = 32 << 20 // and their bytes
	labelSeriesMinutes = 15       // of so many minutes up to now
	seriesTimeout      = 15 * time.Second
)

// SeriesCounts reads the number of series of every metric: one call, answered from the database's
// index, so its cost doesn't grow with the samples. There is no time range: it is about now.
func (c *Client) SeriesCounts(ctx context.Context, rc *core.RequestCtx) (*SeriesCounts, error) {
	cl := call{route: "status_tsdb", method: http.MethodGet, path: "/api/v1/status/tsdb",
		form: url.Values{"limit": {strconv.Itoa(MaxMetricCounts)}}, limit: c.o.Limits.MetaBody, retry: true}
	out := &SeriesCounts{Metrics: []MetricCount{}}
	gotTotal := false
	comp, err := c.meta(ctx, rc, cl, c.o.Timeouts.Metadata, func(d *upstreamDecoder, b *compBuilder) error {
		return members(d, func(key string) error {
			switch key {
			case "headStats":
				return members(d, func(key string) error {
					if key != "numSeries" {
						return skipValue(d)
					}
					var err error
					out.Series, err = readCount(d)
					gotTotal = err == nil
					return err
				})
			case "seriesCountByMetricName":
				return eachElement(d, func() error {
					var m MetricCount
					// The element's '{' was read: its members follow.
					err := membersOpen(d, func(key string) error {
						var err error
						switch key {
						case "name":
							var k tokenKind
							if k, err = d.Next(); err != nil || k != tokString {
								return orProtocol(err)
							}
							m.Name = cutData(d.String())
						case "value":
							m.Series, err = readCount(d)
						default:
							err = skipValue(d)
						}
						return err
					})
					if err != nil {
						return err
					}
					if len(out.Metrics) < MaxMetricCounts {
						out.Metrics = append(out.Metrics, m)
					}
					b.c.Truncated = b.c.Truncated || len(out.Metrics) >= MaxMetricCounts
					return nil
				}, tokObjStart)
			}
			return skipValue(d)
		})
	})
	if err != nil {
		return nil, err
	}
	if !gotTotal {
		return nil, protocolError()
	}
	out.Completeness = comp
	return out, nil
}

// members reads an object, calling fn with each key; fn reads the value.
func members(d *upstreamDecoder, fn func(key string) error) error {
	if k, err := d.Next(); err != nil || k != tokObjStart {
		return orProtocol(err)
	}
	return membersOpen(d, fn)
}

func membersOpen(d *upstreamDecoder, fn func(key string) error) error {
	for {
		k, err := d.Next()
		if err != nil {
			return err
		}
		if k == tokObjEnd {
			return nil
		}
		if err := fn(d.String()); err != nil {
			return err
		}
	}
}

func readCount(d *upstreamDecoder) (int64, error) {
	if k, err := d.Next(); err != nil || k != tokNumber {
		return 0, orProtocol(err)
	}
	s, _ := d.Number()
	n, ok := countOf(s)
	if !ok {
		return 0, protocolError()
	}
	return n, nil
}

// LabelCounts are the labels of one metric's series.
type LabelCounts struct {
	Series   int64
	Complete bool // false: the reading stopped at a bound, so every number is "at least"
	// Values are the series of each value, by label.
	Values       map[string]map[string]int64
	Completeness Completeness
}

// errEnough ends the reading of a series answer at our own bound.
var errEnough = errors.New("enough series read")

// MetricLabels counts the values of each label of the series metric had in the minutes up to now. The
// answer is counted as it arrives and not kept: at most MaxLabelSeries series and 32 MiB of it.
func (c *Client) MetricLabels(ctx context.Context, rc *core.RequestCtx, metric string, now time.Time) (*LabelCounts, error) {
	match := `{__name__=` + strconv.Quote(metric) + `}`
	cl := call{route: "series_labels", method: http.MethodPost, path: "/api/v1/series",
		form: url.Values{"match[]": {match}, "start": {strconv.FormatInt(now.Unix()-labelSeriesMinutes*60, 10)},
			"end": {strconv.FormatInt(now.Unix()+1, 10)}, "limit": {strconv.Itoa(MaxLabelSeries + 1)}},
		inputs: []guardInput{{"metric", match}}, limit: maxLabelBody, retry: true, capped: true}
	out := &LabelCounts{Complete: true, Values: map[string]map[string]int64{}}
	comp, err := c.meta(ctx, rc, cl, seriesTimeout, func(d *upstreamDecoder, b *compBuilder) error {
		err := eachElement(d, func() error {
			ls, err := readLabelBody(d)
			if err != nil {
				return err
			}
			if out.Series >= MaxLabelSeries {
				return errEnough
			}
			out.Series++
			for _, l := range ls {
				if l.Name == "__name__" {
					continue
				}
				m := out.Values[l.Name]
				if m == nil {
					m = map[string]int64{}
					out.Values[l.Name] = m
				}
				m[l.Value]++
			}
			return nil
		}, tokObjStart)
		if errors.Is(err, errEnough) || IsBodyCap(err) {
			out.Complete, b.c.Truncated = false, true
			return errEnough
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	out.Completeness = comp
	out.Complete = out.Complete && !comp.Truncated // the database may have cut it too
	return out, nil
}
