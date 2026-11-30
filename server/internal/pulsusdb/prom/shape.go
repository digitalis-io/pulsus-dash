package prom

import (
	"sort"

	"github.com/prometheus/prometheus/promql/parser"
)

// ValueType is the type of a query's top expression.
type ValueType string

// The value types.
const (
	ValueScalar  ValueType = "scalar"
	ValueString  ValueType = "string"
	ValueVector  ValueType = "vector"
	ValueMatrix  ValueType = "matrix"
	ValueUnknown ValueType = "unknown"
)

// BareSelector is a top-level selector with a metric name and no modifier, and its byte span
// in the text.
type BareSelector struct {
	Metric   string
	From, To int
}

// PartitionShape is a top-level aggregation by exactly one label that may be the parts of a
// whole (T22 §4.5, #175): `count by (L)` of anything (Metric empty), or `sum by (L)` of
// `rate(m[…])` or `increase(m[…])` of a named selector m (Metric m). The planner decides with
// the metric types whether a sum is a partition.
type PartitionShape struct {
	Count  bool
	Metric string
}

// Shape is what the planner reads from a query (plan #112 §4.3).
type Shape struct {
	Bare                 *BareSelector
	Metrics              []string
	HasHistogramQuantile bool
	ValueType            ValueType
	// Partition is the top-level `count by (L)` or `sum by (L) (rate|increase(m[…]))`; nil for
	// any other query.
	Partition *PartitionShape
}

// promParser is the one parser of the package: zero options (experimental functions, fill
// modifiers and unquoted UTF-8 names off). Options are per parser, so no package global of the
// upstream module is ever set; it is safe for concurrent use.
var promParser = parser.NewParser(parser.Options{})

func unknownShape() Shape { return Shape{Metrics: []string{}, ValueType: ValueUnknown} }

// ShapeOf reads the shape of text with the upstream parser (plan #112 §4.3). It never fails: a
// parse or type error, or a panic of the parser, gives the unknown shape.
func ShapeOf(text string) (s Shape) {
	defer func() {
		if recover() != nil {
			s = unknownShape()
		}
	}()
	expr, err := promParser.ParseExpr(text)
	if err != nil || expr == nil {
		return unknownShape()
	}
	s = Shape{Metrics: []string{}, ValueType: valueTypeOf(expr.Type())}
	if vs, ok := expr.(*parser.VectorSelector); ok && vs.Name != "" && vs.OriginalOffset == 0 && vs.OriginalOffsetExpr == nil &&
		vs.Timestamp == nil && vs.StartOrEnd == 0 && !vs.Anchored && !vs.Smoothed {
		s.Bare = &BareSelector{Metric: vs.Name, From: int(vs.PosRange.Start), To: int(vs.PosRange.End)}
	}
	s.Partition = partitionOf(expr)
	first := map[string]int{}
	parser.Inspect(expr, func(n parser.Node, _ []parser.Node) error {
		switch v := n.(type) {
		case *parser.VectorSelector:
			if v.Name == "" {
				break
			}
			if at, seen := first[v.Name]; !seen || int(v.PosRange.Start) < at {
				first[v.Name] = int(v.PosRange.Start)
			}
		case *parser.Call:
			if v.Func != nil && (v.Func.Name == "histogram_quantile" || v.Func.Name == "histogram_quantiles") {
				s.HasHistogramQuantile = true
			}
		}
		return nil
	})
	for name := range first {
		s.Metrics = append(s.Metrics, name)
	}
	sort.Slice(s.Metrics, func(i, j int) bool {
		a, b := s.Metrics[i], s.Metrics[j]
		if first[a] != first[b] {
			return first[a] < first[b]
		}
		return a < b
	})
	return s
}

func valueTypeOf(t parser.ValueType) ValueType {
	switch t {
	case parser.ValueTypeScalar:
		return ValueScalar
	case parser.ValueTypeString:
		return ValueString
	case parser.ValueTypeVector:
		return ValueVector
	case parser.ValueTypeMatrix:
		return ValueMatrix
	}
	return ValueUnknown
}

// partitionOf reads T22 §4.5's two partition forms at the top of expr (parentheses unwrapped):
// an aggregation `by` exactly one label, `count` of any expression, or `sum` of a `rate` or
// `increase` call over a range selector of one named metric. Anything else, `without`, or a
// grouping of zero or several labels gives nil.
func partitionOf(expr parser.Expr) *PartitionShape {
	expr = unparen(expr)
	agg, ok := expr.(*parser.AggregateExpr)
	if !ok || agg.Without || len(agg.Grouping) != 1 {
		return nil
	}
	switch agg.Op {
	case parser.COUNT:
		return &PartitionShape{Count: true}
	case parser.SUM:
	default:
		return nil
	}
	call, ok := unparen(agg.Expr).(*parser.Call)
	if !ok || call.Func == nil || (call.Func.Name != "rate" && call.Func.Name != "increase") || len(call.Args) != 1 {
		return nil
	}
	ms, ok := unparen(call.Args[0]).(*parser.MatrixSelector)
	if !ok {
		return nil
	}
	vs, ok := ms.VectorSelector.(*parser.VectorSelector)
	if !ok || vs.Name == "" {
		return nil
	}
	return &PartitionShape{Metric: vs.Name}
}

func unparen(e parser.Expr) parser.Expr {
	for {
		p, ok := e.(*parser.ParenExpr)
		if !ok {
			return e
		}
		e = p.Expr
	}
}
