//go:build itest

package rules

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestRuleFilterOptions (plan #529 §5): GET /alerting/rule-filter-options pages the boards, teams
// and folders of the readable rules in keyset pages of at most 50, never offering a value only
// unreadable rules carry, a board the caller may not read, or a board that is not live.

const optionsPath = "/api/dash/v1/alerting/rule-filter-options"

type option struct {
	Value  string `json:"value"`
	Label  string `json:"label"`
	Detail string `json:"detail"`
}

type optionPage struct {
	status int
	items  []option
	next   string
}

func optionsOf(t *testing.T, h http.Handler, field, q, cursor string) optionPage {
	t.Helper()
	path := optionsPath + "?field=" + field
	if q != "" {
		path += "&q=" + url.QueryEscape(q)
	}
	if cursor != "" {
		path += "&cursor=" + url.QueryEscape(cursor)
	}
	r := do(t, h, http.MethodGet, path, nil, "")
	out := optionPage{status: r.status}
	if r.status != http.StatusOK {
		return out
	}
	var body struct {
		Items []option `json:"items"`
		Next  string   `json:"next"`
	}
	if err := json.Unmarshal(r.raw, &body); err != nil {
		t.Fatalf("%s: %v", r.raw, err)
	}
	out.items, out.next = body.Items, body.Next
	return out
}

// allOptions reads every page (at most 20): the values of each page and whether the last page
// has no next.
func allOptions(t *testing.T, h http.Handler, field, q string) ([][]option, int) {
	t.Helper()
	var pages [][]option
	cursor := ""
	for range 20 {
		p := optionsOf(t, h, field, q, cursor)
		if p.status != http.StatusOK {
			return pages, p.status
		}
		pages = append(pages, p.items)
		if p.next == "" {
			return pages, http.StatusOK
		}
		cursor = p.next
	}
	t.Fatalf("%s %q: more than 20 pages", field, q)
	return nil, 0
}

func values(pages ...[]option) []string {
	var out []string
	for _, p := range pages {
		for _, o := range p {
			out = append(out, o.Value)
		}
	}
	return out
}

func seq(format string, from, to int) []string {
	var out []string
	for i := from; i <= to; i++ {
		out = append(out, fmt.Sprintf(format, i))
	}
	return out
}

func sizes(pages [][]option) []int {
	var out []int
	for _, p := range pages {
		out = append(out, len(p))
	}
	return out
}

// cursorKey decodes an options cursor: base64url JSON {"s": sort, "v": value}.
func cursorKey(t *testing.T, c string) [2]string {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(c)
	if err != nil {
		t.Fatalf("cursor %q: %v", c, err)
	}
	var k struct {
		S string `json:"s"`
		V string `json:"v"`
	}
	if err := json.Unmarshal(b, &k); err != nil {
		t.Fatalf("cursor %s: %v", b, err)
	}
	return [2]string{k.S, k.V}
}

func TestRuleFilterOptions(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			pending := ""
			e.svc.newUID = func() (string, error) { return pending, nil }
			create := func(org core.OrgID, uid, team string, links [][2]string) {
				t.Helper()
				pending = uid
				if got := e.createRule(t, org, ruleSpec(t, uid, team, "up", "threshold", "SEV2", links)); got != uid {
					t.Fatalf("uid %s, want %s", got, uid)
				}
			}
			// q1…q260, team t(i−1); q201…q260 linked to co-01…co-60 ("Checkout", root). q1 also
			// links to the absent co-gone and the live, denied co-denied (7).
			storetest.Exec(t, e.db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING",
				uuid.UUID(e.org))
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag)
				SELECT $1, gen_random_uuid(), 'co-' || lpad(i::text, 2, '0'), f.id, 'Checkout', 1, 1
				FROM generate_series(1, 60) i, folders f WHERE f.org_id = $1 AND f.uid = 'root'`, uuid.UUID(e.org))
			for _, b := range []string{"co-denied", "co-secret", "co-moved"} {
				e.liveBoard(t, e.org, b, "Checkout")
			}
			for i := 1; i <= 260; i++ {
				var links [][2]string
				if i > 200 {
					links = [][2]string{{fmt.Sprintf("co-%02d", i-200), "p1"}}
				}
				if i == 1 {
					links = [][2]string{{"co-gone", "p1"}, {"co-denied", "p1"}}
				}
				create(e.org, fmt.Sprintf("q%d", i), fmt.Sprintf("t%03d", i-1), links)
			}
			// q1…q200 in ops-1…ops-200, "Operations" but ops-1 "Operations (old)".
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO folders (org_id, id, uid, title, path)
				SELECT $1, gen_random_uuid(), 'ops-' || i, CASE WHEN i = 1 THEN 'Operations (old)' ELSE 'Operations' END, '/ops-' || i || '/'
				FROM generate_series(1, 200) i`, uuid.UUID(e.org))
			storetest.Exec(t, e.db.SuperURL, `UPDATE alert_rules r SET folder_id = f.id FROM folders f
				WHERE f.org_id = r.org_id AND r.org_id = $1 AND r.uid ~ '^q[0-9]+$' AND substr(r.uid, 2)::int <= 200
				  AND f.uid = 'ops-' || substr(r.uid, 2)`, uuid.UUID(e.org))
			// s: unreadable (team secret, folder hidden, board co-secret). m: team moved, folder
			// fmoved, board co-moved; moved to team gone once the readable set is built.
			create(e.org, "s", "secret", [][2]string{{"co-secret", "p1"}})
			create(e.org, "m", "moved", [][2]string{{"co-moved", "p1"}})
			e.intoFolder(t, e.org, "hidden", "Hidden", "s")
			e.intoFolder(t, e.org, "fmoved", "Moved", "m")
			readTeams := map[string]bool{"moved": true}
			for i := range 260 {
				readTeams[fmt.Sprintf("t%03d", i)] = true
			}
			az := &testAuthz{t: t, superURL: e.db.SuperURL, readTeams: readTeams, denied: map[string]bool{"co-denied": true}}
			az.afterSet = func() {
				head, err := e.svc.GetRule(itestCtx(t), e.rc(e.org), "m")
				if err != nil {
					t.Fatal(err)
				}
				if _, err := e.svc.SaveRule(itestCtx(t), e.rc(e.org), "m", head.ETag,
					ruleSpec(t, "m", "gone", "up", "threshold", "SEV2", [][2]string{{"co-moved", "p1"}})); err != nil {
					t.Fatal(err)
				}
			}
			svc := NewWith(e.app, nil, Options{Authz: az})
			h := gateway.New(gateway.Deps{AlertRules: svc, Org: e.org, Authz: az})
			forbidden := []string{"secret", "gone", "moved", "hidden", "fmoved", "co-secret", "co-moved", "co-gone", "co-denied"}
			noForbidden := func(name string, pages [][]option) {
				t.Helper()
				for _, v := range values(pages...) {
					if slices.Contains(forbidden, v) {
						t.Errorf("%s offers %s", name, v)
					}
				}
			}

			// (1) Teams.
			teams, st := allOptions(t, h, "team", "")
			if st != http.StatusOK || !slices.Equal(values(teams...), seq("t%03d", 0, 259)) || !slices.Equal(sizes(teams), []int{50, 50, 50, 50, 50, 10}) {
				t.Errorf("(1) teams: %d %v in %v", st, values(teams...), sizes(teams))
			}
			noForbidden("(1) teams", teams)
			for _, p := range teams {
				for _, o := range p {
					if o.Label != o.Value || o.Detail != "" {
						t.Errorf("(1) team option %+v, want label = value and no detail", o)
					}
				}
			}
			// (2) Folders matching ops-1: 111, "Operations (old)" sorts last.
			folders, st := allOptions(t, h, "folder", "ops-1")
			fv := values(folders...)
			if st != http.StatusOK || len(fv) != 111 || !slices.Equal(sizes(folders), []int{50, 50, 11}) || fv[len(fv)-1] != "ops-1" {
				t.Errorf("(2) folders: %d %v in %v", st, fv, sizes(folders))
			}
			if len(folders) == 0 {
				t.Errorf("(2) no folder pages")
			} else if last := folders[len(folders)-1]; len(last) > 0 && (last[len(last)-1].Label != "Operations (old)" || last[len(last)-1].Detail != "ops-1") {
				t.Errorf("(2) ops-1 option %+v", last[len(last)-1])
			}
			noForbidden("(2) folders", folders)
			// (3) Boards titled Checkout.
			p1 := optionsOf(t, h, "board", "Checkout", "")
			if p1.status != http.StatusOK || !slices.Equal(values(p1.items), seq("co-%02d", 1, 50)) || p1.next == "" ||
				cursorKey(t, p1.next) != [2]string{"Checkout", "co-50"} {
				t.Fatalf("(3) boards page 1: %d %v next %q", p1.status, values(p1.items), p1.next)
			}
			p2 := optionsOf(t, h, "board", "Checkout", p1.next)
			if p2.status != http.StatusOK || !slices.Equal(values(p2.items), seq("co-%02d", 51, 60)) || p2.next != "" {
				t.Errorf("(3) boards page 2: %d %v next %q", p2.status, values(p2.items), p2.next)
			}
			details := map[string]bool{}
			for _, o := range append(slices.Clone(p1.items), p2.items...) {
				if o.Label != "Checkout" || details[o.Detail] {
					t.Errorf("(3) board option %+v: label or a repeated detail", o)
				}
				details[o.Detail] = true
				if o.Value == "co-60" && o.Detail != "Root · co-60" {
					t.Errorf("(3) co-60 detail %q, want Root · co-60", o.Detail)
				}
			}
			// (4) No page of any field holds an unreadable, moved or refused value.
			for _, f := range []string{"board", "team", "folder"} {
				pages, _ := allOptions(t, h, f, "")
				noForbidden("(4) "+f, pages)
			}
			// (6) The list takes the values found.
			for q, want := range map[string]string{"team=t259": "q260", "board=co-60": "q260", "folder=ops-1": "q1"} {
				if got := listTitles(t, h, q); !slices.Equal(got.titles, []string{want}) {
					t.Errorf("(6) list ?%s: %v, want [%s]", q, got.titles, want)
				}
			}
			// (7) An authoriser error answers 503 without items.
			az.set(func(a *testAuthz) { a.boardErr = true })
			if p := optionsOf(t, h, "board", "", ""); p.status != http.StatusServiceUnavailable || len(p.items) != 0 {
				t.Errorf("(7) board options with board.read down: %d %v, want 503", p.status, p.items)
			}
			az.set(func(a *testAuthz) { a.boardErr, a.readErr = false, true })
			if p := optionsOf(t, h, "team", "", ""); p.status != http.StatusServiceUnavailable || len(p.items) != 0 {
				t.Errorf("(7) team options with the read check down: %d %v, want 503", p.status, p.items)
			}
			az.set(func(a *testAuthz) { a.readErr = false })
			// (8) q6 (t005's only rule) revoked after the set was built: t005 absent, pages full.
			az.set(func(a *testAuthz) { a.revoked = map[string]bool{"q6": true} })
			teams, _ = allOptions(t, h, "team", "")
			want := slices.DeleteFunc(seq("t%03d", 0, 259), func(s string) bool { return s == "t005" })
			if !slices.Equal(values(teams...), want) || !slices.Equal(sizes(teams), []int{50, 50, 50, 50, 50, 9}) {
				t.Errorf("(8) teams after revoking q6: %v in %v", values(teams...), sizes(teams))
			}
			az.set(func(a *testAuthz) { a.revoked = nil })

			// (5) A second organisation: cb-01…cb-70 ("Checkout"), one rule each.
			org2 := e.newOrg(t, "second")
			storetest.Exec(t, e.db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING",
				uuid.UUID(org2))
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag)
				SELECT $1, gen_random_uuid(), 'cb-' || lpad(i::text, 2, '0'), f.id, 'Checkout', 1, 1
				FROM generate_series(1, 70) i, folders f WHERE f.org_id = $1 AND f.uid = 'root'`, uuid.UUID(org2))
			for i := 1; i <= 70; i++ {
				create(org2, fmt.Sprintf("cr%d", i), "cb", [][2]string{{fmt.Sprintf("cb-%02d", i), "p1"}})
			}
			h2 := gateway.New(gateway.Deps{AlertRules: svc, Org: org2, Authz: az})
			deny := map[string]bool{"cb-02": true}
			for i := 4; i <= 20; i += 2 {
				deny[fmt.Sprintf("cb-%02d", i)] = true
			}
			az.set(func(a *testAuthz) { a.denied, a.readTeams["cb"] = deny, true })
			q1 := optionsOf(t, h2, "board", "Checkout", "")
			want1 := append(append([]string{"cb-01"}, seq("cb-%02d", 3, 19)...), seq("cb-%02d", 21, 60)...)
			want1 = slices.DeleteFunc(want1, func(s string) bool { return deny[s] })
			if q1.status != http.StatusOK || !slices.Equal(values(q1.items), want1) || q1.next == "" {
				t.Errorf("(5) page 1: %d %v next %q, want %v", q1.status, values(q1.items), q1.next, want1)
			} else if q2 := optionsOf(t, h2, "board", "Checkout", q1.next); !slices.Equal(values(q2.items), seq("cb-%02d", 61, 70)) || q2.next != "" {
				t.Errorf("(5) page 2: %v next %q", values(q2.items), q2.next)
			}
			deny = map[string]bool{}
			for i := 2; i <= 40; i += 2 {
				deny[fmt.Sprintf("cb-%02d", i)] = true
			}
			az.set(func(a *testAuthz) { a.denied = deny })
			if p := optionsOf(t, h2, "board", "Checkout", ""); len(p.items) != 50 || p.next != "" {
				t.Errorf("(5c) %d options next %q, want 50 and no next", len(p.items), p.next)
			}

			// (9) Team t4c, contributors c1…c4 by id; the re-check refuses c1…c3, then c4 too.
			org3 := e.newOrg(t, "third")
			for i := 1; i <= 4; i++ {
				create(org3, fmt.Sprintf("c%d", i), "t4c", nil)
			}
			h3 := gateway.New(gateway.Deps{AlertRules: svc, Org: org3, Authz: az})
			az.set(func(a *testAuthz) {
				a.readTeams["t4c"] = true
				a.revoked = map[string]bool{"c1": true, "c2": true, "c3": true}
			})
			if p := optionsOf(t, h3, "team", "", ""); !slices.Equal(values(p.items), []string{"t4c"}) {
				t.Errorf("(9) c4 readable: %v, want [t4c]", values(p.items))
			}
			az.set(func(a *testAuthz) { a.revoked["c4"] = true })
			if p := optionsOf(t, h3, "team", "", ""); p.status != http.StatusOK || len(p.items) != 0 || p.next != "" {
				t.Errorf("(9) none readable: %d %v next %q, want none", p.status, values(p.items), p.next)
			}
		})
	}
}

// TestRuleFilterOptionsDeadline (review r1 #2, r2): the options request has one 5 s deadline over
// the whole operation, the readable set included; a read check or a readable set that stalls past
// it answers 503 without items.
func TestRuleFilterOptionsDeadline(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.createRule(t, e.org, ruleSpec(t, "d1", "t-a", "up", "threshold", "SEV2", nil))
			// The read check stalls (review r1 #2), then the readable set itself (review r2): the
			// one deadline starts before either.
			for name, stall := range map[string]func(a *testAuthz){
				"read check":   func(a *testAuthz) { a.stall = 9 * time.Second },
				"readable set": func(a *testAuthz) { a.stallSet = 9 * time.Second },
			} {
				az := &testAuthz{t: t, superURL: e.db.SuperURL}
				stall(az)
				h := gateway.New(gateway.Deps{AlertRules: NewWith(e.app, nil, Options{Authz: az}), Org: e.org, Authz: az})
				start := time.Now()
				p := optionsOf(t, h, "team", "", "")
				took := time.Since(start)
				if p.status != http.StatusServiceUnavailable || len(p.items) != 0 || took > 7*time.Second {
					t.Errorf("stalled %s: %d %v after %v, want 503 with no items within the 5 s deadline", name, p.status, p.items, took)
				}
			}
		})
	}
}
