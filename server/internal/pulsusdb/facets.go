package pulsusdb

import (
	"context"
	"errors"
	"math"
	"net/http"
	"slices"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// SeriesTable is the labels of the series of one metric, for counting in memory (T07-037). Each value is written once, and a
// series is a few small numbers. It isn't changed once read.
type SeriesTable struct {
	Metric string
	Labels []TableLabel // in the order they came
	// Complete is false when there may be more series: a bound of ours, or the source said so.
	Complete bool

	starts []uint32 // of the cells of each series
	cells  []tableCell
	size   int
}

// TableLabel is a label and its values. The first is empty: a series without the label.
type TableLabel struct {
	Name   string
	Values []string
}

type tableCell struct{ label, value uint16 }

// tableText is what a text costs beside its bytes.
const tableText = 16

// Series is how many there are.
func (t *SeriesTable) Series() int { return len(t.starts) }

// Bytes is about what the table takes.
func (t *SeriesTable) Bytes() int { return t.size + 4*len(t.starts) + 4*len(t.cells) }

// Find is the place of a label among Labels, or -1. The metric's name isn't one of them.
func (t *SeriesTable) Find(label string) int {
	return slices.IndexFunc(t.Labels, func(l TableLabel) bool { return l.Name == label })
}

// Column is the place of each series' value among the values of label.
func (t *SeriesTable) Column(label int) []uint16 {
	out := make([]uint16, len(t.starts))
	for i := range t.starts {
		for _, c := range t.row(i) {
			if int(c.label) == label {
				out[i] = c.value
				break
			}
		}
	}
	return out
}

// Each calls f with the labels that series i has, and the places of their values.
func (t *SeriesTable) Each(i int, f func(label, value int)) {
	for _, c := range t.row(i) {
		f(int(c.label), int(c.value))
	}
}

func (t *SeriesTable) row(i int) []tableCell {
	end := len(t.cells)
	if i+1 < len(t.starts) {
		end = int(t.starts[i+1])
	}
	return t.cells[t.starts[i]:end]
}

// tableOf is a table being read.
type tableOf struct {
	*SeriesTable
	labels map[string]int
	values []map[string]uint16
}

// add takes a series in; false: it has a label too many. No table has more series, so values, than a small number counts.
func (t *tableOf) add(ls []Label) bool {
	t.starts = append(t.starts, uint32(len(t.cells))) // #nosec G115 -- of 32 MiB of text
	for _, l := range ls {
		if l.Name == "__name__" || l.Value == "" {
			continue
		}
		i, ok := t.labels[l.Name]
		if !ok {
			if i = len(t.Labels); i == math.MaxUint16 {
				return false
			}
			t.labels[l.Name] = i
			t.Labels = append(t.Labels, TableLabel{l.Name, []string{""}})
			t.values = append(t.values, map[string]uint16{})
			t.size += len(l.Name) + 4*tableText
		}
		v, ok := t.values[i][l.Value]
		if !ok {
			v = uint16(len(t.Labels[i].Values)) // #nosec G115 -- at most MaxLabelSeries
			t.values[i][l.Value] = v
			t.Labels[i].Values = append(t.Labels[i].Values, l.Value)
			t.size += len(l.Value) + tableText
		}
		t.cells = append(t.cells, tableCell{uint16(i), v}) // #nosec G115 -- under MaxUint16
	}
	return true
}

// SeriesTables reads the series that match q into a table for each metric, in one read of at most MaxLabelSeries series and 32
// MiB. cut: it stopped there, so every table is incomplete. With metric all are of that one, which has a table without series too.
func (c *Client) SeriesTables(ctx context.Context, rc *core.RequestCtx, q MatchQuery, metric string) (tables map[string]*SeriesTable, cut bool, comp Completeness, err error) {
	building := map[string]*tableOf{}
	of := func(name string) *tableOf {
		t := building[name]
		if t == nil {
			t = &tableOf{SeriesTable: &SeriesTable{Metric: name}, labels: map[string]int{}}
			building[name] = t
		}
		return t
	}
	if metric != "" {
		of(metric)
	}
	cut, comp, err = c.eachSeries(ctx, rc, q, "match", func(ls []Label) bool {
		name := metric
		if name == "" {
			for _, l := range ls {
				if l.Name == "__name__" {
					name = l.Value
				}
			}
		}
		return of(name).add(ls)
	})
	if err != nil {
		return nil, false, comp, err
	}
	tables = make(map[string]*SeriesTable, len(building))
	for name, t := range building {
		t.Complete = !cut && !comp.Truncated && len(comp.Warnings) == 0
		t.starts, t.cells = slices.Clip(t.starts), slices.Clip(t.cells)
		tables[name] = t.SeriesTable
	}
	return tables, cut, comp, nil
}

// eachSeries gives f the labels of each series as it arrives, so nothing of the answer is kept here: at most MaxLabelSeries of
// them and 32 MiB, and until f says no. Then cut is true, and the source is told to stop.
func (c *Client) eachSeries(ctx context.Context, rc *core.RequestCtx, q MatchQuery, field string, f func([]Label) bool) (cut bool, comp Completeness, err error) {
	q.Limit = MaxLabelSeries + 1
	cl := c.matchCall("series_labels", http.MethodPost, "/api/v1/series", q, 1)
	cl.capBody(maxLabelBody)
	for i := range cl.inputs {
		cl.inputs[i].field = field
	}
	n := 0
	comp, err = c.meta(ctx, rc, cl, seriesTimeout, func(d *upstreamDecoder, b *compBuilder) error {
		err := eachElement(d, func() error {
			ls, err := readLabelBody(d)
			if err != nil {
				return err
			}
			if n >= MaxLabelSeries || !f(ls) {
				return errEnough
			}
			n++
			return nil
		}, tokObjStart)
		if errors.Is(err, errEnough) || IsBodyCap(err) {
			cut, b.c.Truncated = true, true
			return errEnough
		}
		return err
	})
	return cut, comp, err
}
