package alertlinks

import "errors"

// The refusals of Expand.
var (
	ErrExpressionNone    = errors.New("alertlinks: the expression names no ref")
	ErrExpressionChained = errors.New("alertlinks: the expression names an expression")
)

// Expand expands an expression over qs.
func Expand(expr string, qs []Query) (string, error) { return "", nil }
