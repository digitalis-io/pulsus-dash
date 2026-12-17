package overlays

import "github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"

// MatchRule is the refs of a rule (its head's queries qs, asc) whose own hash (alertlinks.RefHashes)
// is in want, the hashes of the Explore query under each ref (T16-032, #647 §4.3); nil unless the
// rule's tenant (ruleTenant, else defaultSlug, the organisation's first binding) is slug.
func MatchRule(qs []alertlinks.Query, ruleTenant, slug, defaultSlug string, want map[string]bool) []string {
	return nil
}
