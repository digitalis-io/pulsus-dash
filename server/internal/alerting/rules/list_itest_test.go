//go:build itest

package rules

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-list-filters (plan #529 §5): the rule list's team, folder, kind and severity filters,
// its link facets and the board filter's checks, over fixture F85.

// testAuthz is the authoriser of the list and option tests: a rule is readable while its owner team
// is in readTeams (nil: every team) and its uid not in hidden; RuleAllowed (the re-check)
// also refuses the uids in revoked, which ReadableRules still lists (a revocation landing after
// the set was built). board.read is refused on denied. boardErr and readErr make the board and
// rule checks fail; afterSet runs once, after the first readable set is built.
type testAuthz struct {
	t        *testing.T
	superURL string

	mu                      sync.Mutex
	readTeams               map[string]bool
	hidden, revoked, denied map[string]bool
	// noWrite are the teams whose rules the caller may read but not write (#682).
	noWrite           map[string]bool
	boardErr, readErr bool
	afterSet          func()
	// stall holds each read check this long, or until its context ends (review r1 #2);
	// stallSet holds ReadableRules the same way (review r2).
	stall, stallSet time.Duration
}

var _ core.Authorizer = (*testAuthz)(nil)

var errTestAuthz = errors.New("test authoriser down")

func (a *testAuthz) reads(uid, team string) bool {
	return (a.readTeams == nil || a.readTeams[team]) && !a.hidden[uid]
}

func (a *testAuthz) ReadableRules(ctx context.Context, rc *core.RequestCtx) (core.RuleSet, error) {
	a.mu.Lock()
	stall := a.stallSet
	a.mu.Unlock()
	if stall > 0 {
		select {
		case <-ctx.Done():
			return core.RuleSet{}, ctx.Err()
		case <-time.After(stall):
		}
	}
	rows := storetest.QueryRows(a.t, a.superURL, `SELECT r.id::text, r.uid, coalesce(v.spec->>'ownerTeam', '')
		FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
		WHERE r.org_id = $1 AND r.deleted_at IS NULL ORDER BY r.id`, uuid.UUID(rc.Org))
	a.mu.Lock()
	set := core.RuleSet{IDs: []uuid.UUID{}, OwnerTeams: []string{}}
	for _, r := range rows {
		if a.reads(r[1], r[2]) {
			set.IDs = append(set.IDs, uuid.MustParse(r[0]))
			set.OwnerTeams = append(set.OwnerTeams, r[2])
		}
	}
	hook := a.afterSet
	a.afterSet = nil
	a.mu.Unlock()
	if hook != nil {
		hook()
	}
	return set, nil
}

func (a *testAuthz) RuleAllowed(ctx context.Context, _ *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	a.mu.Lock()
	stall := a.stall
	a.mu.Unlock()
	if stall > 0 {
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(stall):
		}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.readErr {
		return false, errTestAuthz
	}
	if p != core.PermRuleRead {
		return !a.noWrite[r.OwnerTeam], nil
	}
	return a.reads(r.UID, r.OwnerTeam) && !a.revoked[r.UID], nil
}

func (a *testAuthz) TeamRulesWritable(_ context.Context, _ *core.RequestCtx, team string) (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return !a.noWrite[team], nil
}

// Holds lets every route through: the tests ask about the rule and the board.
func (*testAuthz) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

func (a *testAuthz) BoardAllowed(_ context.Context, _ *core.RequestCtx, _ core.Permission, board string) (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.boardErr {
		return false, errTestAuthz
	}
	return !a.denied[board], nil
}

func (a *testAuthz) set(f func(a *testAuthz)) {
	a.mu.Lock()
	defer a.mu.Unlock()
	f(a)
}

// zeroHash is a link's source query hash in the fixtures.
var zeroHash = "sha256:" + strings.Repeat("0", 64)

// ruleSpec is a minimal valid rule: one PromQL query, threshold (or absence, noData over 5m).
func ruleSpec(t *testing.T, title, team, query, kind, severity string, links [][2]string) []byte {
	t.Helper()
	cond := map[string]any{"type": "threshold", "ref": "A", "op": "above", "value": 1}
	if kind == "absence" {
		cond = map[string]any{"type": "noData", "ref": "A", "over": "5m"}
	}
	m := map[string]any{"title": title, "ownerTeam": team, "kind": kind, "severity": severity, "interval": "1m", "for": "5m",
		"queries": []any{map[string]any{"ref": "A", "lang": "promql", "text": query}}, "condition": cond}
	if len(links) > 0 {
		ls := make([]any, 0, len(links))
		for _, l := range links {
			ls = append(ls, map[string]any{"board": l[0], "panel": l[1], "refs": []string{"A"}, "origin": false,
				"source": map[string]any{"boardVersion": 1, "queryHash": zeroHash}})
		}
		m["links"] = ls
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// createRule creates a rule through the service (the local principal) and returns its uid.
func (e *env) createRule(t *testing.T, org core.OrgID, spec []byte) string {
	t.Helper()
	r, err := e.svc.CreateRule(itestCtx(t), e.rc(org), spec)
	if err != nil {
		t.Fatalf("create %s: %v", spec, err)
	}
	return r.UID
}

// liveBoard inserts a live board of org in its root folder (made if missing).
func (e *env) liveBoard(t *testing.T, org core.OrgID, uid, title string) {
	t.Helper()
	storetest.Exec(t, e.db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING",
		uuid.UUID(org))
	storetest.Exec(t, e.db.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag)
		SELECT $1, gen_random_uuid(), $2, f.id, $3, 1, 1 FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`, uuid.UUID(org), uid, title)
}

// intoFolder makes the folder (uid, title) of org if missing and moves the rules uids into it.
func (e *env) intoFolder(t *testing.T, org core.OrgID, folder, title string, uids ...string) {
	t.Helper()
	storetest.Exec(t, e.db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), $2, $3, '/' || $2 || '/') ON CONFLICT (org_id, uid) DO NOTHING",
		uuid.UUID(org), folder, title)
	storetest.Exec(t, e.db.SuperURL, `UPDATE alert_rules r SET folder_id = f.id FROM folders f
		WHERE f.org_id = r.org_id AND f.uid = $2 AND r.org_id = $1 AND r.uid = ANY($3::text[])`, uuid.UUID(org), folder, uids)
}

// f85 is fixture F85 (plan #529 §5) in the bootstrap organisation: rules titled r01…r85 and the live
// boards checkout-overview and payments. mod, when set, changes rule n's links before it is made.
// It returns each title's uid.
func (e *env) f85(t *testing.T, mod func(n int, links [][2]string) [][2]string) map[string]string {
	t.Helper()
	e.liveBoard(t, e.org, "checkout-overview", "Checkout overview")
	e.liveBoard(t, e.org, "payments", "Payments")
	uids := map[string]string{}
	var ops []string
	for n := 1; n <= 85; n++ {
		title := fmt.Sprintf("r%02d", n)
		team, query, kind, sev := "payments", "up", "threshold", "SEV2"
		var links [][2]string
		switch {
		case n <= 10:
			team, links = "checkout", [][2]string{{"checkout-overview", "p1"}}
		case n <= 34:
			links = [][2]string{{"payments", "p1"}}
			if n == 11 {
				links = append(links, [2]string{"payments", "p2"}, [2]string{"checkout-overview", "p9"})
			}
		case n <= 44:
			team = "checkout"
		case n >= 80 && n <= 84:
			kind = "absence"
		}
		if n <= 2 || (n >= 35 && n <= 37) {
			query = "sum(rate(http_requests_total[5m]))"
		}
		if n <= 2 || (n >= 35 && n <= 39) {
			sev = "SEV1"
		}
		if mod != nil {
			links = mod(n, links)
		}
		uid := e.createRule(t, e.org, ruleSpec(t, title, team, query, kind, sev, links))
		uids[title] = uid
		if n >= 60 && n <= 69 {
			ops = append(ops, uid)
		}
	}
	e.intoFolder(t, e.org, "ops", "Ops", ops...)
	return uids
}

// titles is r<from>…r<to>.
func titles(from, to int) []string {
	var out []string
	for n := from; n <= to; n++ {
		out = append(out, fmt.Sprintf("r%02d", n))
	}
	return out
}

// listed is a rule list read page by page (limit 50): the titles, each page's size, the first
// page's facets and its body.
type listed struct {
	titles []string
	pages  []int
	facets [2]int64
	status int
	first  []byte
}

func listTitles(t *testing.T, h http.Handler, query string) listed {
	t.Helper()
	var out listed
	cursor := ""
	for page := 0; page < 10; page++ {
		path := rulesPath + "?limit=50"
		if query != "" {
			path += "&" + query
		}
		if cursor != "" {
			path += "&cursor=" + url.QueryEscape(cursor)
		}
		r := do(t, h, http.MethodGet, path, nil, "")
		out.status = r.status
		if r.status != http.StatusOK {
			return out
		}
		var body struct {
			Items []struct {
				Title string `json:"title"`
			} `json:"items"`
			NextCursor string           `json:"nextCursor"`
			Facets     map[string]int64 `json:"facets"`
		}
		if err := json.Unmarshal(r.raw, &body); err != nil {
			t.Fatal(err)
		}
		if page == 0 {
			out.facets = [2]int64{body.Facets["linked"], body.Facets["standalone"]}
			out.first = r.raw
		}
		out.pages = append(out.pages, len(body.Items))
		for _, it := range body.Items {
			out.titles = append(out.titles, it.Title)
		}
		if body.NextCursor == "" {
			break
		}
		cursor = body.NextCursor
	}
	slices.Sort(out.titles)
	return out
}

func TestRuleListFilters(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.f85(t, nil)
			h := handler(e.svc, e.org)
			all := listTitles(t, h, "")
			if len(all.titles) != 85 || !slices.Equal(all.pages, []int{50, 35}) || all.facets != [2]int64{34, 51} {
				t.Errorf("(a) no filter: %d rules in pages %v, facets %v; want 85 in [50 35], facets [34 51]", len(all.titles), all.pages, all.facets)
			}
			cat := func(parts ...[]string) []string {
				var out []string
				for _, p := range parts {
					out = append(out, p...)
				}
				slices.Sort(out)
				return out
			}
			for _, tc := range []struct {
				name, query string
				want        []string
				facets      [2]int64
			}{
				{"(b) board", "board=checkout-overview", titles(1, 11), [2]int64{11, 0}},
				{"(c) q", "q=http_requests_total", cat(titles(1, 2), titles(35, 37)), [2]int64{2, 3}},
				{"(d) team", "team=checkout", cat(titles(1, 10), titles(35, 44)), [2]int64{10, 10}},
				{"(e) linked team", "link=linked&team=checkout", titles(1, 10), [2]int64{10, 10}},
				{"(f) kind", "kind=absence", titles(80, 84), [2]int64{0, 5}},
				{"(g) kinds", "kind=threshold,absence", titles(1, 85), [2]int64{34, 51}},
				{"(h) severity", "severity=SEV1", cat(titles(1, 2), titles(35, 39)), [2]int64{2, 5}},
				{"(i) severity team standalone", "severity=SEV1&team=checkout&link=standalone", titles(35, 39), [2]int64{2, 5}},
				{"(j) folder ops", "folder=ops", titles(60, 69), [2]int64{0, 10}},
				{"(k) folder root", "folder=root", cat(titles(1, 59), titles(70, 85)), [2]int64{34, 41}},
				{"(l) folder unknown", "folder=nope", nil, [2]int64{0, 0}},
			} {
				got := listTitles(t, h, tc.query)
				if got.status != http.StatusOK || !slices.Equal(got.titles, tc.want) || got.facets != tc.facets {
					t.Errorf("%s ?%s: %d %v facets %v; want %v facets %v", tc.name, tc.query, got.status, got.titles, got.facets, tc.want, tc.facets)
				}
			}
		})
	}
}

// listBody is a list answer without its applied member: what two requests that differ only in the
// filter value they echo must agree on.
func listBody(t *testing.T, raw []byte) []byte {
	t.Helper()
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("%s: %v", raw, err)
	}
	delete(m, "applied")
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestRuleListHiddenFolder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			uids := e.f85(t, func(n int, links [][2]string) [][2]string {
				switch n {
				case 12:
					return append(links, [2]string{"gone-b", "p1"})
				case 13:
					return append(links, [2]string{"deny-b", "p1"})
				}
				return links
			})
			e.liveBoard(t, e.org, "deny-b", "Denied")
			e.intoFolder(t, e.org, "hidden", "Hidden", uids["r85"])
			az := &testAuthz{t: t, superURL: e.db.SuperURL, hidden: map[string]bool{uids["r85"]: true}, denied: map[string]bool{"deny-b": true}}
			svc := NewWith(e.app, nil, Options{Authz: az})
			h := gateway.New(gateway.Deps{AlertRules: svc, Org: e.org, Authz: az})
			hidden := listTitles(t, h, "folder=hidden")
			nope := listTitles(t, h, "folder=nope")
			if hidden.status != http.StatusOK || len(hidden.titles) != 0 || hidden.facets != [2]int64{} ||
				!bytes.Equal(listBody(t, hidden.first), listBody(t, nope.first)) {
				t.Errorf("folder=hidden %d %v facets %v, body %s; want [] {0 0} as folder=nope %s", hidden.status, hidden.titles, hidden.facets,
					hidden.first, nope.first)
			}
			if all := listTitles(t, h, ""); all.facets != [2]int64{34, 50} || len(all.titles) != 84 {
				t.Errorf("unfiltered: %d rules, facets %v; want 84 and [34 50]", len(all.titles), all.facets)
			}
			for _, b := range []string{"gone-b", "deny-b"} {
				got := listTitles(t, h, "board="+b)
				if got.status != http.StatusOK || len(got.titles) != 0 || got.facets != [2]int64{} ||
					!bytes.Equal(listBody(t, got.first), listBody(t, nope.first)) {
					t.Errorf("board=%s: %d %v facets %v; want [] {0 0}", b, got.status, got.titles, got.facets)
				}
			}
			az.set(func(a *testAuthz) { a.boardErr = true })
			if got := listTitles(t, h, "board=deny-b"); got.status != http.StatusServiceUnavailable {
				t.Errorf("board=deny-b with the authoriser down: %d, want 503", got.status)
			}
		})
	}
}

// itest:rule-list-filters, link states (plan #579 §5, ALR-102 AC): over F85, with r03 and r04
// unlinked and r05–r07 drifted, the facets count each state among the linked rules, the link
// filter keeps the rules with a link in that state, an unknown value is refused, and a rule the
// caller cannot read is in no count.
func TestListLinkFacets(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			uids := e.f85(t, nil)
			storetest.Exec(t, e.db.SuperURL, `UPDATE alert_rule_links SET link_state = 'inSync', drift = NULL, unlinked_reason = NULL,
				panel_query_hash = source_query_hash, checked_at = now(), checked_board_version = 1, checked_board_deleted = false`)
			set := func(state, col, val string, titles ...string) {
				ids := make([]string, 0, len(titles))
				for _, ti := range titles {
					ids = append(ids, uids[ti])
				}
				hash := "panel_query_hash"
				if state == "unlinked" {
					hash = "NULL"
				}
				storetest.Exec(t, e.db.SuperURL, `UPDATE alert_rule_links l SET link_state = $1, `+col+` = $2, panel_query_hash = `+hash+`
					FROM alert_rules r WHERE r.id = l.rule_id AND r.uid = ANY($3::text[])`, state, val, ids)
			}
			set("unlinked", "unlinked_reason", "panelRemoved", "r03", "r04")
			set("drifted", "drift", "panel", "r05", "r06", "r07")
			az := &testAuthz{t: t, superURL: e.db.SuperURL}
			h := gateway.New(gateway.Deps{AlertRules: NewWith(e.app, nil, Options{Authz: az}), Org: e.org, Authz: az})
			facets := func() map[string]int64 {
				r := do(t, h, http.MethodGet, rulesPath+"?limit=1", nil, "")
				var body struct {
					Facets map[string]int64 `json:"facets"`
				}
				if r.status != http.StatusOK || json.Unmarshal(r.raw, &body) != nil {
					t.Fatalf("list: %d %s", r.status, r.raw)
				}
				return body.Facets
			}
			if f := facets(); f["linked"] != 34 || f["standalone"] != 51 || f["unlinked"] != 2 || f["drifted"] != 3 {
				t.Errorf("facets %v, want linked 34, standalone 51, unlinked 2, drifted 3", f)
			}
			if got := listTitles(t, h, "link=unlinked"); got.status != http.StatusOK || !slices.Equal(got.titles, []string{"r03", "r04"}) {
				t.Errorf("link=unlinked: %d %v, want [r03 r04]", got.status, got.titles)
			}
			if got := listTitles(t, h, "link=drifted"); got.status != http.StatusOK || !slices.Equal(got.titles, []string{"r05", "r06", "r07"}) {
				t.Errorf("link=drifted: %d %v, want [r05 r06 r07]", got.status, got.titles)
			}
			if r := do(t, h, http.MethodGet, rulesPath+"?link=bogus", nil, ""); r.status != http.StatusBadRequest ||
				!slices.Equal(fieldsOf(r), []string{"/link rules.link.invalid"}) {
				t.Errorf("link=bogus: %d %s, want 400 /link rules.link.invalid", r.status, r.raw)
			}
			az.set(func(a *testAuthz) { a.hidden = map[string]bool{uids["r05"]: true, uids["r03"]: true} })
			if f := facets(); f["linked"] != 32 || f["unlinked"] != 1 || f["drifted"] != 2 {
				t.Errorf("facets with r03 and r05 unreadable %v, want linked 32, unlinked 1, drifted 2", f)
			}
		})
	}
}
