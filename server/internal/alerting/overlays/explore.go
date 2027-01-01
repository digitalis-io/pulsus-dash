package overlays

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The Explore overlay read (#647 §4.3; ALR-040, T16-032, T16-035): the rules of the request's
// tenant binding one of whose refs hashes as the Explore query, in the board read's shape with one
// synthetic panel, never with any query text.

// ExplorePanel is the synthetic panel of an Explore overlay rule.
const ExplorePanel = "explore"

// ruleScanBatch is the live rules one statement of the head scan reads, and the rules one call of
// the read filter decides.
const ruleScanBatch = 500

// exploreJSON is the JSON image of ExploreAlertOverlays (#647 §3.1).
type exploreJSON struct {
	Tenant string     `json:"tenant"`
	From   int64      `json:"from"`
	To     int64      `json:"to"`
	Rules  []ruleJSON `json:"rules"`
}

// MatchRule is the refs of a rule (its head's queries qs, asc) whose own hash (alertlinks.RefHashes)
// is in want, the hashes of the Explore query under each ref (T16-032, #647 §4.3); nil unless the
// rule's tenant (ruleTenant, else defaultSlug, the organisation's first binding) is slug.
func MatchRule(qs []alertlinks.Query, ruleTenant, slug, defaultSlug string, want map[string]bool) []string {
	tenant := ruleTenant
	if tenant == "" {
		tenant = defaultSlug
	}
	if tenant == "" || tenant != slug || len(want) == 0 {
		return nil
	}
	var out []string
	for ref, h := range alertlinks.RefHashes(qs) {
		if want[h] {
			out = append(out, ref)
		}
	}
	slices.Sort(out)
	return out
}

// ExploreOverlays implements core.AlertOverlays (§4.3): in one READ ONLY snapshot with a 5 s
// statement timeout, for a full scope, every live rule head in batches of 500 matched against
// hashes on the tenant binding slug; the matches through the read filter in chunks of 500 before
// any other read of them; per readable match, in uid order, the board read's image with the
// synthetic panel; the body encoded once. A rule whose queries do not decode is skipped.
func (s *Service) ExploreOverlays(ctx context.Context, rc *core.RequestCtx, tenant string, hashes []string, from, to time.Time) ([]byte, error) {
	full, _, err := rc.Scope.AnnotationScope()
	if err != nil {
		return nil, err
	}
	want := make(map[string]bool, len(hashes))
	for _, h := range hashes {
		want[h] = true
	}
	var body []byte
	err = s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, statementTimeout); err != nil {
			return err
		}
		out := exploreJSON{Tenant: tenant, From: from.UnixMilli(), To: to.UnixMilli(), Rules: []ruleJSON{}}
		if !full {
			// A restricted scope sees no rule (T16-023, until T10).
			b, err := json.Marshal(out)
			body = b
			return err
		}
		pol, err := s.policy(ctx, rc, tx)
		if err != nil {
			return err
		}
		bindings, err := tx.TenantBindings(ctx)
		if err != nil {
			return err
		}
		defaultSlug := ""
		if len(bindings) > 0 {
			// The evaluator's binding of a rule without a tenant (eval.ResolveBinding): the first by slug.
			defaultSlug = bindings[0].Slug
		}
		matched, err := matches(ctx, tx, tenant, defaultSlug, want)
		if err != nil {
			return err
		}
		rules, err := s.readableOf(ctx, rc, matched)
		if err != nil {
			return err
		}
		if out.Rules, err = s.build(ctx, tx, pol, rules, from, to); err != nil {
			return err
		}
		b, err := json.Marshal(out)
		body = b
		return err
	})
	if err := classify(ctx, err); err != nil {
		return nil, err
	}
	return body, nil
}

// matches scans every live rule head in id order, ruleScanBatch at a time, and returns the rules
// MatchRule matches, each with its synthetic Explore link.
func matches(ctx context.Context, tx *store.OrgTx, slug, defaultSlug string, want map[string]bool) ([]*linked, error) {
	var out []*linked
	after := uuid.Nil
	for {
		batch, err := tx.LiveRuleQueryBatch(ctx, after, ruleScanBatch)
		if err != nil {
			return nil, err
		}
		for _, r := range batch {
			var qs []alertlinks.Query
			if err := json.Unmarshal(r.Queries, &qs); err != nil {
				continue
			}
			refs := MatchRule(qs, r.Tenant, slug, defaultSlug, want)
			if len(refs) == 0 {
				continue
			}
			queryRefs := make([]string, len(qs))
			for i, q := range qs {
				queryRefs[i] = q.Ref
			}
			head := store.OverlayLink{Rule: r.Rule, Panel: ExplorePanel, Refs: refs, LinkState: "inSync", UID: r.UID, Kind: r.Kind,
				Title: r.Title, OwnerTeam: r.OwnerTeam, Paused: r.Paused, Missing: r.Missing, Severity: r.Severity, For: r.For, Condition: r.Condition,
				QueryRefs: queryRefs}
			out = append(out, &linked{head: head, links: []store.OverlayLink{head}})
		}
		if len(batch) < ruleScanBatch {
			return out, nil
		}
		after = batch[len(batch)-1].Rule
	}
}

// readableOf keeps the rules the read filter lets the caller read, asked ruleScanBatch at a time
// with the rules as this snapshot sees them (#530), in uid order.
func (s *Service) readableOf(ctx context.Context, rc *core.RequestCtx, rules []*linked) ([]*linked, error) {
	out := make([]*linked, 0, len(rules))
	for chunk := range slices.Chunk(rules, ruleScanBatch) {
		refs := make([]core.RuleAuthzRef, len(chunk))
		for i, r := range chunk {
			refs[i] = core.RuleAuthzRef{ID: r.head.Rule, UID: r.head.UID, OwnerTeam: r.head.OwnerTeam}
		}
		ok, err := s.filter(ctx, rc, refs)
		if err != nil {
			return nil, err
		}
		for _, r := range chunk {
			if slices.Contains(ok, r.head.Rule) {
				out = append(out, r)
			}
		}
	}
	slices.SortFunc(out, func(a, b *linked) int { return strings.Compare(a.head.UID, b.head.UID) })
	return out, nil
}
