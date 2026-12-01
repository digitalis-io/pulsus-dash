package prom

import (
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// RankBy is the statistic a stable top-k ranks by (SRF-079, T07-032); RankNone ranks per step.
type RankBy string

// The statistics.
const (
	RankNone RankBy = ""
	RankMean RankBy = "mean"
	RankMax  RankBy = "max"
	RankP95  RankBy = "p95"
	RankLast RankBy = "last"
)

// MaxStableK is the largest k a stable top-k selects.
const MaxStableK = 1000

// WrapOp is one outer operation of a ranked query.
type WrapOp uint8

// The outer operations.
const (
	WrapAdd WrapOp = iota
	WrapSub
	WrapMul
	WrapDiv
	WrapNeg
	WrapSort
	WrapSortDesc
)

// Wrap is one outer operation: C is the literal of Add to Div; ScalarLeft means c op v.
type Wrap struct {
	Op         WrapOp
	C          float64
	ScalarLeft bool
}

// Rank is an applied stable top-k.
type Rank struct {
	Op       string
	K        int
	By       RankBy
	Grouping []string
	Without  bool
	Wraps    []Wrap
}

// RankDecline is why a ranked request runs per step.
type RankDecline string

// The declines.
const (
	DeclineK       RankDecline = "k"
	DeclineShape   RankDecline = "shape"
	DeclineTooMany RankDecline = "too_many"
)

// RankWire is the wire form of a plan's rank.
type RankWire struct {
	Applied bool   `json:"applied"`
	Op      string `json:"op,omitempty"`
	K       int    `json:"k,omitempty"`
	Grouped bool   `json:"grouped,omitempty"`
	By      string `json:"by"`
	Reason  string `json:"reason,omitempty"`
	Series  int    `json:"series,omitempty"`
}

// Stream is a source of range series.
type Stream interface {
	Next() (*pulsusdb.Series, error)
	Completeness() pulsusdb.Completeness
}

// SelectRanked is a stub.
func SelectRanked(s Stream, _ Rank) (out Stream, tooMany bool, n int, err error) {
	return s, false, 0, nil
}

func statistic(_ *pulsusdb.Series, _ RankBy) float64 { return 0 }
