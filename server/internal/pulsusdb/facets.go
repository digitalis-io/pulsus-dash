package pulsusdb

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

type SeriesTable struct {
	Metric   string
	Labels   []TableLabel
	Complete bool
}

type TableLabel struct {
	Name   string
	Values []string
}

func (t *SeriesTable) Series() int              { return 0 }
func (t *SeriesTable) Find(string) int          { return -1 }
func (t *SeriesTable) Column(int) []uint16      { return nil }
func (t *SeriesTable) Each(int, func(int, int)) {}

func (c *Client) SeriesTables(_ context.Context, _ *core.RequestCtx, _ MatchQuery, metric string) (map[string]*SeriesTable, bool, Completeness, error) {
	return map[string]*SeriesTable{metric: {Metric: metric}}, false, Completeness{}, nil
}
