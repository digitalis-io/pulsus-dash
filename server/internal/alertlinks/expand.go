package alertlinks

import (
	"errors"
	"fmt"
	"strings"
)

// The refusals of Expand (T07 §4.14 v1; the rule spec's queries.expression.none and
// queries.expression.chained).
var (
	ErrExpressionNone    = errors.New("alertlinks: the expression names no ref")
	ErrExpressionChained = errors.New("alertlinks: the expression names an expression")
)

// Expand is the expression expr over the queries qs as one query (T07 §4.14 v1, the client's
// expansion and wire/fixtures/expressions/expand.json): each ref token, by ReferencedRefs' rules,
// is replaced by "(" + that data query's text + "\n)", so a # comment at the end of the text
// cannot swallow the closing parenthesis. A ref not in qs is a *MissingRefError, a ref to an
// expression ErrExpressionChained, and an expression naming no ref ErrExpressionNone; the first
// problem in text order wins.
func Expand(expr string, qs []Query) (string, error) {
	byRef := make(map[string]Query, len(qs))
	for _, q := range qs {
		if _, dup := byRef[q.Ref]; !dup {
			byRef[q.Ref] = q
		}
	}
	var b strings.Builder
	var err error
	from, n := 0, 0
	scanRefs(expr, func(at int) {
		n++
		if err != nil {
			return
		}
		ref := expr[at : at+1]
		q, ok := byRef[ref]
		switch {
		case !ok:
			err = &MissingRefError{Ref: ref}
			return
		case q.Lang == "expression":
			err = fmt.Errorf("%w: %s", ErrExpressionChained, ref)
			return
		}
		b.WriteString(expr[from:at])
		b.WriteString("(")
		b.WriteString(q.Text)
		b.WriteString("\n)")
		from = at + 1
	})
	switch {
	case err != nil:
		return "", err
	case n == 0:
		return "", ErrExpressionNone
	}
	b.WriteString(expr[from:])
	return b.String(), nil
}
