package pulsusdb

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// What PulsusDB knows of log streams without reading a line (T07-042).

// maxLogSizes is the most values that PulsusDB tells the sizes of in one answer.
const maxLogSizes = 5000

// LogSizesQuery asks how many bytes of lines the streams of a selector have: of each value of By, where a stream without that label
// doesn't count; or without By, of the streams that have each label that the selector names.
type LogSizesQuery struct {
	Selector       string // sent byte for byte; matchers alone
	By             string
	StartMs, EndMs int64
}

// LogSizes are the bytes of each value, or label, the 5,000 largest at most. Total is their sum.
type LogSizes struct {
	Total int64
	Of    map[string]int64
}

// LogSizes runs GET /api/logs/v1/volume.
func (c *Client) LogSizes(ctx context.Context, rc *core.RequestCtx, q LogSizesQuery) (*LogSizes, error) {
	form := url.Values{"query": {q.Selector}, "start": {nsParam(q.StartMs * 1e6)}, "end": {nsParam(q.EndMs * 1e6)}, "limit": {strconv.Itoa(maxLogSizes)}}
	if q.By != "" {
		form.Set("targetLabels", q.By)
	} else {
		form.Set("aggregateBy", "labels")
	}
	rs, err := c.logVector(ctx, rc, call{route: "logs_sizes", method: http.MethodGet, path: "/api/logs/v1/volume", query: q.Selector, form: form,
		inputs: []guardInput{{"query", q.Selector}}, limit: c.o.Limits.MetaBody, retry: true, postOver: true})
	if err != nil {
		return nil, err
	}
	defer func() { _ = rs.Close() }()
	out := &LogSizes{Of: map[string]int64{}}
	for {
		s, err := rs.Next()
		if errors.Is(err, io.EOF) {
			return out, nil
		}
		if err != nil {
			return nil, err
		}
		if len(s.Values) == 0 || !s.Present[0] || !(s.Values[0] >= 0 && s.Values[0] < 1<<52) { // nor NaN
			continue
		}
		for _, l := range s.Labels {
			of := l.Value
			if q.By == "" {
				of = l.Name
			} else if l.Name != q.By {
				continue
			}
			out.Of[of] += int64(s.Values[0])
			out.Total += int64(s.Values[0])
		}
	}
}

// LogLabelNumber is a label of log streams with its number of values.
type LogLabelNumber struct {
	Label  string
	Values int64
}

// LogLabelNumbers runs GET /api/logs/v1/detected_labels: the labels of the streams that fit q's selector, all without one. PulsusDB leaves
// out most of those whose values are all numbers or ids.
func (c *Client) LogLabelNumbers(ctx context.Context, rc *core.RequestCtx, q LogMatchQuery) ([]LogLabelNumber, error) {
	cl := c.logMatchCall("logs_label_numbers", "/api/logs/v1/detected_labels", q)
	cl.data = "detectedLabels"
	out := []LogLabelNumber{}
	_, err := c.meta(ctx, rc, cl, c.o.Timeouts.Metadata, func(d *upstreamDecoder, _ *compBuilder) error {
		return eachElement(d, func() error {
			var x LogLabelNumber
			for {
				k, err := d.Next()
				if err != nil {
					return err
				}
				if k == tokObjEnd {
					break
				}
				key := d.String()
				if k, err = d.Next(); err != nil {
					return err
				}
				switch {
				case key == "label" && k == tokString:
					x.Label = cutData(d.String())
				case key == "cardinality" && k == tokNumber:
					n, _ := d.Number()
					var ok bool
					if x.Values, ok = countOf(n); !ok {
						return protocolError()
					}
				default:
					if err := d.Skip(); err != nil {
						return err
					}
				}
			}
			if x.Label != "" && len(out) < c.o.Limits.MaxValues {
				out = append(out, x)
			}
			return nil
		}, tokObjStart)
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
