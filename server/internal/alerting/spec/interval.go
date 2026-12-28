package spec

import (
	"slices"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
)

// DataInterval is q's data interval in ms (#888, ADR-0092): its own scrapeMs, else, for an
// expression, the largest of the queries of qs it names, through expressions too; 0, the default,
// when none has one. Whatever wrote the rule (the editor, the API, a document), its tick, preview
// and backtest get the same.
func DataInterval(qs []Query, q Query) int64 {
	seen := map[string]bool{}
	var of func(q Query) int64
	of = func(q Query) int64 {
		switch {
		case q.ScrapeMs != nil:
			return *q.ScrapeMs
		case q.Lang != "expression" || seen[q.Ref]:
			return 0
		}
		seen[q.Ref] = true // a circle ends here; the expansion refuses it
		var ms int64
		for _, ref := range alertlinks.ReferencedRefs(q.Text) {
			if i := slices.IndexFunc(qs, func(d Query) bool { return d.Ref == ref }); i >= 0 {
				ms = max(ms, of(qs[i]))
			}
		}
		return ms
	}
	return of(q)
}
